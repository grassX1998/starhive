export type UnifiedDiffKind = 'add' | 'del' | 'meta' | 'same'

export interface UnifiedDiffLine {
  kind: UnifiedDiffKind
  /** 原始行（保留 `+`/`-`/空格 前缀）。 */
  raw: string
  /** 去掉 diff 符号前缀后的内容行。 */
  text: string
}

export function parseUnifiedDiff(patch: string): UnifiedDiffLine[] {
  return patch
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => {
      if (
        line.startsWith('@@') ||
        line.startsWith('+++') ||
        line.startsWith('---') ||
        line.startsWith('diff ')
      ) {
        return { kind: 'meta', raw: line, text: line }
      }
      if (line.startsWith('+')) return { kind: 'add', raw: line, text: line.slice(1) }
      if (line.startsWith('-')) return { kind: 'del', raw: line, text: line.slice(1) }
      return { kind: 'same', raw: line, text: line.startsWith(' ') ? line.slice(1) : line }
    })
}

/** 编辑后接受：只保留新增/上下文行，删掉的行不会写回。 */
export function editableUnifiedDiffText(lines: readonly UnifiedDiffLine[]): string {
  return lines
    .filter(line => line.kind !== 'del' && line.kind !== 'meta')
    .map(line => line.text)
    .join('\n')
}

function unquoteGitPath(raw: string): string {
  if (!(raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)) return raw
  const inner = raw.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (ch !== '\\' || i + 1 >= inner.length) {
      for (const b of new TextEncoder().encode(ch)) bytes.push(b)
      continue
    }
    const next = inner[i + 1]!
    if (next >= '0' && next <= '7') {
      const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? next
      bytes.push(Number.parseInt(oct, 8) & 0xff)
      i += oct.length
      continue
    }
    i += 1
    if (next === 'n') bytes.push(0x0a)
    else if (next === 'r') bytes.push(0x0d)
    else if (next === 't') bytes.push(0x09)
    else if (next === 'b') bytes.push(0x08)
    else if (next === 'f') bytes.push(0x0c)
    else {
      for (const b of new TextEncoder().encode(next)) bytes.push(b)
    }
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes))
}

function normalizeDiffPath(raw: string): string {
  // 去掉统一 diff 头部可能附带的制表符时间戳（如 `a/foo.ts\t2026-01-01 ...`）
  const withoutTabMeta = raw.split('\t')[0] ?? raw
  const unquoted = unquoteGitPath(withoutTabMeta.trim())
  return unquoted.replace(/^[ab]\//, '').replace(/^\.?\//, '').trim()
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/

function isGitExtendedHeader(line: string): boolean {
  return (
    line.startsWith('index ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('copy from ') ||
    line.startsWith('copy to ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('dissimilarity index ') ||
    line.startsWith('Binary files ') ||
    line.startsWith('GIT binary patch')
  )
}

/** 从多文件 unified diff 中提取指定相对路径的单文件 diff 段落（精确追踪 hunk 边界，防正文含 `--- ` 误切）。 */
export function extractFileUnifiedPatch(fullPatch: string, filePath: string): string {
  const normalized = fullPatch.replace(/\r\n/g, '\n')
  if (normalized.trim().length === 0) return ''
  const target = normalizeDiffPath(filePath)
  const lines = normalized.split('\n')
  const sections: string[][] = []
  let current: string[] | null = null
  let oldRem = 0
  let newRem = 0
  let inGitHeader = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const inHunk = oldRem > 0 || newRem > 0

    if (!inHunk && line.startsWith('diff --git ')) {
      if (current !== null && current.length > 0) sections.push(current)
      current = [line]
      inGitHeader = true
      continue
    }

    if (!inHunk && line.startsWith('--- ') && (lines[i + 1]?.startsWith('+++ ') ?? false)) {
      if (inGitHeader && current !== null) {
        current.push(line)
        inGitHeader = false
      } else {
        if (current !== null && current.length > 0) sections.push(current)
        current = [line]
        inGitHeader = false
      }
      continue
    }

    if (current === null) continue

    if (!inHunk) {
      const hunk = HUNK_HEADER_RE.exec(line)
      if (hunk !== null) {
        oldRem = hunk[2] !== undefined ? Number(hunk[2]) : 1
        newRem = hunk[4] !== undefined ? Number(hunk[4]) : 1
        inGitHeader = false
      } else if (inGitHeader && !isGitExtendedHeader(line)) {
        inGitHeader = false
      }
      current.push(line)
      continue
    }

    // 处于 hunk 内部：按前缀精确扣减剩余行数，正文中的 `--- ` 绝不会误切文件段
    if (line.startsWith(' ')) {
      oldRem = Math.max(0, oldRem - 1)
      newRem = Math.max(0, newRem - 1)
    } else if (line.startsWith('-')) {
      oldRem = Math.max(0, oldRem - 1)
    } else if (line.startsWith('+')) {
      newRem = Math.max(0, newRem - 1)
    } else if (!line.startsWith('\\')) {
      // 非标准换行或空行兜底
      oldRem = 0
      newRem = 0
    }
    current.push(line)
  }
  if (current !== null && current.length > 0) sections.push(current)

  for (const sec of sections) {
    let plusPath = ''
    let minusPath = ''
    for (let i = 0; i < sec.length; i += 1) {
      const l = sec[i]!
      if (l.startsWith('@@')) break
      if (l.startsWith('--- ')) minusPath = normalizeDiffPath(l.slice(4))
      else if (l.startsWith('+++ ')) plusPath = normalizeDiffPath(l.slice(4))
    }
    if (plusPath === target || minusPath === target) {
      return sec.join('\n')
    }
  }
  return ''
}

/** 根据当前文件内容与单文件 unified diff 逆向还原修改前的基线内容（供 Monaco 并排 Diff 使用）。 */
export function reconstructBaseFromUnifiedPatch(
  modifiedContent: string,
  filePatch: string,
  status?: string,
): string {
  if (status === 'added' || status === 'untracked') return ''
  const normalizedPatch = filePatch.replace(/\r\n/g, '\n')
  if (normalizedPatch.trim().length === 0) return modifiedContent
  const normalizedMod = modifiedContent.replace(/\r\n/g, '\n')
  const patchLines = normalizedPatch.split('\n')

  if (status === 'deleted') {
    const removed: string[] = []
    let inHunk = false
    for (const l of patchLines) {
      if (HUNK_HEADER_RE.test(l)) {
        inHunk = true
        continue
      }
      if (!inHunk) continue
      if (l.startsWith('-') || l.startsWith(' ')) removed.push(l.slice(1))
    }
    return removed.join('\n')
  }

  const modLines = normalizedMod === '' ? [] : normalizedMod.split('\n')
  const out: string[] = []
  let modIdx = 0
  let i = 0
  let appliedAny = false
  while (i < patchLines.length) {
    const m = HUNK_HEADER_RE.exec(patchLines[i] ?? '')
    if (m === null) {
      i += 1
      continue
    }
    appliedAny = true
    let oldRem = m[2] !== undefined ? Number(m[2]) : 1
    let newRem = m[4] !== undefined ? Number(m[4]) : 1
    const newStart = Math.max(0, Number(m[3]) - 1)
    while (modIdx < newStart && modIdx < modLines.length) {
      out.push(modLines[modIdx]!)
      modIdx += 1
    }
    i += 1
    while (i < patchLines.length && (oldRem > 0 || newRem > 0)) {
      const l = patchLines[i]!
      if (l.startsWith(' ')) {
        out.push(l.slice(1))
        modIdx += 1
        oldRem = Math.max(0, oldRem - 1)
        newRem = Math.max(0, newRem - 1)
      } else if (l.startsWith('-')) {
        out.push(l.slice(1))
        oldRem = Math.max(0, oldRem - 1)
      } else if (l.startsWith('+')) {
        modIdx += 1
        newRem = Math.max(0, newRem - 1)
      } else if (l.startsWith('\\')) {
        // "\ No newline at end of file"
      } else {
        break
      }
      i += 1
    }
  }
  if (!appliedAny) return modifiedContent
  while (modIdx < modLines.length) {
    out.push(modLines[modIdx]!)
    modIdx += 1
  }
  return out.join('\n')
}
