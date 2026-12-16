/**
 * 本机存储（IndexedDB）相关的小工具。
 * 网页版的存储归浏览器管：配额不足、无痕、系统清理、或 iOS/Safari 切后台后回收 IndexedDB 进程
 * 都会导致写入失败，抛出来的是浏览器英文原文，这里统一做错误归类与断连自动重连。
 */

/** 申请持久化存储：浏览器同意后，站点数据不会被自动清理（配额本身不变，但更不容易被回收） */
export const requestPersistentStorage = async (): Promise<boolean> => {
  try {
    if (!navigator.storage?.persist) {
      return false
    }
    if (navigator.storage.persisted && (await navigator.storage.persisted())) {
      return true
    }
    return await navigator.storage.persist()
  } catch {
    return false
  }
}

export type StorageEstimate = { usage?: number; quota?: number }

/** 剩余可用空间（字节）；浏览器不给就返回 null */
export const getStorageFreeBytes = async (): Promise<number | null> => {
  try {
    const estimate = await navigator.storage?.estimate?.()
    if (!estimate || typeof estimate.quota !== 'number') {
      return null
    }
    return Math.max(0, estimate.quota - (estimate.usage ?? 0))
  } catch {
    return null
  }
}

/**
 * 判断「本机存储空间不足 / 配额写满」。
 * 覆盖三种情况：配额不足（QuotaExceededError）、Chromium 把 Blob 写进 IndexedDB 失败
 * （error preparing blob/file data to be stored in object store）、以及各浏览器自带的配额文案。
 */
export const isStorageWriteError = (error: unknown): boolean => {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (name === 'QuotaExceededError') {
    return true
  }
  return /quota|blob\/file data|object store|storage (is )?(full|exceeded)|disk full/i.test(message)
}

/**
 * 判断 IndexedDB 底层连接断开或被浏览器后台回收：
 * - Chromium/WebView 常见 InvalidStateError 或 closing / closed / terminated；
 * - Apple WebKit（iOS/iPadOS/macOS Safari 及 PWA）切后台后典型报错为
 *   `UnknownError: Connection to Indexed Database server lost. Refresh the page to try again`。
 * 这类错误必须显式 close() 并丢弃旧 dbPromise 重新 openDB，否则点「重试」永远复用死连接。
 */
export const isIdbConnectionError = (error: unknown): boolean => {
  if (isStorageWriteError(error)) {
    return false
  }
  const name = error instanceof Error ? error.name : ''
  const message = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase()
  if (name === 'InvalidStateError') {
    return true
  }
  if (
    message.includes('connection to indexed database server lost') ||
    message.includes('indexed database') ||
    message.includes('database connection') ||
    message.includes('closing') ||
    message.includes('closed') ||
    message.includes('terminated') ||
    message.includes('reopen')
  ) {
    return true
  }
  return name === 'UnknownError' && (message.includes('connection') || message.includes('server lost') || message.includes('backing store'))
}

/** 落盘失败的归类：界面按 quota / connection / other 给出对应的明确指引 */
export type StorageWriteFailure = {
  kind: 'quota' | 'connection' | 'other'
  /** 原始错误（错误名 + 文案），只用于控制台与「技术详情」 */
  message: string
}

export const classifyStorageWriteFailure = (error: unknown): StorageWriteFailure => {
  const name = error instanceof Error ? error.name : ''
  const text = error instanceof Error ? error.message : String(error ?? '')
  const kind = isStorageWriteError(error)
    ? 'quota'
    : isIdbConnectionError(error)
      ? 'connection'
      : 'other'
  return {
    kind,
    message: (name ? `${name}: ` : '') + (text || 'unknown error'),
  }
}

export type CloseableDb = {
  close: () => void
  addEventListener?: (type: string, listener: () => void) => void
}

const wait = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 带断连自动销毁重连的 IndexedDB 连接管理器（供会话库、角色库、壁纸库共用）。
 * - 正常时复用单例连接；
 * - 遇到 Safari/WebKit 后台断连或 Chromium 连接关闭时，显式 close() 旧句柄、清空缓存、短暂退避后重新 openDB 并重试；
 * - 即使重试后仍失败，也会清空死连接，确保用户下次点「重试」不会再撞同一条死句柄。
 */
export const createIdbReconnector = <DB extends CloseableDb>(
  open: (onInvalidated: () => void) => Promise<DB>,
  options: { retries?: number; retryDelaysMs?: readonly number[] } = {}
) => {
  const retries = options.retries ?? 2
  const retryDelaysMs = options.retryDelaysMs ?? [120, 300]
  let dbPromise: Promise<DB> | null = null

  const reset = () => {
    const stale = dbPromise
    dbPromise = null
    if (stale) {
      void stale
        .then((db) => {
          try {
            db.close()
          } catch {
            // 连接已关闭时忽略
          }
        })
        .catch(() => {})
    }
  }

  const get = (): Promise<DB> => {
    if (dbPromise) {
      return dbPromise
    }
    let current: Promise<DB> | null = null
    const invalidate = () => {
      if (dbPromise === current) {
        dbPromise = null
      }
    }
    current = open(invalidate)
      .then((db) => {
        if (dbPromise !== current) {
          try {
            db.close()
          } catch {
            // 已被重置的迟到连接直接关闭并重新获取新连接
          }
          return get()
        }
        db.addEventListener?.('close', invalidate)
        return db
      })
      .catch((error: unknown) => {
        invalidate()
        throw error
      })
    dbPromise = current
    return current
  }

  const run = async <T>(fn: (db: DB) => Promise<T>): Promise<T> => {
    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await fn(await get())
      } catch (error) {
        lastError = error
        if (!isIdbConnectionError(error)) {
          throw error
        }
        reset()
        if (attempt < retries) {
          const delay = retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 120
          await wait(delay)
        }
      }
    }
    throw lastError
  }

  return { get, run, reset }
}
