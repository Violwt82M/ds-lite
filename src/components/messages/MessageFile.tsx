import clsx from 'clsx'
import { useEffect, useState, type ReactNode } from 'react'
import { truncatePercent } from '../../utils/safeText.js'
import { useTranslate } from '../../i18n/index.js'
import { isTextFile, useUploads } from '../../services/attachments.js'
import { loadFile } from '../../services/chat/db.js'
import { saveFile } from '../../services/export/saveFile.js'
import type { FileAttachment } from '../../services/chat/types.js'
import { IconCloseFill14, IconPhotoErrorFill20, IconRefreshOutline16 } from '../base/icons.js'
import { Tooltip } from '../base/Tooltip.js'
import { FileCard } from '../files/FileCard.js'
import { ImageViewer } from './ImageViewer.js'
import { TextFileViewer } from './TextFileViewer.js'
import styles from './MessageFile.module.css'

/** 原件从 IndexedDB 读出并生成本地地址；undefined 表示加载中，null 表示原件缺失。 */
const useFileUrl = (id: string) => {
  const [fileUrl, setFileUrl] = useState<{ id: string; url: string | null } | null>(null)
  useEffect(() => {
    let objectUrl: string | null = null
    let cancelled = false
    loadFile(id).then((blob) => {
      if (!cancelled) {
        objectUrl = blob ? URL.createObjectURL(blob) : null
        setFileUrl({ id, url: objectUrl })
      }
    })
    return () => {
      cancelled = true
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [id])
  return fileUrl?.id === id ? fileUrl.url : undefined
}

/** 历史或失效附件的补传状态：只在还没有 serverId 时显示 */
const useUploadState = (file: FileAttachment) =>
  useUploads((state) => {
    if (file.serverId) {
      return null
    }
    const task = state.tasks[file.id]
    return task?.status === 'uploading' || task?.status === 'error' ? task : null
  })

/**
 * 消息里的附件：
 * - 图片：纯图片显示 120×120 缩略图，与文件混排时为 64×64；上传中显示 loading 蒙层，
 *   上传失败显示品牌色描边 + 中心重试图标（可重试）或 photo-error 图标（不可重试）。
 * - 文件：显示文件卡片。
 */
export const MessageFile = ({
  file,
  onRetry,
  onRemove,
}: {
  file: FileAttachment
  /** 本条消息补传失败且可重试时提供 */
  onRetry: (() => void) | null
  /** 编辑消息时提供：点击移除该附件（仅从新版本移除，不删旧分支原件） */
  onRemove?: () => void
}) => {
  const t = useTranslate()
  const url = useFileUrl(file.id)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [viewerOpen, setViewerOpen] = useState(false)
  const [textViewerOpen, setTextViewerOpen] = useState(false)
  const canPreviewText = !file.isImage && (isTextFile(file.name) || file.extracted === true)
  const upload = useUploadState(file)
  const uploading = upload?.status === 'uploading'
  const failed = upload?.status === 'error'
  const retryable = failed && upload.retryable
  const errorText = failed ? t(upload.error.key, upload.error.params) : undefined

  const retry = retryable ? onRetry : null

  const wrapRemovable = (node: ReactNode) =>
    onRemove ? (
      <div className={styles.removableWrap}>
        {node}
        <button
          type="button"
          className={styles.removeBtn}
          aria-label={t('delete')}
          onClick={onRemove}
        >
          <IconCloseFill14 />
        </button>
      </div>
    ) : (
      node
    )

  if (file.isImage && url !== null) {
    const preview = url ? (
      failedUrl === url ? (
        <span className={styles.failedIcon} role="img" aria-label={file.name}>
          <IconPhotoErrorFill20 />
        </span>
      ) : (
        <img src={url} alt={file.name} onError={() => setFailedUrl(url)} />
      )
    ) : null

    // 上传中：本地原件已在 IndexedDB，先垫在蒙层下显示，避免只有一块灰色占位
    if (uploading) {
      return wrapRemovable(
        <div className={clsx(styles.image, styles.imageThumb)} title={file.name}>
          {preview}
          <div className={styles.overlay}>
            <span className={styles.spinner} />
          </div>
        </div>
      )
    }

    // 「上传失败」只显示状态，其余原因写在图片底部的渐变上
    const reason =
      errorText && errorText !== t('uploadFileStatusFailed') ? (
        <span className={styles.reason}>{errorText}</span>
      ) : null

    // 上传失败不可重试：保留缩略图，底部渐变显示原因
    if (failed && !retry) {
      return wrapRemovable(
        <div
          className={clsx(styles.image, styles.imageThumb)}
          title={errorText}
          aria-label={errorText}
        >
          {preview ?? (
            <span className={styles.failedIcon}>
              <IconPhotoErrorFill20 />
            </span>
          )}
          {reason}
        </div>
      )
    }

    // 上传失败可重试：缩略图 + 红色描边 + 蒙层重试图标，原因在底部
    if (failed && retry) {
      const retryLabel = t('uploadRetry', { message: errorText ?? t('uploadFileStatusFailed') })
      return wrapRemovable(
        <Tooltip content={retryLabel}>
          <button
            type="button"
            className={clsx(styles.image, styles.imageThumb, styles.retryImage)}
            aria-label={retryLabel}
            onClick={retry}
          >
            {preview}
            <div className={clsx(styles.overlay, styles.retryOverlay)}>
              <IconRefreshOutline16 />
            </div>
            {reason}
          </button>
        </Tooltip>
      )
    }

    // 正常态：点开应用内预览（等比缩放铺满屏幕），不再跳系统看图
    return url ? (
      <>
        {wrapRemovable(
          <button
            type="button"
            className={clsx(styles.image, styles.imageThumb)}
            title={file.name}
            aria-label={file.name}
            onClick={() => setViewerOpen(true)}
          >
            {preview}
          </button>
        )}
        {viewerOpen ? (
          <ImageViewer url={url} name={file.name} onClose={() => setViewerOpen(false)} />
        ) : null}
      </>
    ) : (
      // 原件还没加载出来（极短暂）
      wrapRemovable(<div className={styles.image} />)
    )
  }

  const openNonImageFile = () => {
    if (canPreviewText) {
      setTextViewerOpen(true)
      return
    }
    if (!url) {
      return
    }
    // 不传 noreferrer：避免 WebKit 隔离上下文拒绝加载 blob: 链接；被拦截时兜底走下载
    const opened = window.open(url, '_blank')
    if (!opened) {
      void loadFile(file.id).then((blob) => {
        if (blob) {
          void saveFile(blob, file.displayName ?? file.name)
        }
      })
    }
  }

  return (
    <>
      <FileCard
        name={file.displayName ?? file.name}
        size={file.size}
        note={
          file.truncated
            ? t('attachmentTruncated', {
                percent: truncatePercent(file.truncated.kept, file.truncated.total),
              })
            : file.extracted
              ? t('attachmentExtracted')
              : undefined
        }
        status={uploading ? 'uploading' : failed ? 'error' : 'done'}
        error={errorText}
        onRetry={retry ?? undefined}
        onRemove={onRemove}
        onOpen={(canPreviewText || url) && !upload ? openNonImageFile : undefined}
      />
      {textViewerOpen ? (
        <TextFileViewer
          fileId={file.id}
          name={file.displayName ?? file.name}
          onClose={() => setTextViewerOpen(false)}
        />
      ) : null}
    </>
  )
}
