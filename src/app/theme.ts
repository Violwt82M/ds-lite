import { useSyncExternalStore } from 'react'
import { useSettings, type ThemePreference } from '../services/settings.js'
import { syncStatusBarAppearance } from '../services/wallpaper.js'
import {
  computeViewportVars,
  IDENTITY_ZOOM_METRICS,
  measureBodyZoomMetrics,
  setZoomMetrics,
} from './zoomMetrics.js'

export type Theme = 'light' | 'dark'

const query = window.matchMedia('(prefers-color-scheme: dark)')

const subscribeOsTheme = (listener: () => void) => {
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

const getOsTheme = (): Theme => (query.matches ? 'dark' : 'light')

const resolveTheme = (preference: ThemePreference, osTheme: Theme): Theme =>
  preference === 'system' ? osTheme : preference

/** 当前实际生效的深浅色：手动选择优先，「跟随系统」时取系统设置 */
export const useTheme = (): Theme => {
  const preference = useSettings((state) => state.themePreference)
  const osTheme = useSyncExternalStore(subscribeOsTheme, getOsTheme)
  return resolveTheme(preference, osTheme)
}

const syncPageBackground = () => {
  const backgroundColor = getComputedStyle(document.body).backgroundColor
  document.documentElement.style.backgroundColor = backgroundColor
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', backgroundColor)
}

/** 同步页面主题、根画布背景和支持 theme-color 的浏览器栏。 */
const applyTheme = (theme: Theme) => {
  const body = document.body
  // 主题切换帧禁用过渡，使页面颜色同步更新
  body.classList.add('change-theme')
  body.classList.toggle('dark', theme === 'dark')
  body.classList.toggle('light', theme === 'light')
  if (theme === 'dark') {
    body.setAttribute('data-ds-dark-theme', 'dark')
  } else {
    body.removeAttribute('data-ds-dark-theme')
  }
  document.documentElement.style.colorScheme = theme
  syncStatusBarAppearance()
  // 首次背景色同步在样式表加载完成后执行，适配 WebKit 的 defer 脚本执行顺序。
  if (document.readyState === 'complete') {
    syncPageBackground()
  }
  setTimeout(() => {
    body.classList.remove('change-theme')
  }, 0)
}

let appliedTheme: Theme | null = null

const syncTheme = () => {
  const theme = resolveTheme(useSettings.getState().themePreference, getOsTheme())
  if (theme !== appliedTheme) {
    appliedTheme = theme
    applyTheme(theme)
  }
}

let appliedFontScale: number | null = null

/**
 * 字号缩放：整页缩放而不是改每个 font-size，改动小、覆盖全。
 * 用 body 上的 zoom（Chromium/WebKit 都支持），弹窗也挂在 body 下，一起缩放。
 * 先应用 body.style.zoom，再通过一次性隐形探针实测当前内核是否会同步缩放 vh/dvh：
 * 只有确实被缩放的内核才用 calc(100dvh / zoom) 补偿，防止部分 WebKit / 非标准内核在 90% 时撑成 111% 屏高把底部「设置」按钮顶出屏幕。
 */
const syncFontScale = () => {
  const scale = useSettings.getState().fontScale
  const zoom = scale === 100 ? 1 : scale / 100
  if (scale === appliedFontScale && (zoom === 1 || window.innerHeight > 0)) {
    return
  }
  const root = document.documentElement.style
  document.body.style.zoom = zoom === 1 ? '' : String(zoom)
  const metrics = zoom === 1 ? IDENTITY_ZOOM_METRICS : measureBodyZoomMetrics(zoom)
  if (zoom === 1 || window.innerHeight > 0) {
    appliedFontScale = scale
  }
  setZoomMetrics(metrics)
  root.setProperty('--app-zoom', String(metrics.bodyPxScale))
  const vars = computeViewportVars(metrics)
  if (vars.vh === null) {
    root.removeProperty('--app-vh')
    root.removeProperty('--app-vw')
    root.removeProperty('--app-dvh')
  } else {
    root.setProperty('--app-vh', vars.vh)
    root.setProperty('--app-vw', vars.vw ?? '100vw')
    root.setProperty('--app-dvh', vars.dvh ?? '100dvh')
  }
}

/** 首屏渲染前同步应用一次，之后随主题设置与系统深浅色变化更新 */
export const setupTheme = () => {
  syncTheme()
  syncFontScale()
  useSettings.subscribe(syncFontScale)
  if (document.readyState !== 'complete') {
    window.addEventListener(
      'load',
      () => {
        syncPageBackground()
        syncFontScale()
      },
      { once: true }
    )
  }
  query.addEventListener('change', syncTheme)
  useSettings.subscribe(syncTheme)
}
