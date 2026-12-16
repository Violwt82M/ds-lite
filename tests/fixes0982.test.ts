import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  computeViewportVars,
  rectToBodyCssCoords,
  resolveZoomMetrics,
  viewportToBodyCssSize,
} from '../src/app/zoomMetrics.js'
import { renderMemorySection, rewriteNotes } from '../src/services/memory/compact.js'
import {
  classifyStorageWriteFailure,
  createIdbReconnector,
  isIdbConnectionError,
} from '../src/services/storage.js'
import { cleanSessionText } from '../src/services/chat/clean.js'
import { saveSessionRecord } from '../src/services/chat/db.js'
import { setStoragePortForTest, type StoragePort } from '../src/services/chat/storagePort.js'
import {
  editMessage,
  saveMemoryNote,
  useChatStore,
  type EditedAttachment,
} from '../src/services/chat/store.js'
import {
  assembleTwoStepSummary,
  buildStep1Payload,
  clipHeadTail,
  formatTwoStepTailNote,
} from '../src/services/chat/twoStepSearch.js'
import { appendUserTailNotes } from '../src/services/chat/reply.js'
import type { FileAttachment, Message, Session, SessionMemory, UserMessage } from '../src/services/chat/types.js'

const makeMemoryPort = (): {
  port: StoragePort
  sessions: Map<string, Session>
  files: Map<string, Blob>
} => {
  const sessions = new Map<string, Session>()
  const files = new Map<string, Blob>()
  const port: StoragePort = {
    loadSessionSummaries: async () => [],
    loadSession: async (id) => sessions.get(id),
    saveSessionRecord: async (session) => {
      sessions.set(session.id, structuredClone(session))
    },
    saveSessionFiles: async (entries) => {
      for (const entry of entries) {
        files.set(entry.id, entry.blob)
      }
    },
    loadFile: async (id) => files.get(id),
    renameSession: async () => {},
    deleteSession: async (id) => {
      sessions.delete(id)
    },
    loadAllSearchDocs: async () => [],
    saveSearchDocs: async () => {},
  }
  return { port, sessions, files }
}

describe('90% 缩放跨内核视口与浮层坐标校准（zoomMetrics）', () => {
  it('Chrome 128+ 标准化 zoom：识别 vh 随 zoom 缩放并同时换算 rect 与 viewport', () => {
    const m = resolveZoomMetrics({
      zoom: 0.9,
      innerHeight: 844,
      insetRectWidth: 90,
      insetRectHeight: 844,
      insetComputedHeight: 844 / 0.9,
      vhRectHeight: 844 * 0.9,
    })
    assert.equal(m.bodyPxScale, 0.9)
    assert.equal(m.vhScaledByZoom, true)
    assert.equal(m.rectScale, 0.9)
    assert.deepEqual(computeViewportVars(m), {
      vh: 'calc(100vh / 0.9)',
      vw: 'calc(100vw / 0.9)',
      dvh: 'calc(100dvh / 0.9)',
    })
    const cssRect = rectToBodyCssCoords(
      { top: 90, bottom: 180, left: 45, right: 135, width: 90, height: 90 },
      m
    )
    assert.equal(cssRect.top, 100)
    assert.equal(cssRect.bottom, 200)
    assert.deepEqual(viewportToBodyCssSize(360, 810, m), { width: 400, height: 900 })
  })

  it('旧版 Blink（Chrome < 128）：vh 随 zoom 缩放，但 rect 已是本地坐标不重复除', () => {
    const m = resolveZoomMetrics({
      zoom: 0.9,
      innerHeight: 844,
      insetRectWidth: 100,
      insetRectHeight: 844 / 0.9,
      insetComputedHeight: 844 / 0.9,
      vhRectHeight: 844,
    })
    assert.equal(m.bodyPxScale, 0.9)
    assert.equal(m.vhScaledByZoom, true)
    assert.equal(m.rectScale, 1)
    assert.equal(m.viewportScale, 0.9)
  })

  it('WebKit/Safari 若 vh 不随 body zoom 缩小，绝不除以 0.9 把页面撑成 111% 屏高', () => {
    const m = resolveZoomMetrics({
      zoom: 0.9,
      innerHeight: 844,
      insetRectWidth: 90,
      insetRectHeight: 844,
      insetComputedHeight: 844 / 0.9,
      vhRectHeight: 844,
    })
    assert.equal(m.vhScaledByZoom, false)
    assert.deepEqual(computeViewportVars(m), { vh: null, vw: null, dvh: null })
  })

  it('不支持 CSS zoom 的内核回退为 1:1，不产生多余偏移', () => {
    const m = resolveZoomMetrics({
      zoom: 0.9,
      innerHeight: 844,
      insetRectWidth: 100,
      insetRectHeight: 844,
      insetComputedHeight: 844,
      vhRectHeight: 844,
    })
    assert.equal(m.bodyPxScale, 1)
    assert.equal(m.vhScaledByZoom, false)
    assert.equal(m.rectScale, 1)
    assert.deepEqual(computeViewportVars(m), { vh: null, vw: null, dvh: null })
  })
})

describe('Safari/WebKit IndexedDB 断连自动重连与保存兜底', () => {
  afterEach(() => {
    setStoragePortForTest(null)
  })

  it('准确识别 Safari 后台断连 UnknownError 并归类为 connection，不与配额满混淆', () => {
    const safariErr = new Error(
      'Connection to Indexed Database server lost. Refresh the page to try again'
    )
    safariErr.name = 'UnknownError'
    assert.equal(isIdbConnectionError(safariErr), true)
    assert.equal(classifyStorageWriteFailure(safariErr).kind, 'connection')

    const quotaErr = new Error('The quota has been exceeded.')
    quotaErr.name = 'QuotaExceededError'
    assert.equal(isIdbConnectionError(quotaErr), false)
    assert.equal(classifyStorageWriteFailure(quotaErr).kind, 'quota')
  })

  it('createIdbReconnector 遇到 Safari 断连会关闭旧句柄并重新 openDB 恢复写入', async () => {
    let opens = 0
    let closedCount = 0
    const reconnector = createIdbReconnector(
      async () => {
        opens += 1
        const gen = opens
        return {
          gen,
          close() {
            closedCount += 1
          },
        }
      },
      { retries: 2, retryDelaysMs: [0, 0] }
    )

    let calls = 0
    const result = await reconnector.run(async (db) => {
      calls += 1
      if (calls === 1) {
        const err = new Error(
          'Connection to Indexed Database server lost. Refresh the page to try again'
        )
        err.name = 'UnknownError'
        throw err
      }
      return db.gen
    })

    assert.equal(result, 2)
    assert.equal(opens, 2)
    assert.equal(closedCount, 1)
  })

  it('即使重试耗尽仍失败，也不会把死连接留在缓存里导致用户点重试永远无效', async () => {
    let opens = 0
    const reconnector = createIdbReconnector(
      async () => {
        opens += 1
        return { gen: opens, close() {} }
      },
      { retries: 1, retryDelaysMs: [0] }
    )

    const safariErr = () => {
      const err = new Error('Connection to Indexed Database server lost. Refresh the page to try again')
      err.name = 'UnknownError'
      return err
    }

    await assert.rejects(
      () =>
        reconnector.run(async () => {
          throw safariErr()
        }),
      /Connection to Indexed Database server lost/
    )
    assert.equal(opens, 2)

    // 下一次手动重试应打开全新的第 3 条连接而不是复用第 2 条死句柄
    const recoveredGen = await reconnector.run(async (db) => db.gen)
    assert.equal(recoveredGen, 3)
  })

  it('损坏的 NaN 时间戳会在落盘前被清洗，不会触发永久性写后读校验失败', async () => {
    const { port, sessions } = makeMemoryPort()
    setStoragePortForTest(port)

    const broken: Session = {
      id: 'session-nan-ts',
      title: '脏时间戳',
      createdAt: Number.NaN,
      updatedAt: Number.NaN,
      messages: [{ id: 'u1', parentId: null, role: 'user', content: 'hi', files: [], createdAt: 1 }],
    }
    const cleaned = cleanSessionText(broken)
    assert.equal(Number.isFinite(cleaned.createdAt), true)
    assert.equal(Number.isFinite(cleaned.updatedAt), true)

    await saveSessionRecord(broken)
    const saved = sessions.get('session-nan-ts')
    assert.ok(saved)
    assert.equal(Number.isFinite(saved.updatedAt), true)
  })
})

describe('编辑 compact 记忆笔记不静默提权为手写设定', () => {
  afterEach(() => {
    setStoragePortForTest(null)
    useChatStore.setState({ sessionCache: {}, sessions: [], streaming: {}, sessionSaveErrors: {} })
  })

  it('修改 auto / summary / manual 笔记后均保留原 source，auto 不进入【用户设定】且下次整理不重复', () => {
    const { port } = makeMemoryPort()
    setStoragePortForTest(port)

    const initialMemory: SessionMemory = {
      notes: [
        { id: 'n-auto', text: '旧自动整理摘要', createdAt: 100, source: 'auto' },
        { id: 'n-summary', text: '旧 AI 记录', createdAt: 101, source: 'summary' },
        { id: 'n-manual', text: '用户称呼设定', createdAt: 102, source: 'manual' },
      ],
      foldedIds: [],
      foldedRounds: 5,
      updatedAt: 100,
    }
    const session: Session = {
      id: 's-mem-1',
      title: '记忆测试',
      createdAt: 100,
      updatedAt: 100,
      messages: [],
      memory: initialMemory,
    }
    useChatStore.setState({
      sessions: [{ id: session.id, title: session.title, createdAt: 100, updatedAt: 100 }],
      sessionCache: { [session.id]: session },
    })

    saveMemoryNote(session.id, 'n-auto', '修正后的自动整理摘要')
    saveMemoryNote(session.id, 'n-summary', '修正后的 AI 记录')
    saveMemoryNote(session.id, 'n-manual', '修正后的用户称呼设定')

    const updated = useChatStore.getState().sessionCache[session.id]?.memory
    assert.ok(updated)
    assert.equal(updated.notes.find((n) => n.id === 'n-auto')?.source, 'auto')
    assert.equal(updated.notes.find((n) => n.id === 'n-summary')?.source, 'summary')
    assert.equal(updated.notes.find((n) => n.id === 'n-manual')?.source, 'manual')

    // 注入 system 时，修改后的 auto 笔记仍属于【前情提要】，绝不提权进【用户设定】
    const rendered = renderMemorySection(updated, 'zh-CN')
    const userBlockStart = rendered.indexOf('【用户设定】')
    const recapBlockStart = rendered.indexOf('【前情提要】')
    assert.ok(userBlockStart >= 0 && recapBlockStart > userBlockStart)
    const userBlock = rendered.slice(userBlockStart, recapBlockStart)
    const recapBlock = rendered.slice(recapBlockStart)
    assert.ok(userBlock.includes('修正后的用户称呼设定'))
    assert.ok(!userBlock.includes('修正后的自动整理摘要'))
    assert.ok(recapBlock.includes('修正后的自动整理摘要'))

    // 下次 compact 覆盖式重写时，auto 笔记会被新整理自然替换而不会留下双份，manual / summary 照常保留
    const rewritten = rewriteNotes(updated, ['新一轮合并后的摘要'], 200, 6000)
    assert.equal(rewritten.filter((n) => n.text.includes('修正后的自动整理摘要')).length, 0)
    assert.equal(rewritten.filter((n) => n.text === '新一轮合并后的摘要').length, 1)
    assert.equal(rewritten.filter((n) => n.id === 'n-manual').length, 1)
    assert.equal(rewritten.filter((n) => n.id === 'n-summary').length, 1)
  })
})

describe('编辑用户消息支持增删图片与文件附件', () => {
  afterEach(() => {
    const streams = useChatStore.getState().streaming
    for (const controller of Object.values(streams)) {
      controller.abort()
    }
    setStoragePortForTest(null)
    useChatStore.setState({ sessionCache: {}, sessions: [], streaming: {}, sessionSaveErrors: {} })
  })

  it('可删掉旧图并新增图片与文档附件，同时保留旧分支原附件且不删原件', async () => {
    const { port, files } = makeMemoryPort()
    setStoragePortForTest(port)

    const oldImg: FileAttachment = {
      id: 'old-img-1',
      serverId: 'srv-old-1',
      name: 'old.jpg',
      size: 1024,
      isImage: true,
      mimeType: 'image/jpeg',
    }
    const oldDoc: FileAttachment = {
      id: 'old-doc-1',
      serverId: 'srv-doc-1',
      name: 'notes.txt',
      size: 2048,
      isImage: false,
      mimeType: 'text/plain',
    }
    const session: Session = {
      id: 's-edit-1',
      title: '编辑附件测试',
      createdAt: 100,
      updatedAt: 100,
      rootMessageId: 'u1',
      messages: [
        {
          id: 'u1',
          parentId: null,
          selectedChildId: 'a1',
          role: 'user',
          content: '看这两份资料',
          files: [oldImg, oldDoc],
          createdAt: 100,
        },
        {
          id: 'a1',
          parentId: 'u1',
          role: 'assistant',
          status: 'done',
          thinking: false,
          blocks: [{ type: 'text', text: '好的' }],
          createdAt: 110,
        },
      ],
    }
    useChatStore.setState({
      sessions: [{ id: session.id, title: session.title, createdAt: 100, updatedAt: 100 }],
      sessionCache: { [session.id]: session },
    })

    const newBlob = new Blob(['new-image-bytes'], { type: 'image/png' })
    const newDocBlob = new Blob(['hello world'], { type: 'text/plain' })
    const editedAttachments: EditedAttachment[] = [
      oldDoc, // 删掉 oldImg，保留 oldDoc
      {
        id: 'new-img-2',
        serverId: 'srv-new-2',
        name: 'added.png',
        size: newBlob.size,
        isImage: true,
        mimeType: 'image/png',
        blob: newBlob,
      },
      {
        id: 'new-doc-2',
        serverId: 'srv-new-doc-2',
        name: 'extra.md',
        size: newDocBlob.size,
        isImage: false,
        mimeType: 'text/markdown',
        blob: newDocBlob,
      },
    ]

    const ok = editMessage(session.id, 'u1', '换了一张图并补了一份文档', editedAttachments)
    assert.equal(ok, true)

    // 立即中止流式请求，避免测试发外部网络请求
    useChatStore.getState().streaming[session.id]?.abort()
    await new Promise((r) => setTimeout(r, 30))

    const next = useChatStore.getState().sessionCache[session.id]
    assert.ok(next)
    // 原分支 u1 仍完整保留 oldImg + oldDoc
    const originalUser = next.messages.find((m) => m.id === 'u1')
    assert.ok(originalUser && originalUser.role === 'user')
    assert.deepEqual(
      originalUser.files.map((f) => f.id),
      ['old-img-1', 'old-doc-1']
    )

    // 新分支用户消息包含 oldDoc + new-img-2 + new-doc-2，且不包含已删的 old-img-1
    const newUser = next.messages.find((m) => m.role === 'user' && m.id !== 'u1')
    assert.ok(newUser && newUser.role === 'user')
    assert.equal(newUser.content, '换了一张图并补了一份文档')
    assert.deepEqual(
      newUser.files.map((f) => f.id),
      ['old-doc-1', 'new-img-2', 'new-doc-2']
    )
    // 新附件原件已被持久化到存储端口
    assert.ok(files.has('new-img-2'))
    assert.ok(files.has('new-doc-2'))
  })

  it('清空文字且删光所有附件时拒绝提交空消息', () => {
    const session: Session = {
      id: 's-edit-empty',
      title: '空提交测试',
      createdAt: 100,
      updatedAt: 100,
      rootMessageId: 'u1',
      messages: [
        {
          id: 'u1',
          parentId: null,
          role: 'user',
          content: '原消息',
          files: [
            {
              id: 'img-1',
              serverId: 'srv-1',
              name: 'a.png',
              size: 100,
              isImage: true,
              mimeType: 'image/png',
            },
          ],
          createdAt: 100,
        },
      ],
    }
    useChatStore.setState({
      sessions: [{ id: session.id, title: session.title, createdAt: 100, updatedAt: 100 }],
      sessionCache: { [session.id]: session },
    })

    assert.equal(editMessage(session.id, 'u1', '   ', []), false)
  })
})

describe('源码守卫：安卓写后读禁缓存、串行队列容错与整理后刷新余额', () => {
  it('关键安全网全部到位', () => {
    const root = resolve(process.cwd())

    const nativeDbTs = readFileSync(resolve(root, 'src/services/chat/nativeDb.ts'), 'utf8')
    assert.ok(
      nativeDbTs.includes("cache: 'no-store'"),
      'nativeDb readLargeText 的 fetch 必须带 cache: no-store，防写后读命中旧缓存'
    )

    const dbTs = readFileSync(resolve(root, 'src/services/chat/db.ts'), 'utf8')
    assert.ok(
      dbTs.includes('createIdbReconnector') &&
        dbTs.includes("withDB((db) => db.get('sessions', id))"),
      'db.ts 的写后读校验 idbLoadSession 必须经过 withDB 自动重连'
    )

    const storeTs = readFileSync(resolve(root, 'src/services/chat/store.ts'), 'utf8')
    assert.ok(
      storeTs.includes('savedRecordRefs.get(sessionId) === session'),
      'store.ts 的 skipRecord 必须比对会话对象引用，避免新轮次正文被误跳过'
    )
    assert.ok(
      storeTs.includes('module.refreshBalance()'),
      '记忆整理结束后应立即刷新一次真实余额，减少延迟错觉'
    )
    assert.ok(
      storeTs.includes('formatTwoStepTailNote(twoStepSummary') &&
        !storeTs.includes('systemWithSearch'),
      '两步法检索资料必须紧贴本轮 user 尾部注入而非改写 system，保住长上下文注意力与前缀缓存'
    )
  })
})

describe('两步法联网搜索重构：结构隔离、首尾保留、图片透传与前缀缓存保护', () => {
  it('clipHeadTail 在长文本超限时同时保住开头语境与末尾提问/结论', () => {
    const longText = `背景开头：讨论 Rust 编译器${'冗余铺垫段落。'.repeat(600)}最终真正提问：请查 2026 年最新稳定版本号`
    const clipped = clipHeadTail(longText, 300, 0.7, 'zh-CN')
    assert.ok(clipped.length <= 320)
    assert.ok(clipped.includes('背景开头：讨论 Rust 编译器'))
    assert.ok(clipped.includes('最终真正提问：请查 2026 年最新稳定版本号'))
  })

  it('buildStep1Payload 过滤报错/已折叠轮次、引入记忆消歧、单条结构化隔离并仅透传图片块', () => {
    const history: Message[] = [
      // 已折叠的老轮次：不应进入第一步历史背景
      {
        id: 'u-old',
        parentId: null,
        role: 'user',
        content: '非常古老且已折叠的话题：罗马帝国',
        files: [],
        createdAt: 1,
      },
      {
        id: 'a-old',
        parentId: 'u-old',
        role: 'assistant',
        status: 'done',
        thinking: false,
        blocks: [{ type: 'text', text: '罗马帝国已折叠回复' }],
        createdAt: 2,
      },
      // 近期有效长轮次：末尾关键实体不能被砍掉
      {
        id: 'u-1',
        parentId: 'a-old',
        role: 'user',
        content: '我们继续聊刚才那个开源项目',
        files: [],
        createdAt: 3,
      },
      {
        id: 'a-1',
        parentId: 'u-1',
        role: 'assistant',
        status: 'done',
        thinking: false,
        blocks: [
          {
            type: 'text',
            text: `前情铺垫：${'普通分析说明文字。'.repeat(400)}结尾关键实体：核心项目名为 Project-Eridanus-X9。`,
          },
        ],
        createdAt: 4,
      },
      // 报错失败轮次：应被 getContextRounds 过滤，不破坏结构
      {
        id: 'u-err',
        parentId: 'a-1',
        role: 'user',
        content: '这条报错了',
        files: [],
        createdAt: 5,
      },
      {
        id: 'a-err',
        parentId: 'u-err',
        role: 'assistant',
        status: 'error',
        thinking: false,
        blocks: [],
        createdAt: 6,
      },
    ]

    const question: UserMessage = {
      id: 'u-now',
      parentId: 'a-err',
      role: 'user',
      content: `${'超长粘贴日志上下文。'.repeat(700)}\n请帮我查一下前面提到的那个项目最新版本发布日期`,
      files: [
        {
          id: 'img-1',
          serverId: 'srv-img-1',
          name: 'screenshot.png',
          size: 50_000,
          isImage: true,
          mimeType: 'image/png',
        },
        {
          id: 'doc-1',
          serverId: 'srv-doc-1',
          name: 'spec.pdf',
          size: 200_000,
          isImage: false,
          mimeType: 'application/pdf',
        },
      ],
      createdAt: 7,
    }

    const payload = buildStep1Payload({
      history,
      question,
      latestReminder: '2026-12-13,Sunday,Beijing,Web,zh-CN',
      folded: new Set(['a-old']),
      memorySection: '【用户设定】用户正在跟进 Project-Eridanus-X9 的发布进度。',
      locale: 'zh-CN',
    })

    // 必须远低于服务端 32,768 扩展模式硬上限
    assert.ok(payload.estimatedTokens < 16_000, `expected <16000, got ${payload.estimatedTokens}`)
    // 结构为 [latest_reminder, 单条 user]：严格单轮聚焦，不平铺多轮对话
    assert.equal(payload.messages.length, 2)
    assert.equal(payload.messages[0].role, 'latest_reminder')
    assert.equal(payload.messages[1].role, 'user')

    const userContent = payload.messages[1].content
    assert.ok(Array.isArray(userContent))
    // 透传了图片块，绝不传 document 块（扩展模式传 document 会 400）
    assert.ok(userContent.some((b) => b.type === 'image' && b.source.file_id === 'srv-img-1'))
    assert.ok(!userContent.some((b) => b.type === 'document'))

    const textBlock = userContent.find((b) => b.type === 'text')
    assert.ok(textBlock && textBlock.type === 'text')
    // 包含记忆消歧、近期回复结尾实体、文档名提示以及本轮长提问末尾真实诉求
    assert.ok(textBlock.text.includes('【长期记忆与背景'))
    assert.ok(textBlock.text.includes('Project-Eridanus-X9'))
    assert.ok(textBlock.text.includes('spec.pdf'))
    assert.ok(textBlock.text.includes('【本轮唯一检索目标'))
    assert.ok(textBlock.text.includes('请帮我查一下前面提到的那个项目最新版本发布日期'))
    // 已折叠轮次和报错轮次不会混入背景
    assert.ok(!textBlock.text.includes('罗马帝国'))
    assert.ok(!textBlock.text.includes('这条报错了'))
  })

  it('assembleTwoStepSummary 未调工具时返回空，调用工具后始终保留原始出处并过滤特殊标记', () => {
    // 没调搜索工具时，哪怕吐出文字也不能伪装成搜索结果
    assert.equal(
      assembleTwoStepSummary({
        textSummary: '我猜大概是去年发布的吧',
        snippets: [],
        fetchedPages: [],
        usedTools: false,
      }),
      ''
    )

    // 即使摘要超过 300 字，依然附带原始检索摘录与已读网页来源，且净化 DSML 标记
    const longSummary = `${'这是非常详尽的一段联网摘要内容。'.repeat(25)}<｜DSML｜function_calls>`
    const assembled = assembleTwoStepSummary({
      textSummary: longSummary,
      snippets: ['- 官方发布说明 (2026-12-01): v2.4 正式发布 [https://example.com/release]'],
      fetchedPages: ['- Changelog (2026-12-02) [https://example.com/changelog]'],
      usedTools: true,
      locale: 'zh-CN',
    })
    assert.ok(assembled.includes('原始检索来源摘录：'))
    assert.ok(assembled.includes('https://example.com/release'))
    assert.ok(assembled.includes('已读取网页来源：'))
    assert.ok(assembled.includes('https://example.com/changelog'))
    assert.ok(!assembled.includes('DSML'))
  })

  it('formatTwoStepTailNote 配合 appendUserTailNotes 紧贴本轮 user 消息尾部注入', () => {
    const note = formatTwoStepTailNote('1. 2026-12-01 发布了 v2.4 版本', 'zh-CN')
    const out = appendUserTailNotes(
      [
        { role: 'user', content: '历史提问' },
        { role: 'assistant', content: [{ type: 'text', text: '历史回复' }] },
        { role: 'user', content: '帮我查最新版本' },
      ],
      [note]
    )
    // 历史消息丝毫未改
    assert.equal(out[0].content, '历史提问')
    // 检索资料紧贴本轮提问末尾
    assert.equal(typeof out[2].content, 'string')
    assert.ok((out[2].content as string).startsWith('帮我查最新版本'))
    assert.ok((out[2].content as string).includes('[客户端联网检索参考资料'))
    assert.ok((out[2].content as string).includes('v2.4'))
  })
})
