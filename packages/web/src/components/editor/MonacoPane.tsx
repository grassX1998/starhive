import { useEffect, useRef, type ReactNode } from 'react'

import { useActiveTheme } from '../../hooks/useScheme'
import { applyMonacoTheme, ensureMonacoTheme, languageForPath, monaco, monacoThemeFor } from './monacoSetup'

export interface MonacoSelection {
  startLine: number
  endLine: number
  text: string
}

export interface MonacoPaneProps {
  mode: 'editor' | 'diff'
  path: string
  value?: string
  original?: string
  modified?: string
  readOnly?: boolean
  renderSideBySide?: boolean
  /** 跳转到指定行号（如 `file://...#L42`）。 */
  revealLine?: { line: number; seq: number }
  /** Diff 模式下递增触发自动滚动到第一处改动。 */
  revealFirstDiffSeq?: number
  active: boolean
  onChange?: (value: string) => void
  /** 代码选区变化；没有选区（或 diff 画布）时传 null。 */
  onSelectionChange?: (selection: MonacoSelection | null) => void
}

/** 将 Diff 视图滚动并定位到第一处改动行（纯删除在文件开头时安全钳制到第 1 行）。 */
export function revealFirstDiffChange(
  diff: monaco.editor.IStandaloneDiffEditor,
  change: monaco.editor.ILineChange,
): void {
  const modified = diff.getModifiedEditor()
  const model = modified.getModel()
  if (model === null) return
  const maxLine = Math.max(1, model.getLineCount())
  const line = Math.min(maxLine, Math.max(1, change.modifiedStartLineNumber))
  modified.setPosition({ lineNumber: line, column: 1 })
  modified.revealLineInCenter(line)
}

const EDITOR_OPTIONS = {
  fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  fontSize: 13,
  lineHeight: 20,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  automaticLayout: true,
  renderWhitespace: 'selection' as const,
  tabSize: 2,
  wordWrap: 'off' as const,
  padding: { top: 8, bottom: 8 },
  smoothScrolling: true,
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
}

/**
 * Monaco 的薄封装：编辑器与 Diff 两种画布。
 * 通过 React.lazy 加载，首屏不把整包语言资源算进主 chunk。
 */
export default function MonacoPane(props: MonacoPaneProps): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const diffRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const originalRef = useRef<monaco.editor.ITextModel | null>(null)
  const modifiedRef = useRef<monaco.editor.ITextModel | null>(null)
  const pendingRevealDiffRef = useRef(false)
  const lastRevealDiffSeqRef = useRef<number | undefined>(undefined)
  const changeRef = useRef(props.onChange)
  changeRef.current = props.onChange
  const selectionRef = useRef(props.onSelectionChange)
  selectionRef.current = props.onSelectionChange
  const activeTheme = useActiveTheme()
  const activeThemeRef = useRef(activeTheme)
  activeThemeRef.current = activeTheme

  const path = props.path
  const language = languageForPath(path)

  useEffect(() => {
    if (typeof applyMonacoTheme === 'function') {
      applyMonacoTheme(activeTheme)
    } else {
      monaco.editor.setTheme(monacoThemeFor(activeTheme.meta.appearance))
    }
  }, [activeTheme])

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const initialThemeId =
      typeof ensureMonacoTheme === 'function'
        ? ensureMonacoTheme(activeThemeRef.current)
        : monacoThemeFor(activeThemeRef.current.meta.appearance)
    if (props.mode === 'diff') {
      let disposed = false
      const diff = monaco.editor.createDiffEditor(host, {
        ...EDITOR_OPTIONS,
        theme: initialThemeId,
        readOnly: true,
        renderSideBySide: props.renderSideBySide ?? true,
        originalEditable: false,
      })
      const original = monaco.editor.createModel(props.original ?? '', language)
      const modified = monaco.editor.createModel(props.modified ?? '', language)
      pendingRevealDiffRef.current = true
      lastRevealDiffSeqRef.current = props.revealFirstDiffSeq
      const tryRevealFirst = (): void => {
        if (disposed || !pendingRevealDiffRef.current) return
        const lineChanges = diff.getLineChanges()
        if (lineChanges === null) return
        pendingRevealDiffRef.current = false
        const first = lineChanges[0]
        if (first !== undefined) revealFirstDiffChange(diff, first)
      }
      const diffSubscription = diff.onDidUpdateDiff(tryRevealFirst)
      diff.setModel({ original, modified })
      tryRevealFirst()
      diffRef.current = diff
      originalRef.current = original
      modifiedRef.current = modified
      return () => {
        disposed = true
        pendingRevealDiffRef.current = false
        diffSubscription.dispose()
        diff.dispose()
        original.dispose()
        modified.dispose()
        diffRef.current = null
        originalRef.current = null
        modifiedRef.current = null
      }
    }
    const editor = monaco.editor.create(host, {
      ...EDITOR_OPTIONS,
      theme: initialThemeId,
      value: props.value ?? '',
      language,
      readOnly: props.readOnly ?? false,
    })
    editorRef.current = editor
    const subscription = editor.onDidChangeModelContent(() => {
      changeRef.current?.(editor.getValue())
    })
    const selectionSubscription = editor.onDidChangeCursorSelection(() => {
      const model = editor.getModel()
      const selection = editor.getSelection()
      if (model === null || selection === null || selection.isEmpty()) {
        selectionRef.current?.(null)
        return
      }
      selectionRef.current?.({
        startLine: selection.startLineNumber,
        endLine: selection.endLineNumber,
        text: model.getValueInRange(selection),
      })
    })
    return () => {
      subscription.dispose()
      selectionSubscription.dispose()
      editor.dispose()
      editorRef.current = null
      selectionRef.current?.(null)
    }
    // 模式和 path 在同一个文档实例内不会变化；父组件用 key 保证实例边界。
  }, [props.mode, path])

  useEffect(() => {
    const editor = editorRef.current
    if (editor === null) return
    if (editor.getValue() !== (props.value ?? '')) editor.setValue(props.value ?? '')
  }, [props.value])

  useEffect(() => {
    const editor = editorRef.current
    const model = editor?.getModel()
    if (model !== null && model !== undefined) monaco.editor.setModelLanguage(model, language)
  }, [language])

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: props.readOnly ?? false })
  }, [props.readOnly])

  useEffect(() => {
    const diff = diffRef.current
    const original = originalRef.current
    const modified = modifiedRef.current
    if (diff === null) return
    const revealRequested =
      props.revealFirstDiffSeq !== undefined &&
      props.revealFirstDiffSeq !== lastRevealDiffSeqRef.current
    if (revealRequested) {
      lastRevealDiffSeqRef.current = props.revealFirstDiffSeq
    }
    let contentChanged = false
    if (original !== null && original.getValue() !== (props.original ?? '')) {
      contentChanged = true
      if (revealRequested) pendingRevealDiffRef.current = true
      original.setValue(props.original ?? '')
    }
    if (modified !== null && modified.getValue() !== (props.modified ?? '')) {
      contentChanged = true
      if (revealRequested) pendingRevealDiffRef.current = true
      modified.setValue(props.modified ?? '')
    }
    if (revealRequested && !contentChanged) {
      const lineChanges = diff.getLineChanges()
      if (lineChanges === null) {
        pendingRevealDiffRef.current = true
      } else {
        pendingRevealDiffRef.current = false
        const first = lineChanges[0]
        if (first !== undefined) revealFirstDiffChange(diff, first)
      }
    }
  }, [props.original, props.modified, props.revealFirstDiffSeq])

  useEffect(() => {
    diffRef.current?.updateOptions({ renderSideBySide: props.renderSideBySide ?? true })
  }, [props.renderSideBySide])

  useEffect(() => {
    const editor = editorRef.current
    const target = props.revealLine
    if (editor === null || target === undefined) return
    editor.revealLineInCenter(target.line)
    editor.setPosition({ lineNumber: target.line, column: 1 })
  }, [props.revealLine])

  useEffect(() => {
    if (!props.active) return
    const timer = setTimeout(() => {
      editorRef.current?.layout()
      diffRef.current?.layout()
    }, 0)
    return () => clearTimeout(timer)
  }, [props.active])

  return <div ref={hostRef} className="monaco-host" />
}
