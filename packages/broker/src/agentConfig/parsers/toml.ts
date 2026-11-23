/**
 * 极简 TOML 解析器（覆盖 codex `config.toml` / `agents/*.toml` 用到的子集）。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripComment(line: string): string {
  let inBasic = false
  let inLiteral = false
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (inBasic) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inBasic = false
      continue
    }
    if (inLiteral) {
      if (char === "'") inLiteral = false
      continue
    }
    if (char === '"') inBasic = true
    else if (char === "'") inLiteral = true
    else if (char === '#') return line.slice(0, index)
  }
  return line
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inBasic = false
  let inLiteral = false
  let escaped = false
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inBasic) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inBasic = false
      continue
    }
    if (inLiteral) {
      if (char === "'") inLiteral = false
      continue
    }
    if (char === '"') inBasic = true
    else if (char === "'") inLiteral = true
    else if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function parseIntOrFloat(text: string): number | undefined {
  if (/^[+-]?\d+$/.test(text)) return Number.parseInt(text, 10)
  if (/^[+-]?\d+\.\d+([eE][+-]?\d+)?$/.test(text)) return Number.parseFloat(text)
  return undefined
}

function unquoteKey(key: string): string {
  if (key.startsWith('"') && key.endsWith('"')) {
    try {
      return JSON.parse(key) as string
    } catch {
      return key.slice(1, -1)
    }
  }
  if (key.startsWith("'") && key.endsWith("'")) return key.slice(1, -1)
  return key
}

function parseTomlValue(raw: string): unknown {
  const text = raw.trim()
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.startsWith("'")) return text.slice(1, -1)
  if (text === 'true') return true
  if (text === 'false') return false
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return []
    return splitTopLevel(inner, ',').map(part => parseTomlValue(part))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim()
    const result: Record<string, unknown> = {}
    if (inner === '') return result
    for (const pair of splitTopLevel(inner, ',')) {
      const eq = splitTopLevel(pair, '=')[0] ?? ''
      const index = pair.indexOf('=')
      if (index === -1) continue
      const key = unquoteKey(eq.trim())
      result[key] = parseTomlValue(pair.slice(index + 1))
    }
    return result
  }
  const numeric = parseIntOrFloat(text)
  if (numeric !== undefined) return numeric
  return text
}

function parseTomlKeyPath(raw: string): string[] {
  return splitTopLevel(raw, '.').map(part => unquoteKey(part.trim()))
}

function ensureTable(root: Record<string, unknown>, path: string[]): Record<string, unknown> {
  let current = root
  for (const key of path) {
    const next = current[key]
    if (isRecord(next)) current = next
    else {
      const created: Record<string, unknown> = {}
      current[key] = created
      current = created
    }
  }
  return current
}

export function parseToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  let current = root
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim()
    if (line === '') continue
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const path = parseTomlKeyPath(line.slice(2, -2))
      const parent = ensureTable(root, path.slice(0, -1))
      const last = path[path.length - 1] ?? ''
      const list = Array.isArray(parent[last]) ? (parent[last] as unknown[]) : []
      const entry: Record<string, unknown> = {}
      list.push(entry)
      parent[last] = list
      current = entry
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      current = ensureTable(root, parseTomlKeyPath(line.slice(1, -1)))
      continue
    }
    const index = splitTopLevel(line, '=')[0]?.length ?? -1
    if (index <= 0) continue
    const keyPath = parseTomlKeyPath(line.slice(0, index))
    const value = parseTomlValue(line.slice(index + 1))
    let target = current
    for (const key of keyPath.slice(0, -1)) {
      const next = target[key]
      if (isRecord(next)) target = next
      else {
        const created: Record<string, unknown> = {}
        target[key] = created
        target = created
      }
    }
    const last = keyPath[keyPath.length - 1]
    if (last !== undefined) target[last] = value
  }
  return root
}
