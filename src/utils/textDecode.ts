/**
 * 文本解码：下载来的中文 TXT 多为 GBK/GB18030 或 Windows 导出的 UTF-16 LE/BE，
 * 硬按 UTF-8 解会有大量 U+FFFD 乱码。所以先识别 BOM（字节顺序标记：UTF-16 LE/BE 与 UTF-8 BOM），
 * 再做二进制判定，最后依次尝试严格 UTF-8 → GB18030 → 宽松 UTF-8 兜底。
 */
export type DecodedText = {
  text: string
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'fallback'
}

/** 前 8KB 里出现 NUL 基本可判定为二进制，不要当文本处理 */
const looksBinary = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.length, 8192)
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) {
      return true
    }
  }
  return false
}

export const decodeTextBytes = (bytes: Uint8Array): DecodedText => {
  // 先认 BOM：UTF-16 天然含大量 0x00 字节，必须放在 looksBinary 之前判定
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return { text: new TextDecoder('utf-16le').decode(bytes), encoding: 'utf-16le' }
    } catch {
      // 解码器异常时继续走后续分支
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return { text: new TextDecoder('utf-16be').decode(bytes), encoding: 'utf-16be' }
    } catch {
      // 解码器异常时继续走后续分支
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    try {
      // TextDecoder 默认会剥离 UTF-8 BOM
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' }
    } catch {
      // 带假 BOM 或损坏字节时继续走后续分支
    }
  }
  if (looksBinary(bytes)) {
    return { text: '', encoding: 'fallback' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' }
  } catch {
    // 不是合法 UTF-8，继续试 GB18030
  }
  try {
    return { text: new TextDecoder('gb18030').decode(bytes), encoding: 'gb18030' }
  } catch {
    return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'fallback' }
  }
}
