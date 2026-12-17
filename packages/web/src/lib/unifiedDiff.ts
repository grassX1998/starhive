export type UnifiedDiffKind = 'add' | 'del' | 'meta' | 'same'

export interface UnifiedDiffLine {
  kind: UnifiedDiffKind
  /** 原始行（保留 `+`/`-`/空格 前缀）。 */
  raw: string
  /** 去掉 diff 符号前缀后的内容行。 */
  text: string
}

export function parseUnifiedDiff(patch: string): UnifiedDiffLine[] {
  return patch.split('\n').map(line => {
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

function normalizeDiffPath(raw: string): string {
  return raw.replace(/^[ab]\//, '').replace(/^\.?\//, '').trim()
}

/** 从多文件 unified diff 中提取指定相对路径的单文件 diff 段落。 */
export function extractFileUnifiedPatch(fullPatch: string, filePath: string): string {
  if (fullPatch.trim().length === 0) return ''
  const target = normalizeDiffPath(filePath)
  const lines = fullPatch.split('\n')
  const sections: string[][] = []
  let current: string[] | null = null
  for (const line of lines) {
    if (line.startsWith('diff --git ') || (line.startsWith('--- ') && (current === null || !current[current.length - 1]?.startsWith('diff --git ')))) {
      if (current !== null && current.length > 0) sections.push(current)
      current = [line]
    } else if (current !== null) {
      current.push(line)
    }
  }
  if (current !== null && current.length > 0) sections.push(current)
  for (const sec of sections) {
    const plusLine = sec.find(l => l.startsWith('+++ '))
    const minusLine = sec.find(l => l.startsWith('--- '))
    const plusPath = plusLine !== undefined ? normalizeDiffPath(plusLine.slice(4)) : ''
    const minusPath = minusLine !== undefined ? normalizeDiffPath(minusLine.slice(4)) : ''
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
  if (filePatch.trim().length === 0) return modifiedContent
  const patchLines = filePatch.split('\n')
  if (status === 'deleted') {
    const removed: string[] = []
    for (const l of patchLines) {
      if (l.startsWith('---') || l.startsWith('+++') || l.startsWith('@@') || l.startsWith('diff ')) continue
      if (l.startsWith('-')) removed.push(l.slice(1))
      else if (l.startsWith(' ')) removed.push(l.slice(1))
    }
    return removed.join('\n')
  }
  const modLines = modifiedContent === '' ? [] : modifiedContent.split('\n')
  const out: string[] = []
  let modIdx = 0
  let i = 0
  let appliedAny = false
  while (i < patchLines.length) {
    const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(patchLines[i] ?? '')
    if (m === null) {
      i += 1
      continue
    }
    appliedAny = true
    const newStart = Math.max(0, Number(m[3]) - 1)
    while (modIdx < newStart && modIdx < modLines.length) {
      out.push(modLines[modIdx]!)
      modIdx += 1
    }
    i += 1
    while (i < patchLines.length && !patchLines[i]!.startsWith('@@') && !patchLines[i]!.startsWith('diff ')) {
      const l = patchLines[i]!
      if (l.startsWith(' ')) {
        out.push(l.slice(1))
        modIdx += 1
      } else if (l.startsWith('-')) {
        out.push(l.slice(1))
      } else if (l.startsWith('+')) {
        modIdx += 1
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
