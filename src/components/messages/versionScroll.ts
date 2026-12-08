/** 切换版本回拉时，新消息顶部最多贴近滚动视口顶部的留白（px） */
export const VERSION_TOP_PADDING = 24

/**
 * 方案 B：切换消息版本时的滚动补偿计算。
 *
 * 目标：优先把用户手指刚点过的 `< 1/2 >` 版本切换器留在原位（方便连点翻版本），
 * 但当新版本比旧版本更短、需要往回拉 `scrollTop`（delta < 0）时设置「顶部刹车」：
 * - 若旧版本开头原本在屏幕上方：最多只回拉到新版本顶部停在视口顶部 + 24px 处，绝不把上方用户消息拽到屏幕正中；
 * - 若旧版本开头原本就在屏幕内：最多保持原顶部位置不变，上方用户消息纹丝不动。
 */
export const computeVersionRestoreScrollTop = ({
  currentScrollTop,
  maxScrollTop,
  scrollViewportTop,
  anchorTop,
  switcherTop,
  messageTop,
  prevMessageTop,
}: {
  currentScrollTop: number
  maxScrollTop: number
  scrollViewportTop: number
  anchorTop: number
  switcherTop: number
  messageTop: number
  prevMessageTop: number | null
}): number => {
  const rawDelta = switcherTop - anchorTop
  let delta = rawDelta
  if (rawDelta < 0) {
    const safeTop = scrollViewportTop + VERSION_TOP_PADDING
    const limitTop =
      prevMessageTop !== null && prevMessageTop > safeTop ? prevMessageTop : safeTop
    // delta < 0 时 scrollTop 减小，新消息在视口内向下移动 -delta；确保 messageTop - delta <= limitTop
    const minAllowedDelta = Math.min(0, messageTop - limitTop)
    delta = Math.max(rawDelta, minAllowedDelta)
  }
  const next = currentScrollTop + delta
  return Math.min(Math.max(0, next), Math.max(0, maxScrollTop))
}
