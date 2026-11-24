import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

type HljsCore = typeof import('highlight.js/lib/core').default
type LanguageFn = import('highlight.js').LanguageFn
type LanguageModule = { default: LanguageFn }

const LANGUAGE_LOADERS: Record<string, () => Promise<LanguageModule>> = {
  bash: () => import('highlight.js/lib/languages/bash'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  css: () => import('highlight.js/lib/languages/css'),
  diff: () => import('highlight.js/lib/languages/diff'),
  go: () => import('highlight.js/lib/languages/go'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  json: () => import('highlight.js/lib/languages/json'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  python: () => import('highlight.js/lib/languages/python'),
  rust: () => import('highlight.js/lib/languages/rust'),
  sql: () => import('highlight.js/lib/languages/sql'),
  typescript: () => import('highlight.js/lib/languages/typescript'),
  xml: () => import('highlight.js/lib/languages/xml'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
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
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  h: 'c',
  cc: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hh: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  html: 'xml',
  js: 'javascript',
  jsx: 'javascript',
  md: 'markdown',
  py: 'python',
  rs: 'rust',
  ts: 'typescript',
  tsx: 'typescript',
  yml: 'yaml',
}

let cachedCore: HljsCore | null = null
let corePromise: Promise<HljsCore> | null = null
const registeredLanguages = new Set<string>()
const languagePromises = new Map<string, Promise<boolean>>()

function loadCore(): Promise<HljsCore> {
  if (cachedCore !== null) return Promise.resolve(cachedCore)
  corePromise ??= import('highlight.js/lib/core').then(module => {
    cachedCore = module.default
    return cachedCore
  })
  return corePromise
}

function ensureHighlightLanguage(language: string): Promise<boolean> {
  if (cachedCore !== null && registeredLanguages.has(language)) {
    return Promise.resolve(true)
  }
  const loader = LANGUAGE_LOADERS[language]
  if (loader === undefined) return Promise.resolve(false)
  const existing = languagePromises.get(language)
  if (existing !== undefined) return existing
  const promise = Promise.all([loadCore(), loader()])
    .then(([core, mod]) => {
      if (!registeredLanguages.has(language)) {
        core.registerLanguage(language, mod.default)
        registeredLanguages.add(language)
      }
      return true
    })
    .catch(() => {
      languagePromises.delete(language)
      return false
    })
  languagePromises.set(language, promise)
  return promise
}

function highlightWithCache(body: string, language: string): string | null {
  if (language === '' || cachedCore === null || !registeredLanguages.has(language)) {
    return null
  }
  try {
    return cachedCore.highlight(body, { language, ignoreIllegals: true }).value
  } catch {
    return null
  }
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

/** 带语言标签与一键复制的代码块；core 与具体语言语法按需动态分块加载，未加载完前先显示纯文本。 */
export function CodeBlock({ code, language }: { code: string; language?: string }): ReactNode {
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const [asyncHighlight, setAsyncHighlight] = useState<{ key: string; html: string } | null>(null)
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
  const cacheKey = `${highlightLang}\0${body}`
  const syncHtml = useMemo(() => highlightWithCache(body, highlightLang), [body, highlightLang])

  useEffect(() => {
    if (highlightLang === '' || !(highlightLang in LANGUAGE_LOADERS) || syncHtml !== null) {
      return
    }
    let alive = true
    void ensureHighlightLanguage(highlightLang).then(ready => {
      if (!alive || !ready) return
      const rendered = highlightWithCache(body, highlightLang)
      if (rendered !== null) setAsyncHighlight({ key: cacheKey, html: rendered })
    })
    return () => {
      alive = false
    }
  }, [body, cacheKey, highlightLang, syncHtml])

  const html = syncHtml ?? (asyncHighlight?.key === cacheKey ? asyncHighlight.html : null)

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
