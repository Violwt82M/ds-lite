import { sanitizeSurrogates } from '../../utils/safeText.js'
import { stripSpecialTokens } from '../../utils/specialTokens.js'
import { estimateTextTokens } from '../../utils/textTokens.js'
import { streamMessage } from '../api/client.js'
import type { ChatModel, FileBlockParam, MessageParam, ServerToolBlock, TextBlockParam } from '../api/types.js'
import type { Locale } from '../settings.js'
import { normalizeLatestReminder } from './latestReminder.js'
import { getContextRounds } from './reply.js'
import { buildRequest } from './request.js'
import type { AssistantMessage, Message, UserMessage } from './types.js'

/** 第一步（扩展模式 32,768 token 上限）的总输入安全预算，留足余量防止 400 */
const STEP1_HISTORY_BUDGET_TOKENS = 7_000
const STEP1_MAX_ROUNDS = 6
const STEP1_MEMORY_MAX_CHARS = 2_400
const STEP1_ROUND_USER_MAX_CHARS = 1_400
const STEP1_ROUND_ASSISTANT_MAX_CHARS = 1_800
const STEP1_QUESTION_MAX_CHARS = 6_000
const STEP1_MAX_IMAGES = 4
const STEP1_IMAGE_TOKENS = 1_024

const MAX_SUMMARY_BODY_CHARS = 4_500
const MAX_SNIPPET_CHARS = 220
const MAX_SNIPPET_COUNT = 8
const MAX_FETCHED_COUNT = 6
const MAX_COMBINED_SUMMARY_CHARS = 7_000

const STEP1_SYSTEM_ZH = `你是一个高精准度的联网检索助手。用户当前处于超长对话中，你的唯一任务是针对【本轮唯一检索目标】提炼精准关键词，调用联网搜索或阅读链接工具获取最新、可靠的事实资料，并整理出客观摘要供主模型作答。

严格规则：
1. 唯一目标：只围绕【本轮唯一检索目标】检索；【长期记忆与背景】【近期对话背景】仅用于消解代词指代（如“它”“那个版本”“前面提到的那个人”）和补全专有名词，绝不要去搜索已经聊完的旧话题。
2. 精准提词：先在心里把代词还原为具体实体名、时间点与限定条件再发起搜索；若目标包含多个明确子项，请分别检索确保覆盖完整。
3. 必须实搜：只要目标涉及实时信息、外部事实核查、数据/版本查询或网页链接，必须调用联网搜索或阅读链接工具，不要凭旧记忆猜测或反问用户；仅当目标纯属对既有对话文本的润色/改写且明显不需要任何外部信息时才可不调用工具。
4. 客观简明：只输出分点整理的「联网检索参考摘要」（含关键事实、时间、数据与来源标题/链接），不要扮演人设，不要替主模型展开闲聊。`

const STEP1_SYSTEM_EN = `You are a high-precision web research assistant supporting a long-context conversation. Your sole job is to extract accurate search queries for [Current Target Query], call web search or read-link tools to fetch reliable up-to-date facts, and compile an objective reference brief for the main model.

Strict rules:
1. Single focus: Search ONLY for [Current Target Query]. Use [Long-Term Memory] and [Recent Background] strictly to resolve pronouns and entity names; NEVER search already-finished older topics.
2. Precise queries: Resolve ambiguous references into concrete names, dates, and constraints before searching; cover distinct sub-questions if present.
3. Always verify with tools: Whenever the target asks for current facts, lookup, verification, or URLs, call search/read-link tools rather than guessing or asking follow-up questions.
4. Concise output: Return only a concise, factual bulleted brief (key facts, dates, numbers, and source titles/URLs). Do not roleplay or write a full conversational reply.`

/**
 * 首尾保留截断：保留开头（主题/语境）与结尾（结论/最终提问指令），省略中间冗余段落。
 * 相比单纯从头截断，可避免长回复或长粘贴提问末尾最关键的实体与指令被切掉。
 */
export const clipHeadTail = (
  text: string,
  maxChars: number,
  tailRatio = 0.65,
  locale: Locale = 'zh-CN'
): string => {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) {
    return trimmed
  }
  const sep = locale === 'en-US' ? '\n...(middle omitted)...\n' : '\n…（中间省略）…\n'
  const avail = Math.max(40, maxChars - sep.length)
  const headLen = Math.max(20, Math.floor(avail * (1 - tailRatio)))
  const tailLen = Math.max(20, avail - headLen)
  return `${trimmed.slice(0, headLen).trimEnd()}${sep}${trimmed.slice(trimmed.length - tailLen).trimStart()}`
}

const assistantPlainText = (message: AssistantMessage): string =>
  message.blocks
    .filter((block) => block.type === 'text' && !block.isTemplate)
    .map((block) => (block.type === 'text' ? block.text.trim() : ''))
    .filter(Boolean)
    .join('\n')

const cleanStep1Output = (text: string): string =>
  stripSpecialTokens(sanitizeSurrogates(text)).trim()

export type BuildStep1PayloadOptions = {
  history: Message[]
  question: UserMessage
  latestReminder: string
  folded?: ReadonlySet<string>
  memorySection?: string
  locale?: Locale
}

export type Step1Payload = {
  system: string
  messages: MessageParam[]
  /** 估算的文字与图片总 token，用于调试与单测守卫（恒低于 32,768 扩展上限） */
  estimatedTokens: number
}

/**
 * 构造第一步检索请求：
 * - 用 getContextRounds 清洗历史并排除已折叠轮次，杜绝报错空消息与角色错乱；
 * - 按安全 token 预算从新到旧收集背景，每条做「首尾保留」截断，并附精简记忆笔记消歧；
 * - 把背景材料与【本轮唯一检索目标】装进单一结构化 user 消息严格隔离，避免平铺多轮对话导致搜索跑偏；
 * - 透传本轮图片附件（最多 4 张，扩展模式支持 image 块、不支持 document 块），支持长上下文看图搜。
 */
export const buildStep1Payload = (options: BuildStep1PayloadOptions): Step1Payload => {
  const {
    history,
    question,
    latestReminder,
    folded,
    memorySection = '',
    locale = 'zh-CN',
  } = options
  const zh = locale !== 'en-US'

  // 1) 本轮图片（扩展模式支持 image 块；document 块会 400，只用文件名提示）
  const imageBlocks: FileBlockParam[] = question.files
    .flatMap(({ isImage, serverId }): FileBlockParam[] =>
      isImage && serverId ? [{ type: 'image', source: { type: 'file', file_id: serverId } }] : []
    )
    .slice(0, STEP1_MAX_IMAGES)
  const docNames = question.files
    .filter((file) => !file.isImage)
    .map((file) => file.displayName || file.name)
    .filter(Boolean)

  // 2) 本轮唯一检索目标（保留首尾，70% 权重给末尾以保住长粘贴后的真实提问）
  const rawQuestion = question.content.trim()
  const questionBody = rawQuestion
    ? clipHeadTail(rawQuestion, STEP1_QUESTION_MAX_CHARS, 0.7, locale)
    : imageBlocks.length > 0
      ? zh
        ? '请结合附图内容进行联网检索。'
        : 'Please search the web based on the attached image(s).'
      : zh
        ? '请帮我检索相关最新资料。'
        : 'Please search for relevant up-to-date information.'

  // 3) 精简长期记忆（帮助第一步消解专有名词与代称，不直接作为检索目标）
  const clippedMemory = memorySection.trim()
    ? clipHeadTail(memorySection, STEP1_MEMORY_MAX_CHARS, 0.5, locale)
    : ''

  // 4) 清洗后的近期有效未折叠轮次（从新到旧按预算填入，最多 6 轮）
  const validRounds = getContextRounds(history).filter(
    ([, reply]) => !(folded?.has(reply.id) ?? false)
  )
  const imageTokenCost = imageBlocks.length * STEP1_IMAGE_TOKENS
  const memoryTokens = clippedMemory ? estimateTextTokens(clippedMemory) : 0
  const historyBudget = Math.max(
    1_500,
    STEP1_HISTORY_BUDGET_TOKENS - imageTokenCost - Math.min(2_000, memoryTokens)
  )
  const pickedRounds: string[] = []
  let historyTokensUsed = 0
  for (let i = validRounds.length - 1; i >= 0 && pickedRounds.length < STEP1_MAX_ROUNDS; i -= 1) {
    const [user, reply] = validRounds[i]
    const fileTag =
      user.files.length > 0
        ? zh
          ? `[附件：${user.files.map((f) => f.displayName || f.name).join('、')}]\n`
          : `[Attachments: ${user.files.map((f) => f.displayName || f.name).join(', ')}]\n`
        : ''
    const uText = clipHeadTail(`${fileTag}${user.content}`, STEP1_ROUND_USER_MAX_CHARS, 0.65, locale)
    const aText = clipHeadTail(assistantPlainText(reply), STEP1_ROUND_ASSISTANT_MAX_CHARS, 0.65, locale)
    if (!uText && !aText) {
      continue
    }
    const block = zh
      ? `用户：${uText || '（无文字）'}\n助手：${aText || '（无文字）'}`
      : `User: ${uText || '(no text)'}\nAssistant: ${aText || '(no text)'}`
    const cost = estimateTextTokens(block)
    if (pickedRounds.length > 0 && historyTokensUsed + cost > historyBudget) {
      break
    }
    pickedRounds.unshift(block)
    historyTokensUsed += cost
  }

  // 5) 组装严格分块隔离的检索提示（背景与当前目标明确划界）
  const sections: string[] = []
  if (clippedMemory) {
    sections.push(
      zh
        ? `【长期记忆与背景（仅供参考消歧，切勿直接检索其中旧话题）】\n${clippedMemory}`
        : `[Long-Term Memory (disambiguation only — do NOT search old topics)]\n${clippedMemory}`
    )
  }
  if (pickedRounds.length > 0) {
    sections.push(
      zh
        ? `【近期对话背景（由旧到新，仅用于理解指代关系，切勿偏题去搜旧话题）】\n${pickedRounds.join('\n---\n')}`
        : `[Recent Background (oldest to newest, for reference resolution only — do NOT search finished topics)]\n${pickedRounds.join('\n---\n')}`
    )
  }
  if (docNames.length > 0) {
    sections.push(
      zh
        ? `【本轮文档附件提示】${docNames.join('、')}`
        : `[Current turn document attachments] ${docNames.join(', ')}`
    )
  }
  sections.push(
    zh
      ? `【本轮唯一检索目标（请严格聚焦此处需求提炼关键词并联网搜索）】\n${questionBody}`
      : `[Current Target Query (focus web search strictly on this request)]\n${questionBody}`
  )

  const promptText = sections.join('\n\n')
  const messages: MessageParam[] = []
  // latest_reminder 必须紧挨在 user 之前且格式合法，否则服务端 400
  const normalizedReminder = normalizeLatestReminder(latestReminder)
  if (normalizedReminder) {
    messages.push({ role: 'latest_reminder', content: normalizedReminder })
  }
  if (imageBlocks.length > 0) {
    const content: (FileBlockParam | TextBlockParam)[] = [
      ...imageBlocks,
      { type: 'text', text: promptText },
    ]
    messages.push({ role: 'user', content })
  } else {
    messages.push({ role: 'user', content: promptText })
  }

  const system = zh ? STEP1_SYSTEM_ZH : STEP1_SYSTEM_EN
  const estimatedTokens =
    estimateTextTokens(system) + estimateTextTokens(promptText) + imageTokenCost + 64

  return { system, messages, estimatedTokens }
}

/** 汇总第一步的摘要与原始检索出处（始终保留关键原始条目，防止二次转述丢细节或丢链接） */
export const assembleTwoStepSummary = (options: {
  textSummary: string
  snippets: readonly string[]
  fetchedPages: readonly string[]
  usedTools: boolean
  locale?: Locale
}): string => {
  const { textSummary, snippets, fetchedPages, usedTools, locale = 'zh-CN' } = options
  // 未实际调用任何搜索/读链接工具时，不输出伪造的“检索参考资料”
  if (!usedTools) {
    return ''
  }
  const zh = locale !== 'en-US'
  const cleanSummary = cleanStep1Output(textSummary)
  const parts: string[] = []
  if (cleanSummary) {
    parts.push(
      cleanSummary.length <= MAX_SUMMARY_BODY_CHARS
        ? cleanSummary
        : clipHeadTail(cleanSummary, MAX_SUMMARY_BODY_CHARS, 0.5, locale)
    )
  }
  if (snippets.length > 0) {
    const head = zh ? '原始检索来源摘录：' : 'Raw search source excerpts:'
    parts.push(`${head}\n${snippets.slice(0, MAX_SNIPPET_COUNT).join('\n')}`)
  }
  if (fetchedPages.length > 0) {
    const head = zh ? '已读取网页来源：' : 'Fetched web pages:'
    parts.push(`${head}\n${fetchedPages.slice(0, MAX_FETCHED_COUNT).join('\n')}`)
  }
  const combined = cleanStep1Output(parts.join('\n\n'))
  return combined.length <= MAX_COMBINED_SUMMARY_CHARS
    ? combined
    : `${combined.slice(0, MAX_COMBINED_SUMMARY_CHARS)}…`
}

/**
 * 把两步法检索资料包装为本轮用户消息的尾部附注（由 appendUserTailNotes 紧贴本轮提问注入）：
 * - 相比塞进最顶部的 system，距离本轮提问为 0 token，主模型注意力显著更集中；
 * - 不修改 system，100% 保住前面几万～几十万 token 历史对话的 API 前缀缓存。
 */
export const formatTwoStepTailNote = (summary: string, locale: Locale = 'zh-CN'): string => {
  const clean = cleanStep1Output(summary)
  if (!clean) {
    return ''
  }
  if (locale === 'en-US') {
    return [
      '[Client Web Search Reference — Newly retrieved web findings for this turn, injected by the client (not typed by the user). Ground your answer to the latest user request in these findings alongside the full conversation history and attachments; do not mention this wrapper tag.]',
      clean,
      '[/Client Web Search Reference]',
    ].join('\n')
  }
  return [
    '[客户端联网检索参考资料 — 以下为系统刚针对本条提问检索到的最新网页资料，非用户手打内容；请结合这些最新资料、完整历史上下文与附件内容准确回答本轮提问，切勿机械复述本标记]',
    clean,
    '[/客户端联网检索参考资料]',
  ].join('\n')
}

export type TwoStepSearchResult = {
  /** 注入第二步本轮末尾附注的检索摘要（仅在 usedTools 为 true 时非空） */
  summary: string
  /** 第一步是否实际触发了搜索或阅读链接工具 */
  usedTools: boolean
}

/**
 * 联网搜索「两步法」第一步：
 * 用结构化精简上下文（隔离背景与当前检索目标，远低于服务端 32,768 token 的扩展模式上限）
 * 调用联网搜索 / 阅读链接工具，实时把工具块透传给界面，并汇总事实摘要交给第二步主请求。
 * 第二步主请求走标准模式（1M 上下文上限），完整保留全部长对话与附件，且不改 system 保住前缀缓存。
 */
export const runTwoStepSearch = async (options: {
  apiKey: string
  model: ChatModel
  history: Message[]
  question: UserMessage
  latestReminder: string
  search: boolean
  thinking?: boolean
  folded?: ReadonlySet<string>
  memorySection?: string
  locale?: Locale
  signal: AbortSignal
  onToolBlock: (block: ServerToolBlock) => void
}): Promise<TwoStepSearchResult | null> => {
  const {
    apiKey,
    model,
    history,
    question,
    latestReminder,
    search,
    thinking = false,
    folded,
    memorySection,
    locale = 'zh-CN',
    signal,
    onToolBlock,
  } = options

  const payload = buildStep1Payload({
    history,
    question,
    latestReminder,
    folded,
    memorySection,
    locale,
  })

  const built = buildRequest({
    model,
    system: payload.system,
    messages: payload.messages,
    // 传完整原文判断 URL_PATTERN，避免链接落在长输入末尾被漏判
    questionText: question.content,
    search,
    safety: 'low',
    // 用户开启深度思考时允许第一步走 low 档边想边搜，先理清指代与意图再出搜索词
    thinking,
    effort: thinking ? 'low' : undefined,
    wantTitle: false,
    inputTokens: 0,
    forceStandard: false,
  })
  if (built.body.tools.length === 0) {
    return null
  }

  let usedTools = false
  let textSummary = ''
  const seenSnippetUrls = new Set<string>()
  const snippets: string[] = []
  const seenFetchUrls = new Set<string>()
  const fetchedPages: string[] = []

  const events = streamMessage(apiKey, built.body, signal)
  for await (const event of events) {
    if (event.type === 'content_block_start') {
      const block = event.content_block
      if (
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'web_fetch_tool_result'
      ) {
        usedTools = true
        onToolBlock(block)
        if (block.type === 'web_search_tool_result') {
          for (const item of block.content) {
            if (item.type === 'web_search_result' && !seenSnippetUrls.has(item.url)) {
              seenSnippetUrls.add(item.url)
              const age = item.page_age ? ` (${item.page_age.slice(0, 10)})` : ''
              const brief = clipHeadTail(item.snippet || '', MAX_SNIPPET_CHARS, 0.4, locale)
              snippets.push(`- ${item.title}${age}: ${brief} [${item.url}]`)
            }
          }
        } else if (
          block.type === 'web_fetch_tool_result' &&
          block.content.type === 'web_fetch_result' &&
          !seenFetchUrls.has(block.content.url)
        ) {
          seenFetchUrls.add(block.content.url)
          const title = block.content.content.title?.trim() || block.content.url
          const pub = block.content.published_at ? ` (${block.content.published_at.slice(0, 10)})` : ''
          fetchedPages.push(`- ${title}${pub} [${block.content.url}]`)
        }
      } else if (block.type === 'text' && block.text) {
        textSummary += block.text
      }
    } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      textSummary += event.delta.text
    }
  }

  const summary = assembleTwoStepSummary({
    textSummary,
    snippets,
    fetchedPages,
    usedTools,
    locale,
  })
  return { summary, usedTools }
}
