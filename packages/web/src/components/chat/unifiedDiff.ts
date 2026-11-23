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
