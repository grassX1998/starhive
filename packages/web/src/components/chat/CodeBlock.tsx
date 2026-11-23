import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import go from 'highlight.js/lib/languages/go'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import markdown from 'highlight.js/lib/languages/markdown'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

// Monaco 已经很大，这里只引入编辑器外的轻量高亮：core + 对话里常见语言。
// 语言别名（ts / sh / html / yml …）由 highlight.js 在注册时一并登记。
for (const [name, language] of [
  ['bash', bash],
  ['c', c],
  ['cpp', cpp],
  ['csharp', csharp],
  ['css', css],
  ['diff', diff],
  ['go', go],
  ['javascript', javascript],
  ['json', json],
  ['markdown', markdown],
  ['python', python],
  ['rust', rust],
  ['sql', sql],
  ['typescript', typescript],
  ['xml', xml],
  ['yaml', yaml],
] as const) {
  hljs.registerLanguage(name, language)
}

const LANGUAGE_LABELS: Record<string, string> = {
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hh: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  cs: 'csharp',
  csharp: 'csharp',
  'c#': 'csharp',
  css: 'css',
  diff: 'diff',
  go: 'go',
  html: 'html',
  js: 'js',
  javascript: 'js',
  json: 'json',
  jsx: 'jsx',
  markdown: 'markdown',
  md: 'markdown',
  py: 'python',
  python: 'python',
  rs: 'rust',
  rust: 'rust',
  sql: 'sql',
  ts: 'ts',
  tsx: 'tsx',
  typescript: 'ts',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
}

const HIGHLIGHT_ALIASES: Record<string, string> = {
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  hh: 'cpp',
  hxx: 'cpp',
}

type CopyState = 'idle' | 'copied' | 'failed'

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 回退到下面的失败态；不弹窗、不中断渲染。
  }
  return false
}

/** 带语言标签与一键复制的代码块；高亮输出由 highlight.js 转义后写入。 */
export function CodeBlock({ code, language }: { code: string; language?: string }): ReactNode {
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const timer = useRef<number | undefined>(undefined)

  useEffect(
    () => () => {
      if (timer.current !== undefined) window.clearTimeout(timer.current)
    },
    [],
  )

  const normalized = language?.trim().toLowerCase() ?? ''
  const highlightLang = HIGHLIGHT_ALIASES[normalized] ?? normalized
  const label = normalized === '' ? CHAT_UI.codePlain : (LANGUAGE_LABELS[normalized] ?? normalized)
  // 围栏代码的 Markdown 值通常带一个结尾换行；显示与复制都去掉，避免空行。
  const body = code.endsWith('\n') ? code.slice(0, -1) : code
  const html = useMemo(() => {
    if (highlightLang === '' || !hljs.getLanguage(highlightLang)) return null
    try {
      return hljs.highlight(body, { language: highlightLang, ignoreIllegals: true }).value
    } catch {
      return null
    }
  }, [body, highlightLang])

  async function onCopy(): Promise<void> {
    const ok = await copyText(body)
    setCopyState(ok ? 'copied' : 'failed')
    if (timer.current !== undefined) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopyState('idle'), 1500)
  }

  const copyLabel =
    copyState === 'copied' ? CHAT_UI.codeCopied : copyState === 'failed' ? CHAT_UI.codeCopyFailed : CHAT_UI.codeCopy

  return (
    <div className="ccode">
      <div className="ccode-h">
        <span className="ccode-lang">{label}</span>
        <span className="ccode-grow" />
        <button
          type="button"
          className={`btn sm ccode-copy${copyState === 'copied' ? ' ok' : ''}`}
          onClick={() => void onCopy()}
        >
          <Icon name="copy" />
          {copyLabel}
        </button>
      </div>
      {html === null ? (
        <pre>
          <code>{body}</code>
        </pre>
      ) : (
        <pre>
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        </pre>
      )}
    </div>
  )
}
