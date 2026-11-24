const HEX_SHORT_RE = /^#([0-9a-fA-F]{3,4})$/
const HEX_FULL_RE = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const RGB_RE = /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)(?:\s*,\s*([0-9]*\.?[0-9]+%?))?\s*\)$/i

function clampByte(value: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(value)))
  return clamped.toString(16).padStart(2, '0')
}

function parseAlpha(raw: string | undefined): number {
  if (raw === undefined) return 1
  if (raw.endsWith('%')) {
    const pct = Number.parseFloat(raw.slice(0, -1))
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 1
  }
  const num = Number.parseFloat(raw)
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 1
}

function normalizeHexOrRgb(raw: string): string | null {
  const trimmed = raw.trim()
  if (HEX_FULL_RE.test(trimmed)) return trimmed.toLowerCase()

  const shortMatch = HEX_SHORT_RE.exec(trimmed)
  if (shortMatch !== null) {
    const digits = shortMatch[1]!
    const expanded = [...digits].map(ch => ch + ch).join('')
    return `#${expanded.toLowerCase()}`
  }

  const rgbMatch = RGB_RE.exec(trimmed)
  if (rgbMatch !== null) {
    const r = clampByte(Number.parseFloat(rgbMatch[1]!))
    const g = clampByte(Number.parseFloat(rgbMatch[2]!))
    const b = clampByte(Number.parseFloat(rgbMatch[3]!))
    const alpha = parseAlpha(rgbMatch[4])
    if (alpha >= 0.999 && rgbMatch[4] === undefined) {
      return `#${r}${g}${b}`
    }
    return `#${r}${g}${b}${clampByte(alpha * 255)}`
  }

  return null
}

/**
 * 将 CSS 颜色规整为 Monaco `defineTheme` 可安全接受的十六进制色值；
 * 避免传入 `rgba(...)` 时被 Monaco `Color.fromHex` 静默转为纯红 `#FF0000`。
 */
export function toMonacoHex(color: string, fallback: string): string {
  const normalized = normalizeHexOrRgb(color)
  if (normalized !== null) return normalized
  return normalizeHexOrRgb(fallback) ?? '#000000'
}

/** 转为 6 位无 `#` 十六进制颜色，供 Monaco `rules[].foreground` 使用。 */
export function toMonacoTokenHex(color: string, fallback = '1f1f24'): string {
  const normalized = normalizeHexOrRgb(color)
  if (normalized === null) return fallback
  return normalized.slice(1, 7)
}

/**
 * 将 Diff 行/字背景转为 `#RRGGBBAA`，并把 alpha 严格限制在 `[16/255, 76/255]`（即 `(0.05, 0.3]`），
 * 确保底层代码语法高亮始终清晰可见。
 */
export function clampMonacoDiffAlpha(color: string, fallback: string): string {
  const hex = toMonacoHex(color, fallback)
  const rgb = hex.slice(1, 7)
  if (hex.length === 7) {
    // 无透明通道时补上默认 14% 透明度。
    return `#${rgb}24`
  }
  const alphaByte = Number.parseInt(hex.slice(7, 9), 16)
  const clampedByte = Math.max(16, Math.min(76, Number.isFinite(alphaByte) ? alphaByte : 36))
  return `#${rgb}${clampedByte.toString(16).padStart(2, '0')}`
}
