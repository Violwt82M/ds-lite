import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import type { Nodes, Parent } from 'mdast'
import {
  shouldCaptureScrollbarPointer,
  TOUCH_THUMB_TOLERANCE,
} from '../src/components/base/scrollbarHit.js'
import {
  computeVersionRestoreScrollTop,
  VERSION_TOP_PADDING,
} from '../src/components/messages/versionScroll.js'
import { getVisibleMessages, revealMessageBranch } from '../src/services/chat/branches.js'
import { buildSessionSearchDocs } from '../src/services/chat/searchIndex.js'
import type { AssistantMessage, Session, UserMessage } from '../src/services/chat/types.js'
import { toMdAst } from '../src/services/markdown/parse.js'
import { splitFoldableRounds } from '../src/services/memory/context.js'
import { IME_POST_COMPOSITION_GUARD_MS, isImeComposingKey } from '../src/utils/ime.js'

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

const makeRound = (index: number, hasFile = false): [UserMessage, AssistantMessage] => [
  {
    id: `u${index}`,
    parentId: index === 0 ? null : `a${index - 1}`,
    role: 'user',
    content: `第 ${index} 轮用户输入`.repeat(30),
    files: hasFile
      ? [
          {
            id: `f${index}`,
            name: `file-${index}.txt`,
            type: 'text/plain',
            size: 10_000,
            isImage: false,
            serverId: null,
          },
        ]
      : [],
    createdAt: index * 2,
  },
  {
    id: `a${index}`,
    parentId: `u${index}`,
    role: 'assistant',
    status: 'done',
    thinking: false,
    blocks: [{ type: 'text', text: `第 ${index} 轮回复`.repeat(30) }],
    createdAt: index * 2 + 1,
  },
]

describe('0.9.79 用户反馈一二档集中修复验证', () => {
  it('文游中中文标点紧贴 **加粗** 能正常解析为 strong，且不误伤行内代码与围栏代码块', () => {
    const md = [
      '他说**“别动！”**然后**（缓缓抬头）**递来**《密信》**。',
      '',
      '行内代码保留 `**不要加粗**`，正文里的**「强调」**照常加粗。',
      '',
      '```txt',
      '代码块里的 **“原样星号”** 不应被改写',
      '```',
    ].join('\n')

    const ast = toMdAst(md, { sources: undefined, disableLink: false })
    const strongTexts = collectNodes(ast, 'strong').map(textOf)
    assert.deepEqual(strongTexts, ['“别动！”', '（缓缓抬头）', '《密信》', '「强调」'])

    const inlineCodes = collectNodes(ast, 'inlineCode').map(textOf)
    assert.deepEqual(inlineCodes, ['**不要加粗**'])

    const codeBlocks = collectNodes(ast, 'code').map(textOf)
    assert.equal(codeBlocks.length, 1)
    assert.ok(codeBlocks[0].includes('**“原样星号”**'))

    // 边界：空格分隔的星号不误转、连续三星号不误拆
    const edgeAst = toMdAst('a ** b ** c 与 ***粗斜体***', { sources: undefined, disableLink: false })
    assert.equal(collectNodes(edgeAst, 'strong').map(textOf).includes(' b '), false)
  })

  it('iOS 15 兼容性守卫：src/ 全量源码禁止使用正则后行断言 (?<= / (?<!', () => {
    const walk = (dir: string, files: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        const st = statSync(full)
        if (st.isDirectory()) {
          walk(full, files)
        } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
          files.push(full)
        }
      }
      return files
    }
    const srcDir = resolve(process.cwd(), 'src')
    const offenders: string[] = []
    for (const file of walk(srcDir)) {
      const content = readFileSync(file, 'utf8')
      if (/\(\?<[=!]/.test(content)) {
        offenders.push(file)
      }
    }
    assert.deepEqual(offenders, [], `检测到不兼容 iOS 15 的正则后行断言: ${offenders.join(', ')}`)
  })

  it('macOS 拼音 IME 回车确认候选词（isComposing / keyCode 229 / compositionend 窗口）准确拦截', () => {
    assert.equal(isImeComposingKey({ nativeEvent: { isComposing: true, keyCode: 13 } }, 0, 1000), true)
    assert.equal(isImeComposingKey({ nativeEvent: { isComposing: false, keyCode: 229 } }, 0, 1000), true)
    assert.equal(isImeComposingKey({ keyCode: 229 }, 0, 1000), true)
    // compositionend 刚触发 20ms 后紧跟 keydown(Enter)：拦截
    assert.equal(
      isImeComposingKey({ nativeEvent: { isComposing: false, keyCode: 13 } }, 1000, 1020),
      true
    )
    // 超过保护窗口的正常回车：放行
    assert.equal(
      isImeComposingKey(
        { nativeEvent: { isComposing: false, keyCode: 13 } },
        1000,
        1000 + IME_POST_COMPOSITION_GUARD_MS + 10
      ),
      false
    )
  })

  it('右侧滚动条在触摸端仅按在滑块（含容差）上接管拖动，误触空白轨道不跳走；鼠标仍支持点轨道跳转', () => {
    // 滑块在 y = [200, 260]，手指误触顶部 y = 80（远离滑块）：不接管
    assert.deepEqual(
      shouldCaptureScrollbarPointer({ pointerType: 'touch', y: 80, thumbTop: 200, thumbHeight: 60 }),
      { capture: false, onThumb: false }
    )
    // 手指按在滑块上方容差内 y = 200 - TOUCH_THUMB_TOLERANCE：接管且按滑块相对拖动
    assert.deepEqual(
      shouldCaptureScrollbarPointer({
        pointerType: 'touch',
        y: 200 - TOUCH_THUMB_TOLERANCE,
        thumbTop: 200,
        thumbHeight: 60,
      }),
      { capture: true, onThumb: true }
    )
    // 鼠标点击空白轨道 y = 80：接管并允许点哪跳哪
    assert.deepEqual(
      shouldCaptureScrollbarPointer({ pointerType: 'mouse', y: 80, thumbTop: 200, thumbHeight: 60 }),
      { capture: true, onThumb: false }
    )
  })

  it('手动整理记忆显式指定保留最近轮数时严格保留该轮数，不会被踢到只剩 2~3 轮', () => {
    const rounds = Array.from({ length: 12 }, (_, idx) => makeRound(idx, idx === 6 || idx === 9))
    const { kept, foldable } = splitFoldableRounds(rounds, 100, 10)
    assert.equal(kept.length, 10)
    assert.equal(foldable.length, 2)
    assert.deepEqual(
      foldable.map(([u]) => u.id),
      ['u0', 'u1']
    )
    assert.equal(kept[0][0].id, 'u2')
    assert.equal(kept.at(-1)?.[0].id, 'u11')
  })

  it('搜索索引覆盖重新生成前的历史版本，且 revealMessageBranch 可跨分支切回并防环', () => {
    const session: Session = {
      id: 's1',
      title: '多版本会话',
      createdAt: 1,
      updatedAt: 10,
      rootMessageId: 'u1',
      messages: [
        {
          id: 'u1',
          parentId: null,
          selectedChildId: 'a1-v2',
          role: 'user',
          content: '写一段雨夜相遇',
          files: [],
          createdAt: 1,
        },
        {
          id: 'a1-v1',
          parentId: 'u1',
          selectedChildId: 'u2-old',
          role: 'assistant',
          status: 'done',
          thinking: false,
          blocks: [{ type: 'text', text: '旧版本里的紫藤花伞' }],
          createdAt: 2,
        },
        {
          id: 'u2-old',
          parentId: 'a1-v1',
          role: 'user',
          content: '旧分支里的追问指令',
          files: [],
          createdAt: 3,
        },
        {
          id: 'a1-v2',
          parentId: 'u1',
          role: 'assistant',
          status: 'done',
          thinking: false,
          blocks: [{ type: 'text', text: '新版本里的油纸伞' }],
          createdAt: 4,
        },
      ],
    }

    // 当前可见路径只有 v2，但搜索索引包含全部历史分支正文与用户指令
    assert.deepEqual(
      getVisibleMessages(session).map((m) => m.id),
      ['u1', 'a1-v2']
    )
    const docs = buildSessionSearchDocs(session)
    assert.ok(docs.some((d) => d.id === 'a1-v1' && d.text.includes('紫藤花伞')))
    assert.ok(docs.some((d) => d.id === 'u2-old' && d.text.includes('旧分支里的追问指令')))
    assert.ok(docs.some((d) => d.id === 'a1-v2' && d.text.includes('油纸伞')))

    // 揭示深层旧分支消息 u2-old：自动把 u1.selectedChildId 切回 a1-v1
    const revealed = revealMessageBranch(session, 'u2-old')
    assert.deepEqual(
      getVisibleMessages(revealed).map((m) => m.id),
      ['u1', 'a1-v1', 'u2-old']
    )

    // 人为构造 parentId 成环的脏会话：绝不死循环爆栈
    const cyclic: Session = {
      ...session,
      messages: [
        { ...session.messages[0], parentId: 'a1-v1' },
        { ...session.messages[1], parentId: 'u1' },
      ],
    }
    assert.doesNotThrow(() => revealMessageBranch(cyclic, 'a1-v1'))
  })

  it('方案 B 版本切换滚动补偿：长切短加顶部刹车不把用户消息拽到中间，短切长/长切中长稳住按钮', () => {
    const viewportTop = 60
    const safeTop = viewportTop + VERSION_TOP_PADDING // 84

    // 1. 长切极短：新消息顶部已在屏幕下方 300px，不回拉，避免把上面用户消息拽到屏幕正中
    assert.equal(
      computeVersionRestoreScrollTop({
        currentScrollTop: 500,
        maxScrollTop: 800,
        scrollViewportTop: viewportTop,
        anchorTop: 650,
        switcherTop: 500,
        messageTop: 300,
        prevMessageTop: -600,
      }),
      500
    )

    // 2. 长切较短：全拉 -170 会把顶部推到 150 > 84，刹车在 84px（delta = -104）
    assert.equal(
      computeVersionRestoreScrollTop({
        currentScrollTop: 500,
        maxScrollTop: 800,
        scrollViewportTop: viewportTop,
        anchorTop: 650,
        switcherTop: 480,
        messageTop: -20,
        prevMessageTop: -600,
      }),
      500 + (-20 - safeTop)
    )

    // 3. 长切中长（新版本顶部仍在视口上方）：完整回拉 -150，按钮原地不动方便连点
    assert.equal(
      computeVersionRestoreScrollTop({
        currentScrollTop: 500,
        maxScrollTop: 800,
        scrollViewportTop: viewportTop,
        anchorTop: 650,
        switcherTop: 500,
        messageTop: -150,
        prevMessageTop: -600,
      }),
      350
    )

    // 4. 短切更短（原顶部本就在 260px）：原顶部与上方用户消息纹丝不动
    assert.equal(
      computeVersionRestoreScrollTop({
        currentScrollTop: 400,
        maxScrollTop: 800,
        scrollViewportTop: viewportTop,
        anchorTop: 420,
        switcherTop: 360,
        messageTop: 260,
        prevMessageTop: 260,
      }),
      400
    )

    // 5. 短切长：向下滚 +200 把按钮稳回手指原位
    assert.equal(
      computeVersionRestoreScrollTop({
        currentScrollTop: 400,
        maxScrollTop: 1000,
        scrollViewportTop: viewportTop,
        anchorTop: 420,
        switcherTop: 620,
        messageTop: 260,
        prevMessageTop: 260,
      }),
      600
    )
  })

  it('源码架构守卫：底部导航安全区、insets 恢复与防横向溢出规则存在', () => {
    const root = resolve(process.cwd())
    const siderCss = readFileSync(resolve(root, 'src/components/sider/Sider.module.css'), 'utf8')
    assert.ok(siderCss.includes('--ds-nav-inset'), '侧边栏底部设置按钮必须避让系统导航栏')

    const messageListCss = readFileSync(
      resolve(root, 'src/components/messages/MessageList.module.css'),
      'utf8'
    )
    assert.ok(messageListCss.includes('overflow-anchor: none'), '滚动区应关闭原生滚动锚定防切版本跳动')

    const mainActivity = readFileSync(
      resolve(root, 'android/app/src/main/java/com/dslite/app/MainActivity.java'),
      'utf8'
    )
    assert.ok(mainActivity.includes('requestApplyInsets'), 'MainActivity 应主动补发 insets')
    assert.ok(!mainActivity.includes('ime.bottom)'), '严禁给 content 加 ime.bottom padding')

    const assistantCss = readFileSync(
      resolve(root, 'src/components/messages/AssistantMessage.module.css'),
      'utf8'
    )
    assert.ok(!assistantCss.includes('content-visibility: auto'), '移除易致定制 WebView 裁切的 content-visibility')
  })
})
