import { useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../conn/UiConnection'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileDiffFileItem {
  path: string
  kind: string
}

export interface MobileDiffSheetProps {
  open: boolean
  deviceId: string
  projectPath: string
  connection: UiConnection | null
  onClose: () => void
}

function kindShort(kind: string): string {
  switch (kind) {
    case 'added':
    case 'untracked':
      return 'A'
    case 'deleted':
      return 'D'
    case 'renamed':
      return 'R'
    case 'conflicted':
      return '!'
    default:
      return 'M'
  }
}

function fileBasename(rawPath: string): string {
  return rawPath.split(/[\\/]/).filter(Boolean).pop() ?? rawPath
}

/**
 * 标准 LCS 动态规划 Unified Diff 生成器（零 Monaco 依赖，支持插入/删除行精准对齐，带 3 行上下文）。
 */
export function computeSimpleUnifiedDiff(beforeText: string, afterText: string): string {
  const before = beforeText === '' ? [] : beforeText.split('\n')
  const after = afterText === '' ? [] : afterText.split('\n')
  const maxLines = 400
  const a = before.slice(0, maxLines)
  const b = after.slice(0, maxLines)
  const n = a.length
  const m = b.length

  const dp = new Int32Array((n + 1) * (m + 1))
  const stride = m + 1
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * stride + j] =
        a[i] === b[j]
          ? dp[(i + 1) * stride + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!)
    }
  }

  type Op = { kind: ' ' | '-' | '+'; line: string }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i]! })
      i += 1
      j += 1
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
      ops.push({ kind: '-', line: a[i]! })
      i += 1
    } else {
      ops.push({ kind: '+', line: b[j]! })
      j += 1
    }
  }
  while (i < n) ops.push({ kind: '-', line: a[i++]! })
  while (j < m) ops.push({ kind: '+', line: b[j++]! })

  const changedIdx: number[] = []
  ops.forEach((op, idx) => {
    if (op.kind !== ' ') changedIdx.push(idx)
  })
  if (changedIdx.length === 0) return '（文件内容与 HEAD 一致）'

  const context = 3
  const ranges: Array<[number, number]> = []
  for (const idx of changedIdx) {
    const start = Math.max(0, idx - context)
    const end = Math.min(ops.length - 1, idx + context)
    const prev = ranges[ranges.length - 1]
    if (prev !== undefined && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end)
    } else {
      ranges.push([start, end])
    }
  }

  const out: string[] = []
  for (const [start, end] of ranges) {
    let oldStart = 1
    let newStart = 1
    for (let k = 0; k < start; k += 1) {
      if (ops[k]!.kind !== '+') oldStart += 1
      if (ops[k]!.kind !== '-') newStart += 1
    }
    let oldCount = 0
    let newCount = 0
    for (let k = start; k <= end; k += 1) {
      if (ops[k]!.kind !== '+') oldCount += 1
      if (ops[k]!.kind !== '-') newCount += 1
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let k = start; k <= end; k += 1) {
      out.push(`${ops[k]!.kind}${ops[k]!.line}`)
    }
  }
  if (before.length > maxLines || after.length > maxLines) {
    out.push('... (已截断超出 400 行的尾部内容)')
  }
  return out.join('\n')
}

function joinRemotePath(root: string, rel: string): string {
  const isWin = /^[a-zA-Z]:\\/.test(root) || root.includes('\\')
  const sep = isWin ? '\\' : '/'
  const cleanRoot = root.replace(/[\\/]+$/, '')
  const cleanRel = rel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
  return `${cleanRoot}${sep}${cleanRel}`
}

/**
 * 移动端轻量变更审阅抽屉（竖屏 Unified Diff + 只读全文切换，严禁引入 monaco-editor）。
 */
export function MobileDiffSheet(props: MobileDiffSheetProps): ReactNode {
  const [files, setFiles] = useState<MobileDiffFileItem[]>([])
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'diff' | 'file'>('diff')
  const [diffText, setDiffText] = useState('')
  const [fullText, setFullText] = useState('')
  const [loading, setLoading] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)

  const selectedFile = files.find(f => f.path === selectedPath) ?? null

  useEffect(() => {
    if (!props.open || props.connection === null) return
    let active = true
    setLoading(true)
    setErrorText(null)
    void props.connection
      .gitStatus(props.deviceId, props.projectPath)
      .then(res => {
        if (!active) return
        const list: MobileDiffFileItem[] = res.changes.map(c => ({
          path: c.path,
          kind: c.kind,
        }))
        setFiles(list)
        setSelectedPath(current =>
          current && list.some(item => item.path === current) ? current : (list[0]?.path ?? null),
        )
      })
      .catch(err => {
        if (active) setErrorText(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [props.connection, props.deviceId, props.open, props.projectPath])

  useEffect(() => {
    if (!props.open || props.connection === null || selectedPath === null) {
      setDiffText('')
      setFullText('')
      setFileError(null)
      return
    }
    let active = true
    setFileError(null)
    const fullRemote = joinRemotePath(props.projectPath, selectedPath)
    const isAdded = selectedFile?.kind === 'added' || selectedFile?.kind === 'untracked'
    const isDeleted = selectedFile?.kind === 'deleted'

    const basePromise = isAdded
      ? Promise.resolve('')
      : props.connection.gitDiffBase(props.deviceId, props.projectPath, selectedPath, 'HEAD')
    const currentPromise = isDeleted
      ? Promise.resolve('')
      : props.connection.readFile(props.deviceId, fullRemote).then(r => r.content)

    void Promise.all([basePromise, currentPromise])
      .then(([baseContent, currentContent]) => {
        if (!active) return
        setFullText(currentContent)
        setDiffText(computeSimpleUnifiedDiff(baseContent, currentContent))
      })
      .catch(err => {
        if (!active) return
        setFileError(err instanceof Error ? err.message : String(err))
        setDiffText('')
        setFullText('')
      })
    return () => {
      active = false
    }
  }, [props.connection, props.deviceId, props.open, props.projectPath, selectedFile?.kind, selectedPath])

  return (
    <MobileBottomSheet open={props.open} title={`变更文件 (${files.length})`} onClose={props.onClose}>
      {loading ? <div className="muted small">正在读取 Git 变更…</div> : null}
      {errorText !== null ? (
        <div className="mark-err small" role="alert">
          {errorText}
        </div>
      ) : null}
      {!loading && errorText === null && files.length === 0 ? (
        <div className="muted small">工作区当前干净，无未提交变更。</div>
      ) : null}
      {files.length > 0 ? (
        <>
          <div className="m-chips" role="tablist" aria-label="变更文件列表">
            {files.map(file => (
              <button
                key={file.path}
                type="button"
                role="tab"
                aria-selected={selectedPath === file.path}
                className={`m-chip${selectedPath === file.path ? ' active' : ''}`}
                onClick={() => setSelectedPath(file.path)}
              >
                <code>{kindShort(file.kind)}</code>
                <span>{fileBasename(file.path)}</span>
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <button
              type="button"
              className={`m-chip${viewMode === 'diff' ? ' active' : ''}`}
              onClick={() => setViewMode('diff')}
            >
              Unified Diff
            </button>
            <button
              type="button"
              className={`m-chip${viewMode === 'file' ? ' active' : ''}`}
              onClick={() => setViewMode('file')}
            >
              只读全文
            </button>
          </div>
          {fileError !== null ? (
            <div className="mark-err small" role="alert">
              读取文件差异失败：{fileError}
            </div>
          ) : viewMode === 'diff' ? (
            <pre className="m-diff-pre" data-testid="mobile-unified-diff">
              {diffText.split('\n').map((line, index) => {
                const cls =
                  line.startsWith('+') && !line.startsWith('+++')
                    ? 'm-diff-add'
                    : line.startsWith('-') && !line.startsWith('---')
                      ? 'm-diff-del'
                      : line.startsWith('@@')
                        ? 'm-diff-hunk'
                        : undefined
                return (
                  <span key={index} className={cls}>
                    {line}
                    {'\n'}
                  </span>
                )
              })}
            </pre>
          ) : (
            <pre className="m-diff-pre" data-testid="mobile-readonly-file">
              {fullText || '（文件为空或已删除）'}
            </pre>
          )}
        </>
      ) : null}
    </MobileBottomSheet>
  )
}
