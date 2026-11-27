import type { IconThemeId, ThemeAppearance } from './types'

/**
 * 生成浏览器标签页静态 SVG Favicon Data URL：
 * - 精密星盘（orbital）：A1 倾斜星盘星系，自动随当前明暗外观切换徽章底色；
 * - 星曜微光（luminous）：深空星云旋涡徽章，在浅色/深色标签栏均保持高辨识度。
 */
export function buildFaviconSvg(iconTheme: IconThemeId, scheme: ThemeAppearance): string {
  if (iconTheme === 'luminous') {
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">',
      '<defs>',
      '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
      '<stop offset="0%" stop-color="#1e2444"/>',
      '<stop offset="55%" stop-color="#2b2152"/>',
      '<stop offset="100%" stop-color="#172f42"/>',
      '</linearGradient>',
      '<linearGradient id="arm" x1="0" y1="0" x2="1" y2="1">',
      '<stop offset="0%" stop-color="#93c5fd"/>',
      '<stop offset="50%" stop-color="#c4b5fd"/>',
      '<stop offset="100%" stop-color="#5eead4"/>',
      '</linearGradient>',
      '</defs>',
      '<rect width="32" height="32" rx="8" fill="url(#bg)"/>',
      '<g transform="translate(16,16)">',
      '<path d="M -0.5 -2 C 3.8 -7.8 11 -5.6 10.6 1.2 C 10.2 6.2 6.2 9.4 1.5 10.4" fill="none" stroke="url(#arm)" stroke-width="2.1" stroke-linecap="round"/>',
      '<path d="M 0.5 2 C -3.8 7.8 -11 5.6 -10.6 -1.2 C -10.2 -6.2 -6.2 -9.4 -1.5 -10.4" fill="none" stroke="url(#arm)" stroke-width="2.1" stroke-linecap="round" opacity="0.88"/>',
      '<path d="M 0 -5.2 Q 0.7 -0.7 5.2 0 Q 0.7 0.7 0 5.2 Q -0.7 0.7 -5.2 0 Q -0.7 -0.7 0 -5.2 Z" fill="#ffffff"/>',
      '<circle cx="8.8" cy="-7.8" r="1.2" fill="#93c5fd"/>',
      '<circle cx="-8.6" cy="8.2" r="1.1" fill="#5eead4"/>',
      '</g>',
      '</svg>',
    ].join('')
  }

  const bg = scheme === 'dark' ? '#e6e6ea' : '#26262c'
  const fg = scheme === 'dark' ? '#1b1b1f' : '#ffffff'
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">',
    `<rect width="32" height="32" rx="8" fill="${bg}"/>`,
    `<g transform="translate(16,16)" color="${fg}">`,
    '<g transform="rotate(-28)">',
    '<ellipse cx="0" cy="0" rx="11.6" ry="4.7" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.9"/>',
    '<path d="M -8.2 0.6 C -6.4 -3.2 2.2 -4.3 7.8 -1.1" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" opacity="0.45"/>',
    '<path d="M 8.2 -0.6 C 6.4 3.2 -2.2 4.3 -7.8 1.1" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" opacity="0.45"/>',
    '</g>',
    '<path d="M 0 -6.2 Q 1 -1 6.2 0 Q 1 1 0 6.2 Q -1 1 -6.2 0 Q -1 -1 0 -6.2 Z" fill="currentColor"/>',
    '<circle cx="8.4" cy="-8.4" r="1.35" fill="currentColor"/>',
    '<circle cx="-8.8" cy="8.2" r="1.15" fill="currentColor"/>',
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
