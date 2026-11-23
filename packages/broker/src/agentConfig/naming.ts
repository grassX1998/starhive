import { createHash } from 'node:crypto'

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 目录/文件名净化：保留 ASCII 字母数字与 `._-`，其余替换为 `-`。 */
export function safeName(raw: string): string {
  const normalized = raw.normalize('NFKC')
  let value = normalized.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 80)
  if (value === '' || value === '.' || value === '..') value = 'item'
  return value
}

/** 生成唯一的安全名字（同一目录内去重）。 */
export function uniqueSafeNames(values: readonly string[]): string[] {
  const used = new Map<string, number>()
  return values.map(raw => {
    const base = safeName(raw)
    const count = used.get(base) ?? 0
    used.set(base, count + 1)
    return count === 0 ? base : `${base}-${count + 1}`
  })
}
