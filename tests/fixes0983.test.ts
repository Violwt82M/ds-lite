import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { Nodes, Parent, Table } from 'mdast'
import { syncTextareaHeight } from '../src/components/messages/textareaAutoHeight.js'
import { openAiBody, streamOpenAi } from '../src/services/api/client.js'
import { getApiOrigin, setApiOrigin } from '../src/services/api/base.js'
import {
  getApiProtocol,
  getCustomModel,
  setApiProtocol,
  setCustomModel,
} from '../src/services/api/protocol.js'
import type { CreateMessageRequest, MessageStreamEvent } from '../src/services/api/types.js'
import { truncateTextFile } from '../src/services/attachments.js'
import { clearBalance, schedulePostReplyBalanceRefresh } from '../src/services/balance.js'
import { reconcileMissingSummaryIds } from '../src/services/chat/db.js'
import { buildRequest } from '../src/services/chat/request.js'
import { setStoragePortForTest, type StoragePort } from '../src/services/chat/storagePort.js'
import {
  editAssistantReply,
  saveMemoryNote,
  setMemoryNoteSource,
  useChatStore,
} from '../src/services/chat/store.js'
import { getVisibleMessages } from '../src/services/chat/branches.js'
import type { AssistantMessage, Session, SessionMemory, UserMessage } from '../src/services/chat/types.js'
import { toMdAst } from '../src/services/markdown/parse.js'
import { renderMemorySection, rewriteNotes } from '../src/services/memory/compact.js'
import { buildSystemPrompt } from '../src/services/persona/prompt.js'
import { decodeTextBytes } from '../src/utils/textDecode.js'

const collectNodes = (node: Nodes, type: string, out: Nodes[] = []): Nodes[] => {
  if (node.type === type) {
    out.push(node)
  }
  if ('children' in node) {
    for (const child of (node as Parent).children as Nodes[]) {
      collectNodes(child, type, out)
    }
  }
  return out
}

const textOf = (node: Nodes): string => {
  if ('value' in node && typeof node.value === 'string') {
    return node.value
  }
  if ('children' in node) {
    return ((node as Parent).children as Nodes[]).map(textOf).join('')
  }
  return ''
}

const makeMemoryPort = (): StoragePort => {
  const sessions = new Map<string, Session>()
  return {
    async loadSessionSummaries() {
      return [...sessions.values()].map((s) => ({
        id: s.id,
        title: s.title,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      }))
    },
    async loadSession(id) {
      return sessions.get(id)
    },
    async saveSessionRecord(session) {
      sessions.set(session.id, session)
    },
    async saveSessionFiles() {},
    async deleteSession(id) {
      sessions.delete(id)
    },
    async renameSession(id, title, updatedAt) {
      const existing = sessions.get(id)
      if (existing) {
        sessions.set(id, { ...existing, title, updatedAt })
      }
    },
  }
}

describe('v0.9.83 修复与优化回归测试', () => {
  afterEach(() => {
    setStoragePortForTest(null)
    useChatStore.setState({ sessionCache: {}, sessions: [], streaming: {}, sessionSaveErrors: {} })
  })
  it('网页版摘要表反向自愈 reconcileMissingSummaryIds 能补齐缺失记录并跳过坏记录', async () => {
    const existing = [{ id: 's1', title: '已有会话' }]
    const sessions = new Map<string, { id: string; title: string; messages: unknown[] }>([
      ['s1', { id: 's1', title: '已有会话', messages: [] }],
      ['s2', { id: 's2', title: '缺失会话', messages: [{ id: 'm1' }] }],
      ['s3', { id: 's3', title: '异常记录', messages: [] }],
    ])
    const written: { id: string; title: string }[] = []
    const errors: string[] = []

    const result = await reconcileMissingSummaryIds(existing, {
      getSessionKeys: async () => ['s1', 's2', 's3', 's4'],
      getSession: async (id) => {
        if (id === 's3') {
          throw new Error('corrupt record')
        }
        return sessions.get(id)
      },
      toSummary: (s) => ({ id: s.id, title: s.title }),
      putSummaries: async (items) => {
        written.push(...items)
      },
      onError: (stage) => errors.push(stage),
    })

    assert.deepEqual(result, [
      { id: 's1', title: '已有会话' },
      { id: 's2', title: '缺失会话' },
    ])
    assert.deepEqual(written, [{ id: 's2', title: '缺失会话' }])
    assert.deepEqual(errors, ['read'])

    // 无缺失时不触发额外 getSession 或写入
    let readCalls = 0
    const unchanged = await reconcileMissingSummaryIds(
      [{ id: 's1', title: '已有会话' }],
      {
        getSessionKeys: async () => ['s1'],
        getSession: async () => {
          readCalls += 1
          return undefined
        },
        toSummary: (s) => ({ id: s.id, title: s.title }),
        putSummaries: async () => {
          throw new Error('should not write')
        },
      }
    )
    assert.equal(readCalls, 0)
    assert.equal(unchanged.length, 1)
  })

  it('editAssistantReply 修改正文时原样保留原 thinking（含 signature/时间戳）、工具块与标记', () => {
    const user: UserMessage = {
      id: 'u-edit-cot',
      parentId: null,
      selectedChildId: 'a-edit-cot',
      role: 'user',
      content: '你好',
      files: [],
      createdAt: 1,
    }
    const toolBlock = {
      type: 'server_tool_use' as const,
      id: 'srvtoolu_s_1_abc',
      name: 'deepseek_web_search' as const,
      input: { action: 'search' as const, queries: ['test'] },
      caller: { type: 'direct' as const },
      kind: 'search' as const,
    }
    const assistant: AssistantMessage = {
      id: 'a-edit-cot',
      parentId: 'u-edit-cot',
      role: 'assistant',
      createdAt: 2,
      model: 'deepseek-flash',
      thinking: true,
      search: true,
      prefix: true,
      status: 'done',
      stopReason: 'end_turn',
      blocks: [
        {
          type: 'thinking',
          thinking: '先想一下怎么回答',
          signature: 'sig-123',
          startedAt: 100,
          endedAt: 200,
          elapsedSeconds: 1,
        },
        toolBlock,
        { type: 'text', text: '旧正文一' },
        { type: 'text', text: '旧正文二' },
      ],
    }
    const session: Session = {
      id: 'sess-edit-cot',
      title: '测试 CoT',
      createdAt: 1,
      updatedAt: 2,
      rootMessageId: 'u-edit-cot',
      messages: [user, assistant],
    }
    setStoragePortForTest(makeMemoryPort())
    useChatStore.setState({
      sessions: [{ id: session.id, title: session.title, createdAt: 1, updatedAt: 2 }],
      sessionCache: { [session.id]: session },
    })

    const ok = editAssistantReply(session.id, assistant.id, '  新正文内容  ')
    assert.equal(ok, true)

    const updated = useChatStore.getState().sessionCache[session.id]
    const visible = getVisibleMessages(updated)
    const edited = visible[1]
    assert.equal(edited.role, 'assistant')
    assert.equal(edited.thinking, true)
    assert.equal(edited.search, true)
    assert.equal(edited.blocks.length, 3)
    assert.deepEqual(edited.blocks[0], assistant.blocks[0])
    assert.deepEqual(edited.blocks[1], toolBlock)
    assert.deepEqual(edited.blocks[2], { type: 'text', text: '新正文内容' })
  })

  it('记忆笔记支持切换来源标签，rewriteNotes 按新来源保护或合并，且注入优先级文案准确', () => {
    const now = 1_700_000_000_000
    const session: Session = {
      id: 'sess-mem-tag',
      title: '记忆测试',
      createdAt: now,
      updatedAt: now,
      messages: [],
      memory: {
        notes: [
          { id: 'n1', text: '旧笔记A', createdAt: now, source: 'manual' },
          { id: 'n2', text: '旧笔记B', createdAt: now, source: 'auto' },
        ],
        foldedIds: [],
        foldedRounds: 0,
        updatedAt: now,
      },
    }
    setStoragePortForTest(makeMemoryPort())
    useChatStore.setState({
      sessions: [{ id: session.id, title: session.title, createdAt: now, updatedAt: now }],
      sessionCache: { [session.id]: session },
    })

    // manual -> auto，auto -> manual
    setMemoryNoteSource(session.id, 'n1', 'auto')
    saveMemoryNote(session.id, 'n2', '旧笔记B（升级）', 'manual')

    const memory = useChatStore.getState().sessionCache[session.id].memory as SessionMemory
    assert.equal(memory.notes.find((n) => n.id === 'n1')?.source, 'auto')
    assert.equal(memory.notes.find((n) => n.id === 'n2')?.source, 'manual')

    // rewriteNotes 不含 n1/n2 时：n1(auto) 可被合并替换，n2(manual) 必须保留
    const rewritten = rewriteNotes(memory, ['整理后的新总结'], now + 1000)
    assert.equal(rewritten.some((n) => n.text === '旧笔记A'), false)
    assert.equal(rewritten.some((n) => n.text === '旧笔记B（升级）' && n.source === 'manual'), true)
    assert.equal(rewritten.some((n) => n.text === '整理后的新总结' && n.source === 'auto'), true)

    // renderMemorySection 与 buildSystemPrompt 优先级与顺序
    const zhSection = renderMemorySection(memory, 'zh-CN')
    assert.ok(zhSection.includes('与角色卡初始设定冲突时，以这里的用户设定为准'))
    assert.ok(zhSection.includes('与最近几轮对话原文冲突时，以用户在原文里的最新说法为准'))

    const enSection = renderMemorySection(memory, 'en-US')
    assert.ok(enSection.includes('when they conflict with the initial character card setup, these user notes win'))
    assert.ok(enSection.includes("when they conflict with recent messages, the user's latest statement wins"))

    const prompt = buildSystemPrompt('基础提示', zhSection, {
      card: {
        name: '林晚',
        description: '角色设定',
        personality: '',
        scenario: '',
        firstMessage: '',
        exampleDialogue: '',
        systemPrompt: '',
        postHistory: '',
      },
      userName: '小明',
    })
    const cardPos = prompt.indexOf('角色设定')
    const memPos = prompt.indexOf('【用户设定】')
    const basePos = prompt.indexOf('基础提示')
    assert.ok(cardPos >= 0 && cardPos < memPos && memPos < basePos)
  })

  it('Markdown 表格保留 <br>/<br/>、不跨 | 错配加粗，并保留 node.align', () => {
    const md = [
      '| 左对齐 | 居中 | 右对齐 |',
      '|:---|:---:|---:|',
      '| 第一行<br>第二行 | **（标题 ** | **内容**<br/>续行 |',
    ].join('\n')
    const ast = toMdAst(md, { sources: undefined, disableLink: false })
    const tables = collectNodes(ast, 'table') as Table[]
    assert.equal(tables.length, 1)
    assert.deepEqual(tables[0].align, ['left', 'center', 'right'])

    const htmlValues = collectNodes(tables[0], 'html').map((node) => (node as { value: string }).value.trim())
    assert.deepEqual(htmlValues, ['<br>', '<br/>'])

    // 第三行里的未闭合/含空格 ** 不能跨竖线把 ` | ` 吃进 strong
    const strongTexts = collectNodes(tables[0], 'strong').map(textOf)
    assert.equal(strongTexts.some((item) => item.includes('|')), false)
    assert.ok(strongTexts.includes('内容'))
  })

  it('decodeTextBytes 支持 UTF-8 / UTF-8 BOM / UTF-16 LE / UTF-16 BE / GB18030，且 truncateTextFile 转码 UTF-16 为 UTF-8', async () => {
    const sample = '你好世界 Hello'
    const enc = new TextEncoder()
    const utf8 = enc.encode(sample)
    assert.deepEqual(decodeTextBytes(utf8), { text: sample, encoding: 'utf-8' })

    const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8])
    assert.deepEqual(decodeTextBytes(utf8Bom), { text: sample, encoding: 'utf-8' })

    // UTF-16 LE
    const leBytes = new Uint8Array(2 + sample.length * 2)
    leBytes[0] = 0xff
    leBytes[1] = 0xfe
    for (let i = 0; i < sample.length; i += 1) {
      const code = sample.charCodeAt(i)
      leBytes[2 + i * 2] = code & 0xff
      leBytes[2 + i * 2 + 1] = code >> 8
    }
    assert.deepEqual(decodeTextBytes(leBytes), { text: sample, encoding: 'utf-16le' })

    // UTF-16 BE
    const beBytes = new Uint8Array(2 + sample.length * 2)
    beBytes[0] = 0xfe
    beBytes[1] = 0xff
    for (let i = 0; i < sample.length; i += 1) {
      const code = sample.charCodeAt(i)
      beBytes[2 + i * 2] = code >> 8
      beBytes[2 + i * 2 + 1] = code & 0xff
    }
    assert.deepEqual(decodeTextBytes(beBytes), { text: sample, encoding: 'utf-16be' })

    // GB18030 ("你好" = C4 E3 BA C3)
    const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3])
    assert.deepEqual(decodeTextBytes(gbk), { text: '你好', encoding: 'gb18030' })

    // truncateTextFile：未超预算的 UTF-16 文件也必须转成 UTF-8 且带 charset=utf-8
    const utf16File = new File([leBytes], 'note.txt', { type: 'text/plain' })
    const prepared = await truncateTextFile(utf16File, 10_000)
    assert.equal(prepared.file.type, 'text/plain;charset=utf-8')
    assert.equal(await prepared.file.text(), sample)
    assert.equal(prepared.originalSize, utf16File.size)

    // 超预算截断同样带 charset=utf-8
    const longUtf8 = new File(['甲'.repeat(200)], 'long.txt', { type: 'text/plain' })
    const cut = await truncateTextFile(longUtf8, 20)
    assert.equal(cut.file.type, 'text/plain;charset=utf-8')
    assert.ok(cut.truncated)
  })

  it('buildRequest 在开启 thinking 时不传 temperature，关闭时正常传出', () => {
    const messages = [{ role: 'user' as const, content: 'hi' }]
    const withThinking = buildRequest({
      system: 'sys',
      messages,
      model: 'deepseek-flash',
      thinking: true,
      search: false,
      safety: 'low',
      wantTitle: false,
      temperature: 1.3,
    })
    assert.equal('temperature' in withThinking.body, false)

    const withoutThinking = buildRequest({
      system: 'sys',
      messages,
      model: 'deepseek-flash',
      thinking: false,
      search: false,
      safety: 'low',
      wantTitle: false,
      temperature: 1.3,
    })
    assert.equal(withoutThinking.body.temperature, 1.3)
  })

  it('schedulePostReplyBalanceRefresh 支持防抖与 clearBalance 取消', async () => {
    let calls = 0
    const runner = async () => {
      calls += 1
    }
    schedulePostReplyBalanceRefresh(30, runner)
    schedulePostReplyBalanceRefresh(30, runner)
    schedulePostReplyBalanceRefresh(30, runner)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(calls, 1)

    schedulePostReplyBalanceRefresh(40, runner)
    clearBalance()
    await new Promise((resolve) => setTimeout(resolve, 70))
    assert.equal(calls, 1)
  })

  it('OpenAI 兼容通道透传 temperature 并正确解析 reasoning_content 流事件', async () => {
    const prevOrigin = getApiOrigin()
    const prevProto = getApiProtocol()
    const prevModel = getCustomModel()
    const prevFetch = globalThis.fetch
    try {
      setApiOrigin('https://example.com')
      setApiProtocol('openai')
      setCustomModel('demo-r1')

      const req: CreateMessageRequest = {
        model: 'demo-r1',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'enabled' },
        safety_check: { level: 'low' },
        tools: [],
        temperature: 0.7,
      }
      const body = openAiBody(req)
      assert.equal(body.temperature, 0.7)

      const sse = [
        'data: {"id":"c1","model":"demo-r1","choices":[{"delta":{"reasoning_content":"想一想"}}]}\n\n',
        'data: {"id":"c1","model":"demo-r1","choices":[{"delta":{"reasoning_content":"再核对"}}]}\n\n',
        'data: {"id":"c1","model":"demo-r1","choices":[{"delta":{"content":"答案"}}]}\n\n',
        'data: {"id":"c1","model":"demo-r1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('')

      let sentBody = ''
      globalThis.fetch = (async (_input, init) => {
        sentBody = String(init?.body ?? '')
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }) as typeof fetch

      const events: MessageStreamEvent[] = []
      for await (const event of streamOpenAi('sk-test', req, new AbortController().signal)) {
        events.push(event)
      }
      assert.equal(JSON.parse(sentBody).temperature, 0.7)
      assert.deepEqual(
        events.map((event) => event.type),
        [
          'message_start',
          'content_block_start',
          'content_block_delta',
          'content_block_delta',
          'content_block_stop',
          'content_block_start',
          'content_block_delta',
          'content_block_stop',
          'message_delta',
          'message_stop',
        ]
      )
      assert.equal(
        events[1].type === 'content_block_start' && events[1].content_block.type === 'thinking',
        true
      )
      assert.equal(events[5].type === 'content_block_start' && events[5].index, 1)
      assert.equal(events[7].type === 'content_block_stop' && events[7].index, 1)

      // 无 reasoning_content 时文本块 index 仍为 0
      const plainSse = [
        'data: {"id":"c2","model":"demo-r1","choices":[{"delta":{"content":"纯文本"}}]}\n\n',
        'data: {"id":"c2","model":"demo-r1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('')
      globalThis.fetch = (async () =>
        new Response(plainSse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })) as typeof fetch
      const plainEvents: MessageStreamEvent[] = []
      for await (const event of streamOpenAi('sk-test', req, new AbortController().signal)) {
        plainEvents.push(event)
      }
      assert.equal(plainEvents[1].type === 'content_block_start' && plainEvents[1].index, 0)
      assert.equal(plainEvents[3].type === 'content_block_stop' && plainEvents[3].index, 0)
    } finally {
      globalThis.fetch = prevFetch
      setApiOrigin(prevOrigin)
      setApiProtocol(prevProto)
      setCustomModel(prevModel)
    }
  })

  it('syncTextareaHeight 达到上限继续输入时不设 auto、不重置 scrollTop', () => {
    const writes: string[] = []
    let height = '360px'
    const fake = {
      style: {
        get height() {
          return height
        },
        set height(value: string) {
          writes.push(value)
          height = value
        },
      },
      scrollTop: 480,
      scrollHeight: 920,
      clientHeight: 360,
      value: 'a'.repeat(500),
    }

    const next = syncTextareaHeight(fake, 360, 499)
    assert.equal(next, 360)
    assert.equal(writes.includes('auto'), false)
    assert.equal(fake.scrollTop, 480)

    // 删除变短时允许回缩测量，并恢复 scrollTop
    fake.value = 'short'
    fake.scrollHeight = 120
    const shrunk = syncTextareaHeight(fake, 360, 500)
    assert.equal(shrunk, 120)
    assert.equal(height, '120px')
    assert.equal(fake.scrollTop, 480)
  })
})
