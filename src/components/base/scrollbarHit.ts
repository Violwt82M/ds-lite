/** 触摸端滑块上下额外命中容差（px）：仅按在滑块附近才接管拖动，误碰右侧空白轨道不再跳走 */
export const TOUCH_THUMB_TOLERANCE = 18

export const shouldCaptureScrollbarPointer = ({
  pointerType,
  y,
  thumbTop,
  thumbHeight,
}: {
  pointerType: string
  y: number
  thumbTop: number
  thumbHeight: number
}): { capture: boolean; onThumb: boolean } => {
  const onThumb = y >= thumbTop && y <= thumbTop + thumbHeight
  if (pointerType === 'touch') {
    const nearThumb =
      y >= thumbTop - TOUCH_THUMB_TOLERANCE && y <= thumbTop + thumbHeight + TOUCH_THUMB_TOLERANCE
    return { capture: nearThumb, onThumb: nearThumb }
  }
  return { capture: true, onThumb }
}
