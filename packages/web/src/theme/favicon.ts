import type { IconThemeId, ThemeAppearance } from './types'

/**
 * 09 · 银翼星环（Orbital Eclipse）在 108x108 居中坐标系下的偏心日食月牙路径。
 * 与 `scripts/generate-app-icons.mjs` 及 Android VectorDrawable 共享同一几何源。
 */
export const ORBITAL_ECLIPSE_CRESCENT_PATH =
  'M 26.638 -6.831 A 27.5 27.5 0 1 1 6.831 -26.638 A 21.5 21.5 0 1 0 26.638 -6.831 Z'

/**
 * 生成浏览器标签页静态 SVG Favicon（09 · 银翼星环）：
 * - 星曜微光（luminous）：全彩深海午夜蓝黑底 + 铂金光环 + 冷蓝高光主星；
 * - 精密星盘（orbital）：同源银翼星环构型，随浅色/深色外观微调午夜蓝底座明度以保证标签栏清晰度。
 */
export function buildFaviconSvg(iconTheme: IconThemeId, scheme: ThemeAppearance): string {
  const bgStart = iconTheme === 'luminous' ? '#141e3b' : scheme === 'dark' ? '#1d2a4d' : '#141e3b'
  const bgMid = iconTheme === 'luminous' ? '#0b1124' : scheme === 'dark' ? '#121b33' : '#0b1124'
  const bgEnd = iconTheme === 'luminous' ? '#050812' : scheme === 'dark' ? '#090e1c' : '#050812'
  const haloOpacity = iconTheme === 'luminous' ? '0.42' : '0.28'
  const dotMid = iconTheme === 'luminous' ? '#bae6fd' : '#e0f2fe'
  const dotEnd = iconTheme === 'luminous' ? '#38bdf8' : '#7dd3fc'

  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108">',
    '<defs>',
    '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
    `<stop offset="0%" stop-color="${bgStart}"/>`,
    `<stop offset="50%" stop-color="${bgMid}"/>`,
    `<stop offset="100%" stop-color="${bgEnd}"/>`,
    '</linearGradient>',
    '<radialGradient id="halo" cx="65%" cy="34%" r="52%">',
    `<stop offset="0%" stop-color="#60a5fa" stop-opacity="${haloOpacity}"/>`,
    '<stop offset="55%" stop-color="#3b82f6" stop-opacity="0.08"/>',
    '<stop offset="100%" stop-color="#000000" stop-opacity="0"/>',
    '</radialGradient>',
    '<linearGradient id="ring" x1="0" y1="1" x2="1" y2="0">',
    '<stop offset="0%" stop-color="#64748b"/>',
    '<stop offset="45%" stop-color="#e2e8f0"/>',
    '<stop offset="100%" stop-color="#ffffff"/>',
    '</linearGradient>',
    '<radialGradient id="dot" cx="35%" cy="35%" r="65%">',
    '<stop offset="0%" stop-color="#ffffff"/>',
    `<stop offset="60%" stop-color="${dotMid}"/>`,
    `<stop offset="100%" stop-color="${dotEnd}"/>`,
    '</radialGradient>',
    '</defs>',
    '<rect width="108" height="108" rx="24" fill="url(#bg)"/>',
    '<rect width="108" height="108" rx="24" fill="url(#halo)"/>',
    '<g transform="translate(54,54) scale(1.22)">',
    `<path d="${ORBITAL_ECLIPSE_CRESCENT_PATH}" fill="url(#ring)"/>`,
    '<circle cx="0" cy="0" r="27.2" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="1.2"/>',
    '<circle cx="15.5" cy="-15.5" r="7.8" fill="url(#dot)"/>',
    '</g>',
    '</svg>',
  ].join('')
}

export function buildFaviconDataUrl(iconTheme: IconThemeId, scheme: ThemeAppearance): string {
  return `data:image/svg+xml,${encodeURIComponent(buildFaviconSvg(iconTheme, scheme))}`
}

const FAVICON_LINK_ID = 'starhive-favicon'

/** 把当前图标主题与明暗外观同步到页面 Favicon。 */
export function applyFaviconToDocument(iconTheme: IconThemeId, scheme: ThemeAppearance): void {
  if (typeof document === 'undefined' || document.head === null) return
  let link = document.getElementById(FAVICON_LINK_ID) as HTMLLinkElement | null
  if (link === null) {
    link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  }
  if (link === null) {
    link = document.createElement('link')
    link.rel = 'icon'
    link.type = 'image/svg+xml'
    link.id = FAVICON_LINK_ID
    document.head.appendChild(link)
  } else {
    link.type = 'image/svg+xml'
    if (link.id === '') link.id = FAVICON_LINK_ID
  }
  link.href = buildFaviconDataUrl(iconTheme, scheme)
}
