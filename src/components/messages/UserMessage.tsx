import { useTranslate } from '../../i18n/index.js'
import { isImeComposingKey } from '../../utils/ime.js'
import clsx from 'clsx'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { startMessageEditing, stopMessageEditing } from './editingState.js'
import { useIsMobile } from '../../app/viewport.js'
import { IconEditOutline16 } from '../base/icons.js'
import { editMessage, retryUpload } from '../../services/chat/store.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { useAppearance } from '../../services/appearance.js'
import { useSettings } from '../../services/settings.js'
import type { UserMessage as UserMessageType } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import { MessageFile } from './MessageFile.js'
import { CopyButton } from './CopyButton.js'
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
  const [collapsed, setCollapsed] = useState(false)
  const isLongMessage = message.content.length > 300 || message.content.split('\n').length > 8
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const compositionEndAtRef = useRef(0)
  const isMobile = useIsMobile()
  // 自定义头像属于外观设置，直接订阅 store，不用从 MessageList 一层层传
  const userAvatar = useAppearance((state) => state.userAvatar)
  // 气泡皮肤：消息由客户端画气泡，模型只输出纯文本
  const bubbleSkin = useSettings((state) => state.bubbleSkin)
  const showReadMark = useSettings((state) => state.showReadMark)
  const canSend = !busy && (draft.trim() !== '' || message.files.length > 0)

  useEffect(() => {
    if (editing) {
      startMessageEditing(message.id)
      return () => stopMessageEditing(message.id)
    }
    stopMessageEditing(message.id)
    return undefined
  }, [editing, message.id])

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (editing && textarea) {
      textarea.style.height = 'auto'
      textarea.style.height = `${Math.min(textarea.scrollHeight, 320)}px`
    }
  }, [editing, draft])

  const sendEdit = () => {
    if (canSend && ensureApiKey() && editMessage(sessionId, message.id, draft.trim())) {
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
      {message.files.length > 0 ? (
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
                setEditing(false)
              } else if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !isMobile) {
                event.preventDefault()
                sendEdit()
              }
            }}
          />
          <div className={styles.editorActions}>
            <Button size="s" variant="outlined" onClick={() => setEditing(false)}>
              {t('cancel')}
            </Button>
            <Button size="s" disabled={!canSend} onClick={sendEdit}>
              {t('send')}
            </Button>
          </div>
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
                onClick={() => {
                  setDraft(message.content)
                  setEditing(true)
                }}
              />
            </div>
            <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          </div>
        </>
      )}
    </div>
  )
})
