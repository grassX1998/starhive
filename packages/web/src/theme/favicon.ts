import type { IconThemeId, ThemeAppearance } from './types'

/**
 * 生成浏览器标签页静态 SVG Favicon Data URL：
 * - 精密星盘（orbital）：精简双切口斜轨星芒，自动随浅色/暖暗灰深色外观切换柔和底座；
 * - 星曜微光（luminous）：深空夜蓝底座与蓝紫青微光斜轨星芒。
 */
export function buildFaviconSvg(iconTheme: IconThemeId, scheme: ThemeAppearance): string {
  if (iconTheme === 'luminous') {
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">',
      '<defs>',
      '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
      '<stop offset="0%" stop-color="#21283d"/>',
      '<stop offset="55%" stop-color="#2b2152"/>',
      '<stop offset="100%" stop-color="#1d2e3d"/>',
      '</linearGradient>',
      '<linearGradient id="arm" x1="0" y1="0" x2="1" y2="1">',
      '<stop offset="0%" stop-color="#60a5fa"/>',
      '<stop offset="55%" stop-color="#a78bfa"/>',
      '<stop offset="100%" stop-color="#5eead4"/>',
      '</linearGradient>',
      '</defs>',
      '<rect width="24" height="24" rx="6" fill="url(#bg)"/>',
      '<g transform="translate(12,12) scale(0.84)">',
      '<g transform="rotate(-32)">',
      '<path d="M -10.2 -0.6 A 10.2 4.8 0 0 1 8.4 -2.7" fill="none" stroke="url(#arm)" stroke-width="2.1" stroke-linecap="round" opacity="0.76"/>',
      '<path d="M 10.2 0.6 A 10.2 4.8 0 0 1 -8.4 2.7" fill="none" stroke="url(#arm)" stroke-width="2.1" stroke-linecap="round"/>',
      '</g>',
      '<path d="M 0 -6.4 C 0.85 -1.6 1.6 -0.85 6.4 0 C 1.6 0.85 0.85 1.6 0 6.4 C -0.85 1.6 -1.6 0.85 -6.4 0 C -1.6 -0.85 -0.85 -1.6 0 -6.4 Z" fill="#ffffff"/>',
      '<circle cx="7.4" cy="-6.6" r="1.5" fill="#5eead4"/>',
      '</g>',
      '</svg>',
    ].join('')
  }

  const bg = scheme === 'dark' ? '#332e29' : '#27272c'
  const fg = scheme === 'dark' ? '#eee7dd' : '#fafafa'
  const orbit = scheme === 'dark' ? '#c4b8a8' : '#d4d4d8'
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">',
    `<rect width="24" height="24" rx="6" fill="${bg}"/>`,
    '<g transform="translate(12,12) scale(0.84)">',
    '<g transform="rotate(-32)">',
    `<path d="M -10.2 -0.6 A 10.2 4.8 0 0 1 8.4 -2.7" fill="none" stroke="${orbit}" stroke-width="2.1" stroke-linecap="round" opacity="0.72"/>`,
    `<path d="M 10.2 0.6 A 10.2 4.8 0 0 1 -8.4 2.7" fill="none" stroke="${orbit}" stroke-width="2.1" stroke-linecap="round" opacity="0.94"/>`,
    '</g>',
    `<path d="M 0 -6.4 C 0.85 -1.6 1.6 -0.85 6.4 0 C 1.6 0.85 0.85 1.6 0 6.4 C -0.85 1.6 -1.6 0.85 -6.4 0 C -1.6 -0.85 -0.85 -1.6 0 -6.4 Z" fill="${fg}"/>`,
    `<circle cx="7.4" cy="-6.6" r="1.5" fill="${fg}"/>`,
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
