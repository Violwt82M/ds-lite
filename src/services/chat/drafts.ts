import { create } from 'zustand'
import type { TranslationMessage } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import { compressChatImage } from '../../utils/image.js'
import {
  cancelUpload,
  isImage,
  resolveMimeType,
  uploadAttachment,
  truncateTextFile,
  validateFiles,
  type TextTruncation,
  type UploadTask,
} from '../attachments.js'
import { useSettings } from '../settings.js'
import type { FileAttachment } from './types.js'

export type DraftAttachment = {
  /** 本地标识，也是 IndexedDB 原件与上传任务的 key */
  id: string
  file: File
  isImage: boolean
  previewUrl: string | null
  /** 超过单份文档预算被本地截断时记录比例，用于卡片文案「模型仅阅读了 xx%」 */
  truncated?: TextTruncation
  /** 本地估算的 token：水位条与护栏用，避免按体积猜得离谱 */
  tokens?: number
  /** 截断前的原文件体积：卡片上仍显示原文大小 */
  originalSize?: number
  /** Office/电子书已本地抽成纯文本 */
  extracted?: boolean
  /** 抽取后的展示名（原文件名） */
  displayName?: string
}

type Draft = { text: string; attachments: DraftAttachment[] }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** 草稿只保存在本次页面的内存中，独立于会话详情缓存；null 是新对话的草稿。 */
export const useDrafts = create<{ drafts: Map<string | null, Draft> }>(() => ({
  drafts: new Map(),
}))

export const getDraft = (sessionId: string | null): Draft =>
  useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT

const updateDraft = (sessionId: string | null, update: (draft: Draft) => Draft) =>
  useDrafts.setState((state) => {
    const draft = update(state.drafts.get(sessionId) ?? EMPTY_DRAFT)
    const drafts = new Map(state.drafts)
    if (draft.text || draft.attachments.length > 0) {
      drafts.set(sessionId, draft)
    } else {
      drafts.delete(sessionId)
    }
    return { drafts }
  })

export const setDraftText = (sessionId: string | null, text: string) =>
  updateDraft(sessionId, (draft) => ({ ...draft, text }))

const upload = (attachment: DraftAttachment, apiKey: string) => {
  // 上传任务负责记录错误，输入框的附件卡片展示失败及重试入口。
  void uploadAttachment(
    apiKey,
    attachment.id,
    attachment.file,
    attachment.file.name,
    attachment.isImage
  ).catch(() => {})
}

/** 校验、预处理（图片高清压缩 / 文档截断或抽取）并启动上传；供输入框草稿与消息编辑共用。 */
export const prepareAndUploadAttachments = async (
  files: File[],
  currentCount: number,
  apiKey: string
): Promise<{ added: DraftAttachment[]; error: TranslationMessage | null }> => {
  if (files.length === 0) {
    return { added: [], error: null }
  }
  const error = validateFiles(files, currentCount)
  if (error) {
    return { added: [], error }
  }
  // 纯文本类超过单份文档预算时本地截断；图片自动高清压缩（长边 ≤ 1920px），避免撞服务端 total size of image 上限
  const budget = useSettings.getState().documentBudget
  const prepared = await Promise.all(
    files.map(async (rawFile) => {
      const mime = resolveMimeType(rawFile)
      if (isImage(mime)) {
        const compressed = await compressChatImage(rawFile)
        return { file: compressed }
      }
      return truncateTextFile(rawFile, budget)
    })
  )
  const added = prepared.map(
    ({ file, truncated, tokens, originalSize, extracted, displayName }): DraftAttachment => {
      const image = isImage(resolveMimeType(file))
      return {
        id: createId(),
        file,
        isImage: image,
        previewUrl: image ? URL.createObjectURL(file) : null,
        ...(truncated ? { truncated } : {}),
        ...(typeof tokens === 'number' ? { tokens } : {}),
        ...(typeof originalSize === 'number' ? { originalSize } : {}),
        ...(extracted ? { extracted, displayName } : {}),
      }
    }
  )
  added.forEach((attachment) => upload(attachment, apiKey))
  return { added, error: null }
}

/** 供消息编辑等场景重传单个临时附件。 */
export const retryUploadDraftAttachment = (attachment: DraftAttachment, apiKey: string) => {
  upload(attachment, apiKey)
}

/** 整批校验通过后才创建预览和开始上传。 */
export const addDraftFiles = async (
  sessionId: string | null,
  files: File[],
  apiKey: string
): Promise<TranslationMessage | null> => {
  const { added, error } = await prepareAndUploadAttachments(
    files,
    getDraft(sessionId).attachments.length,
    apiKey
  )
  if (error || added.length === 0) {
    return error
  }
  updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
  return null
}

export const retryDraftAttachment = (
  sessionId: string | null,
  attachmentId: string,
  apiKey: string
) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (attachment) {
    upload(attachment, apiKey)
  }
}

/** 把一组临时附件转成可落盘/可发送的已上传附件；任一尚未上传完成则返回 null。 */
export const toUploadedAttachments = (
  attachments: DraftAttachment[],
  tasks: Record<string, UploadTask>
): (FileAttachment & { serverId: string; blob: Blob })[] | null => {
  const files: (FileAttachment & { serverId: string; blob: Blob })[] = []
  for (const attachment of attachments) {
    const task = tasks[attachment.id]
    if (task?.status !== 'done' || !task.serverId) {
      return null
    }
    files.push({
      id: attachment.id,
      serverId: task.serverId,
      name: attachment.file.name,
      size: attachment.originalSize ?? attachment.file.size,
      isImage: attachment.isImage,
      mimeType: resolveMimeType(attachment.file),
      blob: attachment.file,
      ...(attachment.truncated ? { truncated: attachment.truncated } : {}),
      ...(typeof attachment.tokens === 'number' ? { tokens: attachment.tokens } : {}),
      ...(attachment.extracted
        ? { extracted: true, displayName: attachment.displayName ?? attachment.file.name }
        : {}),
    })
  }
  return files
}

/** 发送按钮和实际提交共用规则：有内容，且全部附件已上传成功。 */
export const prepareDraftMessage = (draft: Draft, tasks: Record<string, UploadTask>) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files = toUploadedAttachments(draft.attachments, tasks)
  if (!files) {
    return null
  }
  return { text, files }
}

export const releaseDraftAttachment = (attachment: DraftAttachment, cancel: boolean) => {
  if (cancel) {
    cancelUpload(attachment.id)
  }
  if (attachment.previewUrl) {
    URL.revokeObjectURL(attachment.previewUrl)
  }
}

const releaseAttachment = releaseDraftAttachment

export const removeDraftAttachment = (sessionId: string | null, attachmentId: string) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (!attachment) {
    return
  }
  releaseAttachment(attachment, true)
  updateDraft(sessionId, (draft) => ({
    ...draft,
    attachments: draft.attachments.filter((item) => item.id !== attachmentId),
  }))
}

/** 发送成功后原件与 serverId 已交给会话，释放预览但保留上传完成态。 */
export const clearSentDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => releaseAttachment(attachment, false))
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

/** 删除会话或替换历史成功后，释放尚未发送的草稿及上传任务。 */
export const clearDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => releaseAttachment(attachment, true))
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

export const clearAllDrafts = () => {
  for (const draft of useDrafts.getState().drafts.values()) {
    draft.attachments.forEach((attachment) => releaseAttachment(attachment, true))
  }
  useDrafts.setState({ drafts: new Map() })
}
