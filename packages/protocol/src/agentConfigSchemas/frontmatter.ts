/**
 * Markdown YAML frontmatter 解析与安全序列化工具（纯函数，零 IO）。
 *
 * - 支持单行键值、引号标量、内联数组、列表项；
 * - 支持 YAML 多行块标量（`>`、`>-`、`>+`、`|`、`|-`、`|+`），兼容 Antigravity
 *   及社区 Skill 常见的 `description: >-` 写法；
 * - 提供 `yamlQuotedString` 用于安全输出单行 YAML 标量，避免冒号/换行/# 破坏 frontmatter。
 */

export interface Frontmatter {
  meta: Record<string, string | string[]>
  body: string
}

const BLOCK_SCALAR_HEADER_RE = /^([>|])([+-])?(?:[1-9])?$/

function unquoteScalar(value: string): string {
  const text = value.trim()
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text) as string
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  return text
}

function finalizeBlockScalar(
  style: '>' | '|',
  chomp: '' | '-' | '+',
  rawLines: readonly string[],
): string {
  // 去掉开头和结尾记录，先找到块内容的公共缩进。
  let indent: number | null = null
  for (const line of rawLines) {
    if (line.trim() === '') continue
    const match = /^(\s*)/.exec(line)
    const spaces = match?.[1]?.length ?? 0
    if (indent === null || spaces < indent) indent = spaces
  }
  const stripped = rawLines.map(line => {
    if (line.trim() === '') return ''
    return indent !== null && line.length >= indent ? line.slice(indent) : line.trimStart()
  })

  // 统计尾部空行
  let trailingEmpty = 0
  while (stripped.length > 0 && stripped[stripped.length - 1] === '') {
    stripped.pop()
    trailingEmpty += 1
  }

  let joined: string
  if (style === '|') {
    joined = stripped.join('\n')
  } else {
    // folded scalar (`>`): 连续非空行按空格折叠，空行保留段落换行。
    const parts: string[] = []
    let emptyRun = 0
    for (const line of stripped) {
      if (line === '') {
        emptyRun += 1
        continue
      }
      if (parts.length > 0) {
        if (emptyRun > 0) {
          parts.push('\n'.repeat(emptyRun))
        } else {
          parts.push(' ')
        }
      }
      emptyRun = 0
      parts.push(line)
    }
    joined = parts.join('')
  }

  if (chomp === '-') return joined
  if (chomp === '+') {
    const suffix = '\n'.repeat(1 + trailingEmpty)
    return joined.length > 0 ? `${joined}${suffix}` : '\n'.repeat(trailingEmpty)
  }
  // 默认 clip：不强制为单字段追加尾换行（保持与标量字符串语义一致）
  return joined
}

export function parseFrontmatter(text: string): Frontmatter {
  const normalized = text.replace(/^\uFEFF/, '')
  if (!normalized.startsWith('---')) return { meta: {}, body: normalized }
  const firstNewline = normalized.indexOf('\n')
  if (firstNewline === -1) return { meta: {}, body: normalized }
  const firstLine = normalized.slice(0, firstNewline).trim()
  if (firstLine !== '---') return { meta: {}, body: normalized }

  const end = normalized.indexOf('\n---', firstNewline)
  if (end === -1) return { meta: {}, body: normalized }

  const yaml = normalized.slice(firstNewline + 1, end)
  let body = normalized.slice(end + 4)
  if (body.startsWith('\r\n')) body = body.slice(2)
  else if (body.startsWith('\n')) body = body.slice(1)
  else body = body.replace(/^-{3}[ \t]*\r?\n?/, '')

  const meta: Record<string, string | string[]> = {}
  const lines = yaml.split(/\r?\n/)
  let lastKey: string | null = null

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? ''
    const trimmedRight = rawLine.replace(/\s+$/, '')
    if (trimmedRight.trim() === '' || trimmedRight.trimStart().startsWith('#')) continue

    const listItem = /^\s*-\s+(.*)$/.exec(trimmedRight)
    if (listItem !== null && lastKey !== null) {
      const values = Array.isArray(meta[lastKey]) ? (meta[lastKey] as string[]) : []
      values.push(unquoteScalar(listItem[1] ?? ''))
      meta[lastKey] = values
      continue
    }

    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmedRight)
    if (match === null) continue
    const key = (match[1] ?? '').trim()
    const value = (match[2] ?? '').trim()
    lastKey = key

    const blockMatch = BLOCK_SCALAR_HEADER_RE.exec(value)
    if (blockMatch !== null) {
      const style = blockMatch[1] as '>' | '|'
      const chomp = (blockMatch[2] ?? '') as '' | '-' | '+'
      const blockLines: string[] = []
      while (index + 1 < lines.length) {
        const nextRaw = lines[index + 1] ?? ''
        // 空行保留在块内，直到遇到下一个非缩进顶级键
        if (nextRaw.trim() === '') {
          blockLines.push('')
          index += 1
          continue
        }
        if (!/^[ \t]+/.test(nextRaw)) break
        blockLines.push(nextRaw.replace(/\s+$/, ''))
        index += 1
      }
      meta[key] = finalizeBlockScalar(style, chomp, blockLines)
      continue
    }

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

export function metaString(
  meta: Record<string, string | string[]>,
  key: string,
): string | undefined {
  const value = meta[key]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join(', ')
  return undefined
}

/** 将任意字符串序列化为合法的单行 YAML 双引号标量（兼容冒号、引号、换行、# 等特殊字符）。 */
export function yamlQuotedString(value: string): string {
  return JSON.stringify(value)
}
