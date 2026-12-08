/**
 * macOS Safari / Chromium 下使用中文拼音等 IME 时，按 Enter 确认候选词会先触发 compositionend
 * 再触发 keydown(Enter)，此时 nativeEvent.isComposing 已为 false，但 keyCode 仍为 229 或紧跟在
 * compositionend 之后数毫秒内。统一在此拦截，避免确认候选字母/拼音时误触发发送或提交。
 */
export const IME_POST_COMPOSITION_GUARD_MS = 80

export type KeyEventLike = {
  keyCode?: number
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
  }
}

export const isImeComposingKey = (
  event: KeyEventLike,
  lastCompositionEndAt = 0,
  now = Date.now()
): boolean => {
  if (event.nativeEvent?.isComposing) {
    return true
  }
  const code = event.nativeEvent?.keyCode ?? event.keyCode
  if (code === 229) {
    return true
  }
  return lastCompositionEndAt > 0 && now - lastCompositionEndAt < IME_POST_COMPOSITION_GUARD_MS
}
