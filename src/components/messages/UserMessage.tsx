import { useTranslate } from '../../i18n/index.js'
import { HIDDEN_FILE_INPUT_STYLE } from '../../utils/hiddenFileInput.js'
import { isImeComposingKey } from '../../utils/ime.js'
import clsx from 'clsx'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { startMessageEditing, stopMessageEditing } from './editingState.js'
import { useIsMobile } from '../../app/viewport.js'
import {
  IconEditOutline16,
  IconPaperclipOutline16,
  IconPhotoOutline16,
} from '../base/icons.js'
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { usesOpenAiProtocol } from '../../services/api/protocol.js'
import {
  prepareAndUploadAttachments,
  releaseDraftAttachment,
  retryUploadDraftAttachment,
  toUploadedAttachments,
  type DraftAttachment,
} from '../../services/chat/drafts.js'
import { editMessage, retryUpload, useChatStore } from '../../services/chat/store.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { useAppearance } from '../../services/appearance.js'
import { useSettings } from '../../services/settings.js'
import type { FileAttachment, UserMessage as UserMessageType } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { ImageLightbox } from '../base/ImageLightbox.js'
import { showToast } from '../base/toastState.js'
import { DraftAttachments } from '../chatInput/DraftAttachments.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import { MessageFile } from './MessageFile.js'
import { CopyButton } from './CopyButton.js'
import { syncTextareaHeight } from './textareaAutoHeight.js'
import styles from './UserMessage.module.css'

export const UserMessage = memo(function UserMessage({
  sessionId,
  message,
  retryUploadId,
  isFirst,
  isLast,
  busy,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: UserMessageType
  /** 回答因补传附件失败可重试时为该回答 id */
  retryUploadId: string | null
  isFirst: boolean
  isLast: boolean
  busy: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const [keptFiles, setKeptFiles] = useState<FileAttachment[]>(message.files)
  const [addedFiles, setAddedFiles] = useState<DraftAttachment[]>([])
  const [preview, setPreview] = useState<{ src: string; name: string } | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const isLongMessage = message.content.length > 300 || message.content.split('\n').length > 8
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const lastDraftLengthRef = useRef<number | undefined>(undefined)
  const photoInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const compositionEndAtRef = useRef(0)
  const editSessionRef = useRef(0)
  const addedFilesRef = useRef<DraftAttachment[]>([])
  addedFilesRef.current = addedFiles
  const isMobile = useIsMobile()
  const importingHistory = useChatStore((state) => state.importingHistory)
  // 自定义头像属于外观设置，直接订阅 store，不用从 MessageList 一层层传
  const userAvatar = useAppearance((state) => state.userAvatar)
  // 气泡皮肤：消息由客户端画气泡，模型只输出纯文本
  const bubbleSkin = useSettings((state) => state.bubbleSkin)
  const showReadMark = useSettings((state) => state.showReadMark)
  const addedReady = useUploads(
    (state) => addedFiles.length === 0 || toUploadedAttachments(addedFiles, state.tasks) !== null
  )
  const hasAnyContent = draft.trim() !== '' || keptFiles.length > 0 || addedFiles.length > 0
  const canSend = !busy && !importingHistory && hasAnyContent && addedReady
  const attachmentsDisabled = busy || importingHistory || usesOpenAiProtocol()

  useEffect(() => {
    if (editing) {
      startMessageEditing(message.id)
      return () => stopMessageEditing(message.id)
    }
    stopMessageEditing(message.id)
    return undefined
  }, [editing, message.id])

  // 组件卸载时释放未提交的新增附件预览与上传任务
  useEffect(
    () => () => {
      editSessionRef.current += 1
      for (const item of addedFilesRef.current) {
        releaseDraftAttachment(item, true)
      }
    },
    []
  )

  useEffect(() => {
    if (preview && !addedFiles.some((item) => item.previewUrl === preview.src)) {
      setPreview(null)
    }
  }, [addedFiles, preview])

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (editing && textarea) {
      syncTextareaHeight(textarea, 320, lastDraftLengthRef.current)
      lastDraftLengthRef.current = draft.length
    } else {
      lastDraftLengthRef.current = undefined
    }
  }, [editing, draft])

  const startEditing = () => {
    editSessionRef.current += 1
    setDraft(message.content)
    setKeptFiles(message.files)
    setAddedFiles([])
    setPreview(null)
    setEditing(true)
  }

  const cancelEditing = () => {
    editSessionRef.current += 1
    for (const item of addedFilesRef.current) {
      releaseDraftAttachment(item, true)
    }
    setAddedFiles([])
    setKeptFiles(message.files)
    setPreview(null)
    setEditing(false)
  }

  const acceptEditFiles = (picked: File[]) => {
    if (picked.length === 0 || useChatStore.getState().importingHistory || !ensureApiKey()) {
      return
    }
    let files = picked
    if (useSettings.getState().model === 'deepseek-v4-pro') {
      const images = picked.filter((file) => file.type.startsWith('image/'))
      if (images.length > 0) {
        showToast({ key: 'modelProNoImage' })
        files = picked.filter((file) => !file.type.startsWith('image/'))
        if (files.length === 0) {
          return
        }
      }
    }
    const token = editSessionRef.current
    const currentCount = keptFiles.length + addedFilesRef.current.length
    void prepareAndUploadAttachments(files, currentCount, useSettings.getState().apiKey ?? '').then(
      ({ added, error }) => {
        if (editSessionRef.current !== token) {
          added.forEach((item) => releaseDraftAttachment(item, true))
          return
        }
        if (error) {
          showToast(error)
          return
        }
        if (added.length > 0) {
          setAddedFiles((prev) => [...prev, ...added])
        }
      }
    )
  }

  const removeKeptFile = (id: string) => {
    setKeptFiles((prev) => prev.filter((item) => item.id !== id))
  }

  const removeAddedFile = (id: string) => {
    const target = addedFilesRef.current.find((item) => item.id === id)
    if (target) {
      releaseDraftAttachment(target, true)
    }
    setAddedFiles((prev) => prev.filter((item) => item.id !== id))
  }

  const retryAddedFile = (id: string) => {
    if (useChatStore.getState().importingHistory || !ensureApiKey()) {
      return
    }
    const target = addedFilesRef.current.find((item) => item.id === id)
    if (target) {
      retryUploadDraftAttachment(target, useSettings.getState().apiKey ?? '')
    }
  }

  const sendEdit = () => {
    if (!canSend || !ensureApiKey()) {
      return
    }
    const uploaded = toUploadedAttachments(addedFilesRef.current, useUploads.getState().tasks)
    if (!uploaded) {
      return
    }
    const nextAttachments = [...keptFiles, ...uploaded]
    if (editMessage(sessionId, message.id, draft.trim(), nextAttachments)) {
      editSessionRef.current += 1
      for (const item of addedFilesRef.current) {
        releaseDraftAttachment(item, false)
      }
      setAddedFiles([])
      setPreview(null)
      stopReadAloud()
      setEditing(false)
    }
  }

  return (
    <div
      className={clsx(
        styles.container,
        isFirst && styles.isFirst,
        userAvatar !== null && styles.withAvatar
      )}
      data-message-id={message.id}
    >
      {userAvatar !== null ? (
        <img className={styles.avatar} src={userAvatar} alt="" aria-hidden />
      ) : null}
      {!editing && message.files.length > 0 ? (
        <div
          className={clsx(
            styles.files,
            message.files.some((file) => !file.isImage) && styles.filesWithDocuments
          )}
        >
          {message.files.map((file) => (
            <MessageFile
              key={file.id}
              file={file}
              onRetry={retryUploadId ? () => retryUpload(sessionId, retryUploadId) : null}
            />
          ))}
        </div>
      ) : null}
      {editing ? (
        <div className={styles.editor}>
          {keptFiles.length > 0 || addedFiles.length > 0 ? (
            <div className={styles.editorAttachments}>
              {keptFiles.length > 0 ? (
                <div className={styles.editorKeptFiles}>
                  {keptFiles.map((file) => (
                    <MessageFile
                      key={file.id}
                      file={file}
                      onRetry={null}
                      onRemove={() => removeKeptFile(file.id)}
                    />
                  ))}
                </div>
              ) : null}
              <DraftAttachments
                items={addedFiles}
                onRetry={retryAddedFile}
                onRemove={removeAddedFile}
                onPreview={(item) => {
                  if (item.previewUrl) {
                    setPreview({ src: item.previewUrl, name: item.file.name })
                  }
                }}
              />
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            className={styles.textarea}
            aria-label={t('editMessage')}
            autoFocus
            rows={1}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onCompositionEnd={() => {
              compositionEndAtRef.current = Date.now()
            }}
            onKeyDown={(event) => {
              if (isImeComposingKey(event, compositionEndAtRef.current)) {
                return
              }
              if (event.key === 'Escape') {
                cancelEditing()
              } else if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !isMobile) {
                event.preventDefault()
                sendEdit()
              }
            }}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files)
              if (files.length > 0) {
                event.preventDefault()
                acceptEditFiles(files)
              }
            }}
          />
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            multiple
            style={HIDDEN_FILE_INPUT_STYLE}
            onChange={(event) => {
              const picked = Array.from(event.target.files ?? [])
              event.target.value = ''
              acceptEditFiles(picked)
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPT}
            multiple
            style={HIDDEN_FILE_INPUT_STYLE}
            onChange={(event) => {
              const picked = Array.from(event.target.files ?? [])
              event.target.value = ''
              acceptEditFiles(picked)
            }}
          />
          <div className={styles.editorActions}>
            <div className={styles.editorAttachBtns}>
              <IconButton
                size="xs"
                icon={<IconPhotoOutline16 />}
                tooltip={t('morePhoto')}
                aria-label={t('morePhoto')}
                disabled={attachmentsDisabled}
                onClick={() => photoInputRef.current?.click()}
              />
              <IconButton
                size="xs"
                icon={<IconPaperclipOutline16 />}
                tooltip={t('moreFile')}
                aria-label={t('moreFile')}
                disabled={attachmentsDisabled}
                onClick={() => fileInputRef.current?.click()}
              />
            </div>
            <div className={styles.editorSubmitBtns}>
              <Button size="s" variant="outlined" onClick={cancelEditing}>
                {t('cancel')}
              </Button>
              <Button size="s" disabled={!canSend} onClick={sendEdit}>
                {t('send')}
              </Button>
            </div>
          </div>
          {preview ? (
            <ImageLightbox src={preview.src} alt={preview.name} onClose={() => setPreview(null)} />
          ) : null}
        </div>
      ) : (
        <>
          {message.content ? (
            <>
              <div className={styles.bubbleRow}>
                <div className={`${styles.bubble} ds-user-bubble`}>
                  <span className={collapsed ? styles.bubbleCollapsed : undefined}>
                    {message.content}
                  </span>
                </div>
                {bubbleSkin && showReadMark ? <span className={styles.readMark}>{t('readMark')}</span> : null}
              </div>
              {isLongMessage ? (
                <button
                  type="button"
                  className={styles.collapseBtn}
                  onClick={() => setCollapsed((prev) => !prev)}
                >
                  {collapsed ? '展开全文' : '收起'}
                </button>
              ) : null}
            </>
          ) : null}
          <div className={styles.bottom}>
            <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
              {message.content ? <CopyButton text={message.content} /> : null}
              <IconButton
                icon={<IconEditOutline16 />}
                tooltip={t('editMessage')}
                tooltipPlacement="bottom"
                disabled={busy}
                onClick={startEditing}
              />
            </div>
            <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          </div>
        </>
      )}
    </div>
  )
})
