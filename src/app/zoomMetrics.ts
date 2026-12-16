/**
 * 字号缩放（body.style.zoom）跨内核校准工具。
 *
 * 不同浏览器内核对 CSS `zoom` 的处理并不一致：
 * 1. Chromium 128+（Standardized CSS Zoom）：100vh 会随 body zoom 缩放，且 getBoundingClientRect() 返回缩放后的视觉像素；
 * 2. 旧版 Chromium < 128（Legacy Blink）：100vh 随 body zoom 缩放，但 getBoundingClientRect() 返回缩放前的元素本地像素；
 * 3. 部分 WebKit / Safari 或不支持 zoom 的旧内核：100vh 不随 body zoom 缩放（或 zoom 根本不生效）。
 *
 * 如果不做探测一律写 `calc(100dvh / 0.9)`，在情况 3 下整页高度会撑成 111.1% 屏高，
 * 把侧边栏底部的「设置」按钮和底部输入框顶出屏幕底边。
 */

export type ZoomMetrics = {
  /** 用户设定的缩放倍率（如 0.9 / 1 / 1.2） */
  zoom: number
  /** body 内 CSS px 相对真实视口视觉像素的缩放系数（0.9 表示 100px 渲染成 90 视觉 px；不支持 zoom 时为 1） */
  bodyPxScale: number
  /** 100vh / 100dvh 在 body 内是否会被 zoom 缩放（true 时才需要用 calc(100vh / zoom) 补偿） */
  vhScaledByZoom: boolean
  /**
   * 浮层（挂在 body 下、position: fixed）的定位换算系数：
   * - rectScale：把 getBoundingClientRect() 转成 body 本地 CSS px 时要除以的值（Chrome 128+ 为 0.9，旧 Blink 为 1）；
   * - viewportScale：把 window.innerWidth/innerHeight 转成 body 本地 CSS px 时要除以的值（等于 bodyPxScale）。
   */
  rectScale: number
  viewportScale: number
}

export const IDENTITY_ZOOM_METRICS: ZoomMetrics = {
  zoom: 1,
  bodyPxScale: 1,
  vhScaledByZoom: false,
  rectScale: 1,
  viewportScale: 1,
}

export type ZoomProbeInput = {
  zoom: number
  innerHeight: number
  /** position: fixed; top: 0; bottom: 0; width: 100px 探针的 getBoundingClientRect() */
  insetRectWidth: number
  insetRectHeight: number
  /** 同探针 getComputedStyle().height 数值（px） */
  insetComputedHeight: number
  /** position: fixed; top: 0; height: 100vh 探针的 getBoundingClientRect().height */
  vhRectHeight: number
}

const clampPositive = (value: number, fallback: number): number =>
  Number.isFinite(value) && value > 0.2 && value < 5 ? value : fallback

/**
 * 纯函数：根据两个探针的实测尺寸推算当前内核的实际缩放行为（方便单测覆盖各类内核）。
 */
export const resolveZoomMetrics = (input: ZoomProbeInput): ZoomMetrics => {
  const { zoom, innerHeight, insetRectWidth, insetRectHeight, insetComputedHeight, vhRectHeight } = input
  if (zoom === 1 || !Number.isFinite(zoom) || zoom <= 0) {
    return IDENTITY_ZOOM_METRICS
  }
  // 1) body 内 CSS px 是否真的被 zoom 缩放：用 视口真实高度 / inset:0 元素的计算 CSS 高度
  const rawBodyPxScale =
    innerHeight > 0 && insetComputedHeight > 0 ? innerHeight / insetComputedHeight : 1
  // 若实测接近 1（说明内核忽略了 body.style.zoom），直接退回 1；接近目标 zoom 时取干净的 zoom 值
  const bodyPxScale =
    Math.abs(rawBodyPxScale - 1) < 0.03
      ? 1
      : Math.abs(rawBodyPxScale - zoom) < 0.03
        ? zoom
        : clampPositive(rawBodyPxScale, zoom)

  // 2) 100dvh / 100vh 在 body 内是否被 zoom 缩放：比较探针与 inset:0（必然占满 100% 视口）的 rect 高度比
  //    在 Chrome 128+ 与旧 Blink 中，该比值都等于 zoom；在视口单位不受 zoom 影响的内核中该比值接近 1。
  const rawVhRatio = insetRectHeight > 0 && vhRectHeight > 0 ? vhRectHeight / insetRectHeight : 1
  const vhScaledByZoom =
    bodyPxScale !== 1 && Math.abs(rawVhRatio - zoom) < Math.abs(rawVhRatio - 1) && Math.abs(rawVhRatio - 1) >= 0.03

  // 3) getBoundingClientRect() 是否已包含 zoom 缩放（width: 100px 探针的 rect.width / 100）
  //    Chrome 128+ 返回 90（需除 0.9）；旧 Blink 返回 100（无需再除，否则双重缩放）。
  const rawRectScale = insetRectWidth > 0 ? insetRectWidth / 100 : 1
  const rectScale =
    Math.abs(rawRectScale - 1) < 0.03
      ? 1
      : Math.abs(rawRectScale - bodyPxScale) < 0.03
        ? bodyPxScale
        : clampPositive(rawRectScale, bodyPxScale)

  return {
    zoom,
    bodyPxScale,
    vhScaledByZoom,
    rectScale,
    viewportScale: bodyPxScale,
  }
}

export type ViewportVarValues = {
  vh: string | null
  vw: string | null
  dvh: string | null
}

/** 只有确认内核会把 vh/dvh/vw 随 body zoom 缩放时才做除法补偿，否则恢复默认 100vh/100dvh/100vw。 */
export const computeViewportVars = (metrics: ZoomMetrics): ViewportVarValues => {
  if (!metrics.vhScaledByZoom || metrics.zoom === 1) {
    return { vh: null, vw: null, dvh: null }
  }
  const factor = metrics.bodyPxScale
  return {
    vh: `calc(100vh / ${factor})`,
    vw: `calc(100vw / ${factor})`,
    dvh: `calc(100dvh / ${factor})`,
  }
}

let currentMetrics: ZoomMetrics = IDENTITY_ZOOM_METRICS

export const getZoomMetrics = (): ZoomMetrics => currentMetrics

export const setZoomMetrics = (metrics: ZoomMetrics): void => {
  currentMetrics = metrics
}

/** 在 document.body 内挂载一次性隐形探针，实测当前内核的 zoom 行为。 */
export const measureBodyZoomMetrics = (zoom: number): ZoomMetrics => {
  if (zoom === 1 || typeof document === 'undefined' || !document.body) {
    return IDENTITY_ZOOM_METRICS
  }
  const innerHeight = window.innerHeight
  if (!innerHeight) {
    return {
      zoom,
      bodyPxScale: zoom,
      vhScaledByZoom: true,
      rectScale: zoom,
      viewportScale: zoom,
    }
  }
  const insetProbe = document.createElement('div')
  insetProbe.style.cssText =
    'position:fixed;top:0;bottom:0;left:0;width:100px;visibility:hidden;pointer-events:none;margin:0;padding:0;border:0;'
  const vhProbe = document.createElement('div')
  vhProbe.style.cssText =
    'position:fixed;top:0;left:0;width:1px;height:100vh;height:100dvh;visibility:hidden;pointer-events:none;margin:0;padding:0;border:0;'
  document.body.append(insetProbe, vhProbe)
  try {
    const insetRect = insetProbe.getBoundingClientRect()
    const insetComputedHeight = Number.parseFloat(getComputedStyle(insetProbe).height) || 0
    const vhRect = vhProbe.getBoundingClientRect()
    return resolveZoomMetrics({
      zoom,
      innerHeight,
      insetRectWidth: insetRect.width,
      insetRectHeight: insetRect.height,
      insetComputedHeight,
      vhRectHeight: vhRect.height,
    })
  } finally {
    insetProbe.remove()
    vhProbe.remove()
  }
}

export type ScaledRect = {
  top: number
  bottom: number
  left: number
  right: number
  width: number
  height: number
}

/** 把 getBoundingClientRect() 转换成挂在 body 下的 fixed 浮层所用的 CSS 像素坐标。 */
export const rectToBodyCssCoords = (rect: ScaledRect, metrics: ZoomMetrics = currentMetrics): ScaledRect => {
  const s = metrics.rectScale || 1
  if (s === 1) {
    return rect
  }
  return {
    top: rect.top / s,
    bottom: rect.bottom / s,
    left: rect.left / s,
    right: rect.right / s,
    width: rect.width / s,
    height: rect.height / s,
  }
}

/** 把 window.innerWidth / innerHeight 转换成挂在 body 下的 fixed 浮层所用的视口 CSS 尺寸。 */
export const viewportToBodyCssSize = (
  innerWidth: number,
  innerHeight: number,
  metrics: ZoomMetrics = currentMetrics
): { width: number; height: number } => {
  const s = metrics.viewportScale || 1
  return s === 1 ? { width: innerWidth, height: innerHeight } : { width: innerWidth / s, height: innerHeight / s }
}
