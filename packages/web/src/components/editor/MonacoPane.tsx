import { useEffect, useRef, type ReactNode } from 'react'

import { useResolvedScheme } from '../../hooks/useScheme'
import { languageForPath, monaco, monacoThemeFor } from './monacoSetup'

export interface MonacoPaneProps {
  mode: 'editor' | 'diff'
  path: string
  value?: string
  original?: string
  modified?: string
  readOnly?: boolean
  renderSideBySide?: boolean
  active: boolean
  onChange?: (value: string) => void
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
  const changeRef = useRef(props.onChange)
  changeRef.current = props.onChange
  const scheme = useResolvedScheme()
  const theme = monacoThemeFor(scheme)
  const themeRef = useRef(theme)
  themeRef.current = theme

  const path = props.path
  const language = languageForPath(path)

  useEffect(() => {
    monaco.editor.setTheme(theme)
  }, [theme])

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    if (props.mode === 'diff') {
      const diff = monaco.editor.createDiffEditor(host, {
        ...EDITOR_OPTIONS,
        theme: themeRef.current,
        readOnly: true,
        renderSideBySide: props.renderSideBySide ?? true,
        originalEditable: false,
      })
      const original = monaco.editor.createModel(props.original ?? '', language)
      const modified = monaco.editor.createModel(props.modified ?? '', language)
      diff.setModel({ original, modified })
      diffRef.current = diff
      originalRef.current = original
      modifiedRef.current = modified
      return () => {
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
      theme: themeRef.current,
      value: props.value ?? '',
      language,
      readOnly: props.readOnly ?? false,
    })
    editorRef.current = editor
    const subscription = editor.onDidChangeModelContent(() => {
      changeRef.current?.(editor.getValue())
    })
    return () => {
      subscription.dispose()
      editor.dispose()
      editorRef.current = null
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
    const original = originalRef.current
    const modified = modifiedRef.current
    if (original !== null && original.getValue() !== (props.original ?? '')) {
      original.setValue(props.original ?? '')
    }
    if (modified !== null && modified.getValue() !== (props.modified ?? '')) {
      modified.setValue(props.modified ?? '')
    }
  }, [props.original, props.modified])

  useEffect(() => {
    diffRef.current?.updateOptions({ renderSideBySide: props.renderSideBySide ?? true })
  }, [props.renderSideBySide])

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
