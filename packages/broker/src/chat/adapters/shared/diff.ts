export interface UnifiedDiffSummary {
  path: string
  added: number
  removed: number
  patch: string
}

export interface UnifiedDiffOptions {
  /** 每个改动行前后保留的上下文行数（默认 3）。 */
  contextLines?: number
  /** 行级 LCS 上限，超过则退化为整体替换避免 O(N*M) 内存爆炸（默认 400）。 */
  lineLimit?: number
  /** 输出 patch 字符上限（默认 8 KiB）。 */
  maxPatchChars?: number
  /** 当 oldText 为 null 时视为新文件（`--- /dev/null`）；空字符串视为已有空文件。 */
  oldIsNewFile?: boolean
}

const DEFAULT_CONTEXT_LINES = 3
const DEFAULT_LINE_LIMIT = 400
const DEFAULT_MAX_PATCH_CHARS = 8 * 1024

export function splitDiffLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** 行级 LCS（超出上限时退化为整体替换）。 */
export function computeLineDiffOps(
  oldLines: readonly string[],
  newLines: readonly string[],
  lineLimit = DEFAULT_LINE_LIMIT,
): string[] {
  if (oldLines.length > lineLimit || newLines.length > lineLimit) {
    return [...oldLines.map(line => `-${line}`), ...newLines.map(line => `+${line}`)]
  }
  const rows = oldLines.length
  const cols = newLines.length
  const table = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1))
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i]![j] =
        oldLines[i] === newLines[j]
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }
  const ops: string[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (oldLines[i] === newLines[j]) {
      ops.push(` ${oldLines[i]}`)
      i += 1
      j += 1
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      ops.push(`-${oldLines[i]}`)
      i += 1
    } else {
      ops.push(`+${newLines[j]}`)
      j += 1
    }
  }
  while (i < rows) ops.push(`-${oldLines[i++]}`)
  while (j < cols) ops.push(`+${newLines[j++]}`)
  return ops
}

/** 将行级 diff 压缩为带前后 context 行的标准 unified hunk。 */
export function formatUnifiedHunks(
  ops: readonly string[],
  context = DEFAULT_CONTEXT_LINES,
): string {
  const changed: number[] = []
  for (let i = 0; i < ops.length; i += 1) {
    const line = ops[i]!
    if (!line.startsWith(' ')) changed.push(i)
  }
  if (changed.length === 0) return ''
  const ranges: Array<[number, number]> = []
  for (const idx of changed) {
    const start = Math.max(0, idx - context)
    const end = Math.min(ops.length - 1, idx + context)
    const prev = ranges[ranges.length - 1]
    if (prev !== undefined && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end)
    } else {
      ranges.push([start, end])
    }
  }
  const chunks: string[] = []
  let oldLine = 1
  let newLine = 1
  let cursor = 0
  for (const [start, end] of ranges) {
    while (cursor < start) {
      const op = ops[cursor++]!
      if (!op.startsWith('+')) oldLine += 1
      if (!op.startsWith('-')) newLine += 1
    }
    const hunkOldStart = oldLine
    const hunkNewStart = newLine
    let hunkOldCount = 0
    let hunkNewCount = 0
    const body: string[] = []
    while (cursor <= end) {
      const op = ops[cursor++]!
      body.push(op)
      if (!op.startsWith('+')) {
        hunkOldCount += 1
        oldLine += 1
      }
      if (!op.startsWith('-')) {
        hunkNewCount += 1
        newLine += 1
      }
    }
    const oldHeader = `${hunkOldCount === 0 ? 0 : hunkOldStart},${hunkOldCount}`
    const newHeader = `${hunkNewCount === 0 ? 0 : hunkNewStart},${hunkNewCount}`
    chunks.push(`@@ -${oldHeader} +${newHeader} @@\n${body.join('\n')}\n`)
  }
  return chunks.join('')
}

/**
 * 构建精简上下文的统一 Diff 与增删行数统计，共享给所有 Chat Adapter（agy / codex / opencode / dsh / omo）。
 */
export function buildUnifiedDiff(
  path: string,
  oldText: string | null,
  newText: string,
  options: UnifiedDiffOptions = {},
): UnifiedDiffSummary {
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES
  const lineLimit = options.lineLimit ?? DEFAULT_LINE_LIMIT
  const maxPatchChars = options.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS
  const oldLines = oldText === null ? [] : splitDiffLines(oldText)
  const newLines = splitDiffLines(newText)
  const ops = computeLineDiffOps(oldLines, newLines, lineLimit)
  let added = 0
  let removed = 0
  for (const op of ops) {
    if (op.startsWith('+')) added += 1
    else if (op.startsWith('-')) removed += 1
  }
  const normalizedPrefix = path.startsWith('/') ? path : `/${path}`
  const header = `--- ${oldText === null && options.oldIsNewFile !== false ? '/dev/null' : `a${normalizedPrefix}`}\n+++ b${normalizedPrefix}\n`
  const hunks = formatUnifiedHunks(ops, contextLines)
  let patch = `${header}${hunks}`
  if (patch.length > maxPatchChars) {
    const slice = patch.slice(0, maxPatchChars)
    const cut = slice.lastIndexOf('\n')
    patch = cut > header.length ? slice.slice(0, cut + 1) : slice
  }
  return { path, added, removed, patch }
}
