export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function stringField(value: unknown): string | undefined
export function stringField(record: Record<string, unknown>, key: string): string | undefined
export function stringField(
  valueOrRecord: unknown,
  key?: string,
): string | undefined {
  const target = key !== undefined ? (isRecord(valueOrRecord) ? valueOrRecord[key] : undefined) : valueOrRecord
  return typeof target === 'string' && target.length > 0 ? target : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function numberField(value: unknown): number | undefined {
  return asNumber(value)
}

export function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.trunc(value)
}

export function positiveInt(value: unknown): number | undefined {
  const parsed = nonNegativeInt(value)
  return parsed !== undefined && parsed > 0 ? parsed : undefined
}

export function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type TruncateMode = 'clip' | 'ellipsis' | 'newline-ellipsis'

export function truncate(
  value: string,
  limit: number,
  mode: TruncateMode = 'clip',
): string {
  if (value.length <= limit) return value
  if (mode === 'ellipsis') return `${value.slice(0, Math.max(0, limit - 1))}…`
  if (mode === 'newline-ellipsis') return `${value.slice(0, limit)}\n…`
  return value.slice(0, limit)
}

export function truncateText(text: string, maxChars: number): string {
  return truncate(text, maxChars, 'ellipsis')
}

export function safeJson(value: unknown, pretty = false): string {
  try {
    const text = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)
    return text === undefined ? '' : text
  } catch {
    return ''
  }
}

export function previewText(
  text: string,
  limit = 500,
  mode: 'clip' | 'ellipsis' = 'clip',
): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return truncate(compact, limit, mode)
}
