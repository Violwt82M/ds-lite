import type {
  Node as MdAstNode,
  Nodes,
  Parent,
  PhrasingContent,
  RootContent,
  Root,
  Text,
} from 'mdast'
import { findAndReplace } from 'mdast-util-find-and-replace'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'
import { stripSpecialTokens } from '../../utils/specialTokens.js'
import type { Source } from '../chat/view.js'

/** 正文里的 [citation:N]，已换成对应来源 */
export interface CitationNode extends MdAstNode {
  type: 'citation'
  source: Source
}

/** 白名单内联 HTML 收成的元素节点，见下面 groupInlineHtml */
export interface HtmlElementNode extends MdAstNode {
  type: 'htmlElement'
  tag: string
  children: PhrasingContent[]
}

declare module 'mdast' {
  interface RootContentMap {
    citation: CitationNode
  }

  interface PhrasingContentMap {
    citation: CitationNode
    htmlElement: HtmlElementNode
  }
}

const text = (value: string): Text => ({ type: 'text', value })

/**
 * 解析正文，并把渲染器不单独处理的节点提前换掉，渲染时无需再读原文：
 * - 传入 sources 时，[citation:N] 换成角标节点，找不到来源的直接去掉
 * - disableLink 时链接只保留文字
 * - 删除线保留原样的 ~ 定界符，脚注、引用式链接与定义显示原文
 */
export function toMdAst(
  input: string,
  { sources, disableLink }: { sources: Source[] | undefined; disableLink: boolean }
): Root {
  // 最后一道显示兜底：流式/加载路径漏过来的 DSML 与特殊 token 不进 markdown
  // （思考、模板提示等所有走 markdown 渲染的文本都经过这里）
  const source = preprocessCjkStrong(stripSpecialTokens(input))
  const ast = fromMarkdown(source, {
    extensions: [
      // codeIndented 语法导致有前导空格的列表无法正常渲染
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })
  if (sources) {
    const sourcesByIndex = new Map(sources.map((source) => [source.index, source]))
    findAndReplace(
      ast,
      [
        /\[citation:(\d+)\]/g,
        (_: string, index: string): CitationNode | '' => {
          const source = sourcesByIndex.get(Number(index))
          return source ? { type: 'citation', source } : ''
        },
      ],
      { ignore: ['linkReference'] }
    )
  }
  groupInlineHtml(ast)
  const raw = (node: Nodes) => source.slice(node.position?.start.offset, node.position?.end.offset)
  // 先处理子节点，再按需把当前节点换成若干节点
  const simplify = (node: Nodes): Nodes[] => {
    if ('children' in node) {
      ;(node as Parent).children = (node.children as unknown as Nodes[]).flatMap(
        simplify
      ) as RootContent[]
    }
    switch (node.type) {
      case 'link':
        return disableLink ? (node.children as unknown as Nodes[]) : [node]
      case 'delete': {
        // 解析器保证首尾定界符等长
        const delimiter = raw(node).match(/^~+/)?.[0] ?? ''
        return [text(delimiter), ...(node.children as unknown as Nodes[]), text(delimiter)]
      }
      case 'footnoteReference':
      case 'imageReference':
      case 'linkReference':
        return [text(raw(node))]
      case 'footnoteDefinition':
      case 'definition':
        return [{ type: 'paragraph', children: [text(raw(node))] }]
      default:
        return [node]
    }
  }
  simplify(ast)
  return ast
}

/**
 * 内联 HTML 白名单：美化包 / 角色卡里常用 <u>、<mark>、<sub>、<sup> 做排版。
 * Markdown 会把 <u>文字</u> 拆成三个平级节点（html / text / html），组件层按节点
 * 渲染既包不住文字、还会把闭标签当正文漏出来（正文里出现 </u>），所以必须在 AST
 * 层先把开闭标签配对收成一个节点。属性一律丢弃，落单的标签直接丢掉。
 */
const INLINE_HTML_TAGS = new Set([
  'u',
  'mark',
  'b',
  'strong',
  'i',
  'em',
  's',
  'del',
  'sub',
  'sup',
  'small',
])

const OPEN_TAG = /^<([a-zA-Z][\w-]*)(?:\s[^>]*)?>$/
const CLOSE_TAG = /^<\/([a-zA-Z][\w-]*)\s*>$/

const groupInlineHtml = (node: Nodes): void => {
  if (!('children' in node)) {
    return
  }
  const children = node.children as Nodes[]
  const output: Nodes[] = []
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    if (child.type === 'html') {
      const value = child.value.trim()
      // <br> / <br/> 直接保留给渲染层转成换行，避免落入 OPEN_TAG 分支被当成落单标签吞掉
      if (/^<br\s*\/?>$/i.test(value)) {
        output.push(child)
        continue
      }
      const open = OPEN_TAG.exec(value)
      const tag = open ? open[1].toLowerCase() : ''
      if (open && INLINE_HTML_TAGS.has(tag)) {
        let depth = 1
        let end = -1
        for (let cursor = index + 1; cursor < children.length; cursor += 1) {
          const candidate = children[cursor]
          if (candidate.type !== 'html') {
            continue
          }
          const text = candidate.value.trim()
          const openCandidate = OPEN_TAG.exec(text)
          const closeCandidate = CLOSE_TAG.exec(text)
          if (openCandidate && openCandidate[1].toLowerCase() === tag) {
            depth += 1
          } else if (closeCandidate && closeCandidate[1].toLowerCase() === tag) {
            depth -= 1
            if (depth === 0) {
              end = cursor
              break
            }
          }
        }
        if (end !== -1) {
          const element =
            tag === 'strong'
              ? ({
                  type: 'strong',
                  children: children.slice(index + 1, end),
                } as unknown as Nodes)
              : ({
                  type: 'htmlElement',
                  tag,
                  children: children.slice(index + 1, end),
                } as unknown as Nodes)
          output.push(element)
          index = end
          continue
        }
      }
      // 落单的开闭标签（或恶意标签的子串）不显示尖括号；其它 html（注释等）保持原样
      if (open || CLOSE_TAG.test(value)) {
        continue
      }
      output.push(child)
      continue
    }
    output.push(child)
  }
  ;(node as Parent).children = output as RootContent[]
  for (const child of output) {
    groupInlineHtml(child)
  }
}

/**
 * CommonMark 规范在「中文/全角标点紧贴 **」时会判定为非法定界符，一行出现多组时甚至会把
 * 两组之间的正常正文反着加粗（例如 `他说**“别动！”**然后**（抬头）**` 会错把 `然后` 加粗）。
 *
 * 在送入 fromMarkdown 前按词法跳过围栏代码块、行内代码与数学公式，只对普通文本中
 * 「首尾紧贴标点/符号的成对 `**...**`」转为白名单 `<strong>...</strong>`（后续在 AST 层
 * 统一归一为标准 strong 节点），既彻底规避错位配对，又不留任何零宽脏字符。
 */
const PUNCT_OR_SYMBOL = /[\p{P}\p{S}]/u
const WHITESPACE_CHAR = /\s/

/**
 * 线性扫描替换单个普通文本段中「首尾紧贴标点/符号的成对 **...**」：
 * - 不用正则负向后行断言，100% 兼容 iOS 15 / 旧版 Safari 与所有 WebView；
 * - 严格 O(n) 扫描，超长单行文本无正则回溯卡顿风险。
 */
const rewritePlainTextStrong = (segment: string): string => {
  if (!segment.includes('**')) {
    return segment
  }
  let out = ''
  let cursor = 0
  const len = segment.length
  while (cursor < len) {
    const open = segment.indexOf('**', cursor)
    if (open === -1) {
      out += segment.slice(cursor)
      break
    }
    const beforeOpen = open > 0 ? segment[open - 1] : ''
    const afterOpen = open + 2 < len ? segment[open + 2] : ''
    // 跳过连续 3 个以上星号（如 ***粗斜体***）或开标记后紧跟空白
    if (beforeOpen === '*' || afterOpen === '*' || !afterOpen || WHITESPACE_CHAR.test(afterOpen)) {
      let skip = open + 2
      while (skip < len && segment[skip] === '*') {
        skip += 1
      }
      out += segment.slice(cursor, skip)
      cursor = skip
      continue
    }
    // 寻找对应的闭合 **（同样不能是 *** 且闭标记前不能是空白）
    let searchFrom = open + 2
    let close = -1
    while (searchFrom < len) {
      const candidate = segment.indexOf('**', searchFrom)
      if (candidate === -1) {
        break
      }
      const beforeClose = segment[candidate - 1]
      const afterClose = candidate + 2 < len ? segment[candidate + 2] : ''
      if (beforeClose === '*' || afterClose === '*') {
        let skip = candidate + 2
        while (skip < len && segment[skip] === '*') {
          skip += 1
        }
        searchFrom = skip
        continue
      }
      if (!WHITESPACE_CHAR.test(beforeClose)) {
        close = candidate
        break
      }
      searchFrom = candidate + 2
    }
    if (close === -1) {
      out += segment.slice(cursor, open + 2)
      cursor = open + 2
      continue
    }
    const inner = segment.slice(open + 2, close)
    const first = inner[0] ?? ''
    const last = inner[inner.length - 1] ?? ''
    out += segment.slice(cursor, open)
    if (PUNCT_OR_SYMBOL.test(first) || PUNCT_OR_SYMBOL.test(last)) {
      out += `<strong>${inner}</strong>`
    } else {
      out += segment.slice(open, close + 2)
    }
    cursor = close + 2
  }
  return out
}

const hasUnescapedPipe = (line: string): boolean => {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '|') {
      let backslashes = 0
      for (let b = i - 1; b >= 0 && line[b] === '\\'; b -= 1) {
        backslashes += 1
      }
      if (backslashes % 2 === 0) {
        return true
      }
    }
  }
  return false
}

const rewritePlainTextSegment = (segment: string, splitPipes: boolean): string => {
  if (!splitPipes || !segment.includes('|')) {
    return rewritePlainTextStrong(segment)
  }
  let out = ''
  let start = 0
  for (let i = 0; i < segment.length; i += 1) {
    if (segment[i] === '|') {
      let backslashes = 0
      for (let b = i - 1; b >= start && segment[b] === '\\'; b -= 1) {
        backslashes += 1
      }
      if (backslashes % 2 === 0) {
        out += rewritePlainTextStrong(segment.slice(start, i))
        out += '|'
        start = i + 1
      }
    }
  }
  out += rewritePlainTextStrong(segment.slice(start))
  return out
}

const preprocessInlineLine = (line: string): string => {
  if (!line.includes('**')) {
    return line
  }
  const splitPipes = hasUnescapedPipe(line)
  let out = ''
  let i = 0
  let plainStart = 0
  while (i < line.length) {
    const ch = line[i]
    // 跳过行内代码 `...`（支持多反引号定界）
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < line.length && line[i + ticks] === '`') {
        ticks += 1
      }
      const fence = '`'.repeat(ticks)
      const close = line.indexOf(fence, i + ticks)
      if (close !== -1) {
        out += rewritePlainTextSegment(line.slice(plainStart, i), splitPipes)
        out += line.slice(i, close + ticks)
        i = close + ticks
        plainStart = i
        continue
      }
      i += ticks
      continue
    }
    // 跳过行内/块级数学公式 $...$ 或 $$...$$（忽略转义 \$）
    if (ch === '$' && line[i - 1] !== '\\') {
      const delim = line[i + 1] === '$' ? '$$' : '$'
      const close = line.indexOf(delim, i + delim.length)
      if (close !== -1) {
        out += rewritePlainTextSegment(line.slice(plainStart, i), splitPipes)
        out += line.slice(i, close + delim.length)
        i = close + delim.length
        plainStart = i
        continue
      }
    }
    i += 1
  }
  out += rewritePlainTextSegment(line.slice(plainStart), splitPipes)
  return out
}

const preprocessCjkStrong = (input: string): string => {
  if (!input.includes('**')) {
    return input
  }
  const lines = input.split('\n')
  let fenceChar = ''
  let fenceLen = 0
  let inMathBlock = false
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]
    const trimmed = line.trimStart()
    if (fenceChar) {
      const closeMatch = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`)
      if (closeMatch.test(trimmed)) {
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }
    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (openMatch) {
      fenceChar = openMatch[1][0]
      fenceLen = openMatch[1].length
      continue
    }
    if (/^\$\$\s*$/.test(trimmed)) {
      inMathBlock = !inMathBlock
      continue
    }
    if (inMathBlock) {
      continue
    }
    lines[idx] = preprocessInlineLine(line)
  }
  return lines.join('\n')
}
