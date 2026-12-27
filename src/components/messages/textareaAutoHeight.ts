/**
 * 编辑框自适应高度（防跳动版本）。
 *
 * 旧写法在每次按键时都先 `style.height = 'auto'` 再读取 `scrollHeight`：
 * 文本一旦超出 maxHeight，浏览器会在设成 auto 的瞬间塌陷并重置 scrollTop，
 * 用户每打一个字光标就会飞走、当前编辑行被滚出视野。
 *
 * 策略：
 * - 若已经到达 maxHeight、scrollHeight >= maxHeight 且本次是继续输入变长（非删除），
 *   绝不把 height 重置为 'auto'，直接保持 maxHeight；
 * - 否则先记录 prevScrollTop / prevHeight，测量后立刻回写并恢复 scrollTop；
 * - 仅在高度确实变化时才写 style.height，减少多余重排。
 */
export const syncTextareaHeight = (
  textarea: {
    style: { height: string }
    scrollTop: number
    scrollHeight: number
    clientHeight: number
    value: string
  },
  maxHeight: number,
  lastValueLength?: number
): number => {
  const prevScrollTop = textarea.scrollTop
  const parsed = Number.parseFloat(textarea.style.height)
  const prevHeight = Number.isFinite(parsed) ? parsed : textarea.clientHeight
  const isGrowing = lastValueLength !== undefined && textarea.value.length >= lastValueLength

  // 已达上限且继续输入：保持上限高度，严禁置 auto 触发塌陷与 scrollTop 重置
  if (prevHeight >= maxHeight && textarea.scrollHeight >= maxHeight && isGrowing) {
    if (prevHeight !== maxHeight) {
      textarea.style.height = `${maxHeight}px`
    }
    return maxHeight
  }

  textarea.style.height = 'auto'
  const next = Math.min(textarea.scrollHeight, maxHeight)
  if (next !== prevHeight || textarea.style.height !== `${next}px`) {
    textarea.style.height = `${next}px`
  }
  textarea.scrollTop = prevScrollTop
  return next
}
