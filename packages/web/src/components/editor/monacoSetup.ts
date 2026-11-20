import * as monaco from 'monaco-editor/esm/vs/editor/editor.api'
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'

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

monaco.editor.defineTheme('starhive-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#1b1b1f',
    'editor.foreground': '#d9d9de',
    'editorLineNumber.foreground': '#6f6f7a',
    'editorLineNumber.activeForeground': '#b7b7c0',
    'editor.selectionBackground': '#3b3b55',
    'editor.inactiveSelectionBackground': '#2c2c3c',
    'editor.lineHighlightBackground': '#232329',
    'editorCursor.foreground': '#d9d9de',
    'editorWidget.background': '#232328',
    'editorWidget.border': '#3a3a44',
    'input.background': '#1f1f24',
    'diffEditor.insertedTextBackground': 'rgba(47, 154, 94, 0.16)',
    'diffEditor.removedTextBackground': 'rgba(179, 54, 44, 0.18)',
    'diffEditor.insertedLineBackground': 'rgba(47, 154, 94, 0.12)',
    'diffEditor.removedLineBackground': 'rgba(179, 54, 44, 0.14)',
  },
})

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
}

export function languageForPath(path: string): string {
  const name = path.split('/').pop() ?? path
  if (name === 'Dockerfile' || name.startsWith('Dockerfile.')) return 'dockerfile'
  if (name === 'Makefile') return 'makefile'
  const extension = name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined
  return extension === undefined ? 'plaintext' : (EXTENSIONS[extension] ?? 'plaintext')
}

export { monaco }
