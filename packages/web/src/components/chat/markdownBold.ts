const SENTINEL_CANDIDATES = ['\uE000', '\uE001', '\uE002', '\uE003'] as const

const WHITESPACE_RE = /\s/
const PUNCT_OR_SYMBOL_RE = /[\p{P}\p{S}]/u
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^\s*(`{3,}|~{3,})\s*$/
const BLOCK_MATH_DELIM_RE = /^\s*\$\$\s*$/
const THEMATIC_BREAK_RE = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const LINE_BLOCK_PREFIX_RE = /^((?:\s*(?:>|\d+[.)]|[-*+])\s+)*|\s*#{1,6}\s+)/
const AUTOLINK_RE = /^<(?:https?:\/\/|file:\/\/|mailto:)[^>\s]+>/i
const BARE_URL_RE = /^(?:https?:\/\/|file:\/\/)[^\s<>()]+/i
const INLINE_MATH_TOKEN_RE = /^\$(?!\s)(?:[^$\n\\]|\\.)+?(?<!\s)\$(?![\d$])/
const BLOCK_MATH_INLINE_RE = /^\$\$[^\n]+?\$\$/

type InlineToken =
  | { kind: 'bold_delim'; raw: '**' }
  | { kind: 'barrier'; raw: '|' }
  | { kind: 'atomic'; raw: string }
  | { kind: 'text'; raw: string }

interface MdastNode {
  type?: string
  value?: string
  children?: MdastNode[]
}

function pickSentinel(text: string): string | null {
  for (const candidate of SENTINEL_CANDIDATES) {
    if (!text.includes(candidate)) return candidate
  }
  return null
}

function firstCodePoint(text: string): string | undefined {
  const cp = text.codePointAt(0)
  return cp === undefined ? undefined : String.fromCodePoint(cp)
}

function lastCodePoint(text: string): string | undefined {
  if (text.length === 0) return undefined
  const last = text.charCodeAt(text.length - 1)
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const prev = text.charCodeAt(text.length - 2)
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return text.slice(text.length - 2)
    }
  }
  return text.slice(text.length - 1)
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || WHITESPACE_RE.test(ch)
}

function isPunctuation(ch: string | undefined): boolean {
  return ch !== undefined && PUNCT_OR_SYMBOL_RE.test(ch)
}

function isWordLike(ch: string | undefined): boolean {
  return ch !== undefined && !WHITESPACE_RE.test(ch) && !PUNCT_OR_SYMBOL_RE.test(ch)
}

function matchInlineCode(line: string, start: number): number {
  let tickEnd = start
  while (tickEnd < line.length && line[tickEnd] === '`') tickEnd++
  const tickLen = tickEnd - start
  let pos = tickEnd
  while (pos < line.length) {
    if (line[pos] === '`') {
      let closeEnd = pos
      while (closeEnd < line.length && line[closeEnd] === '`') closeEnd++
      if (closeEnd - pos === tickLen) return closeEnd
      pos = closeEnd
      continue
    }
    pos++
  }
  return -1
}

function matchMarkdownLink(
  line: string,
  start: number,
): { end: number; prefix: string; label: string; dest: string } | null {
  let pos = start
  let prefix = ''
  if (line[pos] === '!') {
    prefix = '!'
    pos++
  }
  if (line[pos] !== '[') return null
  const labelStart = pos + 1
  let depth = 1
  pos = labelStart
  while (pos < line.length && depth > 0) {
    const ch = line[pos]
    if (ch === '\\' && pos + 1 < line.length) {
      pos += 2
      continue
    }
    if (ch === '`') {
      const codeEnd = matchInlineCode(line, pos)
      if (codeEnd !== -1) {
        pos = codeEnd
        continue
      }
    }
    if (ch === '[') depth++
    else if (ch === ']') depth--
    pos++
  }
  if (depth !== 0) return null
  const labelEnd = pos - 1
  if (line[pos] !== '(') return null

  const destStart = pos + 1
  let parenDepth = 1
  pos = destStart
  while (pos < line.length && parenDepth > 0) {
    const ch = line[pos]
    if (ch === '\\' && pos + 1 < line.length) {
      pos += 2
      continue
    }
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    pos++
  }
  if (parenDepth !== 0) return null
  return {
    end: pos,
    prefix,
    label: line.slice(labelStart, labelEnd),
    dest: line.slice(destStart, pos - 1),
  }
}

function tokenizeLine(line: string, isTableLine: boolean, sentinel: string | null): InlineToken[] {
  const tokens: InlineToken[] = []
  let textStart = 0
  let pos = 0

  const flushText = (end: number): void => {
    if (end > textStart) {
      tokens.push({ kind: 'text', raw: line.slice(textStart, end) })
    }
  }

  while (pos < line.length) {
    const ch = line[pos]

    if (ch === '\\' && pos + 1 < line.length) {
      flushText(pos)
      tokens.push({ kind: 'atomic', raw: line.slice(pos, pos + 2) })
      pos += 2
      textStart = pos
      continue
    }

    if (ch === '`') {
      const codeEnd = matchInlineCode(line, pos)
      if (codeEnd !== -1) {
        flushText(pos)
        tokens.push({ kind: 'atomic', raw: line.slice(pos, codeEnd) })
        pos = codeEnd
        textStart = pos
        continue
      }
    }

    if (ch === '$') {
      const rest = line.slice(pos)
      const blockMatch = BLOCK_MATH_INLINE_RE.exec(rest)
      if (blockMatch !== null) {
        flushText(pos)
        tokens.push({ kind: 'atomic', raw: blockMatch[0] })
        pos += blockMatch[0].length
        textStart = pos
        continue
      }
      const inlineMatch = INLINE_MATH_TOKEN_RE.exec(rest)
      if (inlineMatch !== null) {
        flushText(pos)
        tokens.push({ kind: 'atomic', raw: inlineMatch[0] })
        pos += inlineMatch[0].length
        textStart = pos
        continue
      }
    }

    if (ch === '<') {
      const autoMatch = AUTOLINK_RE.exec(line.slice(pos))
      if (autoMatch !== null) {
        flushText(pos)
        tokens.push({ kind: 'atomic', raw: autoMatch[0] })
        pos += autoMatch[0].length
        textStart = pos
        continue
      }
    }

    if (
      (ch === 'h' || ch === 'H' || ch === 'f' || ch === 'F') &&
      (pos === 0 || !/[A-Za-z0-9]/.test(line[pos - 1] ?? ''))
    ) {
      const urlMatch = BARE_URL_RE.exec(line.slice(pos))
      if (urlMatch !== null) {
        flushText(pos)
        tokens.push({ kind: 'atomic', raw: urlMatch[0] })
        pos += urlMatch[0].length
        textStart = pos
        continue
      }
    }

    if (ch === '[' || (ch === '!' && line[pos + 1] === '[')) {
      const link = matchMarkdownLink(line, pos)
      if (link !== null) {
        flushText(pos)
        const normalizedLabel = link.label.includes('**')
          ? normalizeInlineSegment(link.label, false, sentinel)
          : link.label
        tokens.push({ kind: 'atomic', raw: `${link.prefix}[${normalizedLabel}](${link.dest})` })
        pos = link.end
        textStart = pos
        continue
      }
    }

    if (isTableLine && ch === '|') {
      flushText(pos)
      tokens.push({ kind: 'barrier', raw: '|' })
      pos++
      textStart = pos
      continue
    }

    if (ch === '*') {
      let runEnd = pos
      while (runEnd < line.length && line[runEnd] === '*') runEnd++
      const runLen = runEnd - pos
      if (runLen === 2) {
        flushText(pos)
        tokens.push({ kind: 'bold_delim', raw: '**' })
        pos = runEnd
        textStart = pos
        continue
      }
      flushText(pos)
      tokens.push({ kind: 'atomic', raw: line.slice(pos, runEnd) })
      pos = runEnd
      textStart = pos
      continue
    }

    pos++
  }

  flushText(line.length)
  return tokens
}

function charBeforeToken(tokens: readonly InlineToken[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i--) {
    const raw = tokens[i]?.raw
    if (raw !== undefined && raw.length > 0) return lastCodePoint(raw)
  }
  return undefined
}

function charAfterToken(tokens: readonly InlineToken[], index: number): string | undefined {
  for (let i = index + 1; i < tokens.length; i++) {
    const raw = tokens[i]?.raw
    if (raw !== undefined && raw.length > 0) return firstCodePoint(raw)
  }
  return undefined
}

function normalizeInlineSegment(
  segment: string,
  isTableLine: boolean,
  sentinel: string | null,
): string {
  const tokens = tokenizeLine(segment, isTableLine, sentinel)
  const parts: string[] = tokens.map(t => t.raw)
  let openIndex: number | null = null

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === undefined) continue
    if (token.kind === 'barrier') {
      openIndex = null
      continue
    }
    if (token.kind !== 'bold_delim') continue

    if (openIndex === null) {
      const prevChar = charBeforeToken(tokens, i)
      const nextChar = charAfterToken(tokens, i)
      // 跳过两侧均为空白的 ` ** `（例如乘方运算符 `2 ** 3 ** 4`），避免误判为加粗起始。
      if (isWhitespace(prevChar) && isWhitespace(nextChar)) continue
      openIndex = i
      continue
    }

    // 尝试将 [openIndex, i] 规范化为合法的 CommonMark 加粗。
    const innerParts = parts.slice(openIndex + 1, i)
    if (innerParts.length === 0) {
      openIndex = null
      continue
    }

    // 去除首尾紧邻 `**` 的水平空白（仅修改 text token，不触碰 atomic 节点）。
    let firstTextIdx = 0
    while (firstTextIdx < innerParts.length && innerParts[firstTextIdx] === '') firstTextIdx++
    const firstOrigToken = tokens[openIndex + 1 + firstTextIdx]
    if (firstOrigToken?.kind === 'text') {
      innerParts[firstTextIdx] = (innerParts[firstTextIdx] ?? '').replace(/^[ \t]+/, '')
    }

    let lastTextIdx = innerParts.length - 1
    while (lastTextIdx >= 0 && innerParts[lastTextIdx] === '') lastTextIdx--
    const lastOrigToken = tokens[openIndex + 1 + lastTextIdx]
    if (lastOrigToken?.kind === 'text') {
      innerParts[lastTextIdx] = (innerParts[lastTextIdx] ?? '').replace(/[ \t]+$/, '')
    }

    const joinedInner = innerParts.join('')
    if (joinedInner.trim() === '') {
      // 全空白（如 `**   **`）不视为有效加粗，保持原样。
      openIndex = null
      continue
    }

    for (let k = 0; k < innerParts.length; k++) {
      parts[openIndex + 1 + k] = innerParts[k] ?? ''
    }

    const beforeOpen = charBeforeToken(tokens, openIndex)
    const afterClose = charAfterToken(tokens, i)
    const firstInner = firstCodePoint(joinedInner)
    const lastInner = lastCodePoint(joinedInner)

    if (sentinel !== null && isWordLike(beforeOpen) && isPunctuation(firstInner)) {
      parts[openIndex] = `${sentinel} **`
    }
    if (sentinel !== null && isPunctuation(lastInner) && isWordLike(afterClose)) {
      parts[i] = `** ${sentinel}`
    }

    openIndex = null
  }

  return parts.join('')
}

function normalizeLineBold(line: string, sentinel: string | null): string {
  if (!line.includes('**') || THEMATIC_BREAK_RE.test(line)) return line
  const isTableLine = /^\s*\|/.test(line)
  const prefixMatch = LINE_BLOCK_PREFIX_RE.exec(line)
  const prefix = prefixMatch?.[0] ?? ''
  const rest = line.slice(prefix.length)
  if (!rest.includes('**')) return line
  return prefix + normalizeInlineSegment(rest, isTableLine, sentinel)
}

export interface PreparedMarkdownBold {
  text: string
  sentinel: string | null
}

/**
 * 规范化 LLM 常见的 Markdown 加粗瑕疵：
 * 1. 去除成对 `**...**` 内部紧邻分隔符的多余首尾空格（如 `处于**离线 (offline) **状态`）；
 * 2. 在中文/字母与标点/括号紧贴 `**` 导致 CommonMark flanking 解析失败的边界插入临时哨兵，
 *    交由配套的 remark 插件在解析为 `<strong>` 后无痕移除。
 * 严格跳过 fenced code blocks、inline code、URL、数学公式、转义字符、列表标记与分隔线。
 */
export function prepareMarkdownBold(text: string): PreparedMarkdownBold {
  if (!text.includes('**')) return { text, sentinel: null }
  const sentinel = pickSentinel(text)
  const lines = text.split(/(\r?\n)/)
  let fence: { char: '`' | '~'; len: number } | null = null
  let inBlockMath = false
  let changed = false

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? ''

    if (fence !== null) {
      const closeMatch = FENCE_CLOSE_RE.exec(line)
      const closeMarker = closeMatch?.[1]
      if (closeMarker !== undefined && closeMarker[0] === fence.char && closeMarker.length >= fence.len) {
        fence = null
      }
      continue
    }

    if (inBlockMath) {
      if (BLOCK_MATH_DELIM_RE.test(line)) inBlockMath = false
      continue
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line)
    const openMarker = fenceOpen?.[1]
    const infoString = fenceOpen?.[2] ?? ''
    if (openMarker !== undefined && !(openMarker[0] === '`' && infoString.includes('`'))) {
      fence = { char: openMarker[0] === '~' ? '~' : '`', len: openMarker.length }
      continue
    }

    if (BLOCK_MATH_DELIM_RE.test(line)) {
      inBlockMath = true
      continue
    }

    const normalized = normalizeLineBold(line, sentinel)
    if (normalized !== line) {
      lines[i] = normalized
      changed = true
    }
  }

  if (!changed) return { text, sentinel: null }
  const nextText = lines.join('')
  return {
    text: nextText,
    sentinel: sentinel !== null && nextText.includes(sentinel) ? sentinel : null,
  }
}

/** 清理渲染前插入的边界哨兵字符（含配对空格），不留任何可见或隐藏残留。 */
export function stripBoldBoundarySentinels(text: string, sentinel: string): string {
  if (!text.includes(sentinel)) return text
  return text
    .replaceAll(`${sentinel} `, '')
    .replaceAll(` ${sentinel}`, '')
    .replaceAll(sentinel, '')
}

function stripSentinelsFromTree(node: MdastNode, sentinel: string): void {
  if (node.type === 'text' && typeof node.value === 'string' && node.value.includes(sentinel)) {
    node.value = stripBoldBoundarySentinels(node.value, sentinel)
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      stripSentinelsFromTree(child, sentinel)
    }
  }
}

/** remark 插件：在 MDAST 阶段无痕移除加粗边界哨兵。 */
export function remarkStripBoldBoundarySentinels(sentinel: string | null) {
  return function stripBoldSentinelsPlugin(): (tree: MdastNode) => void {
    return (tree: MdastNode): void => {
      if (sentinel === null) return
      stripSentinelsFromTree(tree, sentinel)
    }
  }
}
