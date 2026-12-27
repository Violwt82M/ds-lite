import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { loadFile } from '../../services/chat/db.js'
import { saveFile } from '../../services/export/saveFile.js'
import { copyText } from '../../utils/clipboard.js'
import { decodeTextBytes } from '../../utils/textDecode.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import styles from './TextFileViewer.module.css'

/** 预览上限（字符数），超大 txt 只展示前段避免移动端弹窗卡死 */
const MAX_PREVIEW_CHARS = 200_000

/** 应用内纯文本附件预览弹窗：自动兼容 UTF-8 / UTF-16 / GB18030，规避 Safari / 微信打开 blob 报错 */
export const TextFileViewer = ({
  fileId,
  name,
  onClose,
}: {
  fileId: string
  name: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error' }
    | { status: 'ready'; text: string; truncated: boolean; blob: Blob }
  >({ status: 'loading' })

  useEffect(() => {
    let alive = true
    setState({ status: 'loading' })
    void loadFile(fileId)
      .then(async (blob) => {
        if (!alive) {
          return
        }
        if (!blob) {
          setState({ status: 'error' })
          return
        }
        const bytes = new Uint8Array(await blob.arrayBuffer())
        if (!alive) {
          return
        }
        const decoded = decodeTextBytes(bytes)
        if (decoded.text === '' && bytes.length > 0 && decoded.encoding === 'fallback') {
          setState({ status: 'error' })
          return
        }
        setState({
          status: 'ready',
          text: decoded.text,
          truncated: decoded.text.length > MAX_PREVIEW_CHARS,
          blob,
        })
      })
      .catch(() => {
        if (alive) {
          setState({ status: 'error' })
        }
      })
    return () => {
      alive = false
    }
  }, [fileId])

  const onCopy = async () => {
    if (state.status !== 'ready') {
      return
    }
    const ok = await copyText(state.text)
    showToast(ok ? { key: 'copied' } : { key: 'copyFailed', type: 'error' })
  }

  const onDownload = async () => {
    if (state.status !== 'ready') {
      return
    }
    try {
      await saveFile(state.blob, name)
    } catch (error) {
      showToast({
        key: 'historyExportFailed',
        params: { message: error instanceof Error ? error.message : String(error) },
        type: 'error',
      })
    }
  }

  return (
    <Modal
      title={name}
      closable
      scrollable
      className={styles.dialog}
      mainClassName={styles.body}
      onClose={onClose}
      footer={
        <div className={styles.footer}>
          <Button
            size="m"
            variant="outlined"
            disabled={state.status !== 'ready'}
            onClick={() => void onCopy()}
          >
            {t('textViewerCopyAll')}
          </Button>
          <Button
            size="m"
            variant="primary"
            disabled={state.status !== 'ready'}
            onClick={() => void onDownload()}
          >
            {t('textViewerDownload')}
          </Button>
        </div>
      }
    >
      {state.status === 'loading' ? (
        <div className={styles.status}>{t('textViewerLoading')}</div>
      ) : state.status === 'error' ? (
        <div className={styles.status}>{t('textViewerDecodeFailed')}</div>
      ) : (
        <>
          {state.truncated ? (
            <div className={styles.notice}>
              {t('textViewerTruncated', { limit: MAX_PREVIEW_CHARS.toLocaleString() })}
            </div>
          ) : null}
          <pre className={styles.content}>
            {state.truncated ? state.text.slice(0, MAX_PREVIEW_CHARS) : state.text}
          </pre>
        </>
      )}
    </Modal>
  )
}
