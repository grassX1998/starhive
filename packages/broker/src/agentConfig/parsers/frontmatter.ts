/** Markdown YAML frontmatter 极简解析器。 */

export interface Frontmatter {
  meta: Record<string, string | string[]>
  body: string
}

function unquoteScalar(value: string): string {
  const text = value.trim()
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as string
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1)
  return text
}

export function parseFrontmatter(text: string): Frontmatter {
  const normalized = text.replace(/^\uFEFF/, '')
  if (!normalized.startsWith('---')) return { meta: {}, body: normalized }
  const end = normalized.indexOf('\n---', 3)
  if (end === -1) return { meta: {}, body: normalized }
  const yaml = normalized.slice(3, end)
  let body = normalized.slice(end + 4)
  if (body.startsWith('\r\n')) body = body.slice(2)
  else if (body.startsWith('\n')) body = body.slice(1)
  else body = body.replace(/^-{3}[ \t]*\r?\n?/, '')

  const meta: Record<string, string | string[]> = {}
  let lastKey: string | null = null
  for (const rawLine of yaml.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '')
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const listItem = /^\s*-\s+(.*)$/.exec(line)
    if (listItem !== null && lastKey !== null) {
      const values = Array.isArray(meta[lastKey]) ? (meta[lastKey] as string[]) : []
      values.push(unquoteScalar(listItem[1] ?? ''))
      meta[lastKey] = values
      continue
    }
    const match = /^([^:]+):\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = (match[1] ?? '').trim()
    const value = (match[2] ?? '').trim()
    lastKey = key
    if (value === '') {
      meta[key] = []
      continue
    }
    if (value.startsWith('[') && value.endsWith(']')) {
      meta[key] = value
        .slice(1, -1)
        .split(',')
        .map(part => unquoteScalar(part.trim()))
        .filter(part => part.length > 0)
      continue
    }
    meta[key] = unquoteScalar(value)
  }
  return { meta, body }
}

export function metaString(meta: Record<string, string | string[]>, key: string): string | undefined {
  const value = meta[key]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join(', ')
  return undefined
}
