import * as monaco from 'monaco-editor/esm/vs/editor/editor.api'
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'

// 注册 codicon 字体，确保 Diff 行号旁 +/-、折叠箭头与查找栏图标正常渲染而非缺字方块。
import 'monaco-editor/esm/vs/features/codicon/register'

// 按需注册常用语言：只带语法高亮，不引入 TS/JSON 的完整语言服务 worker 体积。
import 'monaco-editor/esm/vs/languages/definitions/typescript/register'
import 'monaco-editor/esm/vs/languages/definitions/javascript/register'
import 'monaco-editor/esm/vs/languages/definitions/css/register'
import 'monaco-editor/esm/vs/languages/definitions/html/register'
import 'monaco-editor/esm/vs/languages/definitions/markdown/register'
import 'monaco-editor/esm/vs/languages/definitions/python/register'
import 'monaco-editor/esm/vs/languages/definitions/rust/register'
import 'monaco-editor/esm/vs/languages/definitions/go/register'
import 'monaco-editor/esm/vs/languages/definitions/shell/register'
import 'monaco-editor/esm/vs/languages/definitions/yaml/register'
import 'monaco-editor/esm/vs/languages/definitions/cpp/register'
import 'monaco-editor/esm/vs/languages/definitions/csharp/register'

import {
  monacoThemeIdFor,
  toMonacoTheme,
  type StarhiveTheme,
} from '../../theme'
import { STARHIVE_DARK_THEME, STARHIVE_LIGHT_THEME } from './monacoThemes'

interface MonacoEnvironmentLike {
  getWorker: (moduleId: string, label: string) => Worker
}

// Vite `?worker` 与页面同源打包，生产环境无外链 CDN 依赖。
const environment = self as unknown as { MonacoEnvironment?: MonacoEnvironmentLike }
environment.MonacoEnvironment = {
  getWorker: () => new editorWorker(),
}

// JSON 只需要高亮，不引入完整的 JSON 语言服务与额外 worker（省下约 1.6 MB）。
monaco.languages.register({ id: 'json', extensions: ['.json', '.jsonc'] })
monaco.languages.setMonarchTokensProvider('json', {
  tokenizer: {
    root: [
      [/\s+/, ''],
      [/\/\/.*$/, 'comment'],
      [/\/\*/, 'comment', '@comment'],
      [/"/, 'string', '@string'],
      [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'number'],
      [/\b(?:true|false|null)\b/, 'keyword'],
      [/[{}[\],:]/, 'delimiter'],
    ],
    string: [
      [/"/, 'string', '@pop'],
      [/\\./, 'string.escape'],
      [/[^\\"]+/, 'string'],
    ],
    comment: [
      [/\*\//, 'comment', '@pop'],
      [/./, 'comment'],
    ],
  },
})
monaco.languages.setLanguageConfiguration('json', {
  brackets: [
    ['{', '}'],
    ['[', ']'],
  ],
  autoClosingPairs: [
    { open: '{', close: '}' },
    { open: '[', close: ']' },
    { open: '"', close: '"' },
  ],
})

monaco.editor.defineTheme('starhive-light', STARHIVE_LIGHT_THEME)
monaco.editor.defineTheme('starhive-dark', STARHIVE_DARK_THEME)

const definedThemeSignatures = new Map<string, string>([
  ['starhive-light', JSON.stringify(STARHIVE_LIGHT_THEME)],
  ['starhive-dark', JSON.stringify(STARHIVE_DARK_THEME)],
])

export function monacoThemeFor(scheme: 'light' | 'dark'): 'starhive-light' | 'starhive-dark' {
  return scheme === 'dark' ? 'starhive-dark' : 'starhive-light'
}

export function ensureMonacoTheme(theme: StarhiveTheme): string {
  const id = monacoThemeIdFor(theme)
  const monacoTheme = toMonacoTheme(theme)
  const signature = JSON.stringify(monacoTheme)
  if (definedThemeSignatures.get(id) !== signature) {
    if (typeof monaco.editor.defineTheme === 'function') {
      monaco.editor.defineTheme(id, monacoTheme)
    }
    definedThemeSignatures.set(id, signature)
  }
  return id
}

export function applyMonacoTheme(theme: StarhiveTheme): string {
  const id = ensureMonacoTheme(theme)
  monaco.editor.setTheme(id)
  return id
}

const EXTENSIONS: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  md: 'markdown',
  markdown: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  c: 'cpp',
  h: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hh: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  'h++': 'cpp',
  inl: 'cpp',
  ipp: 'cpp',
  cs: 'csharp',
  csx: 'csharp',
}

export function languageForPath(path: string): string {
  const name = path.split('/').pop() ?? path
  if (name === 'Dockerfile' || name.startsWith('Dockerfile.')) return 'dockerfile'
  if (name === 'Makefile') return 'makefile'
  const extension = name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined
  return extension === undefined ? 'plaintext' : (EXTENSIONS[extension] ?? 'plaintext')
}

export { monaco }
