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

monaco.editor.defineTheme('starhive-light', {
  base: 'vs',
  inherit: true,
  rules: [
    { token: 'keyword', foreground: '7b3fa8' },
    { token: 'string', foreground: '18703f' },
    { token: 'comment', foreground: '6c6c74', fontStyle: 'italic' },
    { token: 'type', foreground: '1f5fa8' },
    { token: 'function', foreground: '1f5fa8' },
    { token: 'number', foreground: '8a5a00' },
  ],
  colors: {
    'editor.background': '#ffffff',
    'editor.foreground': '#1f1f24',
    'editorLineNumber.foreground': '#74747c',
    'editorLineNumber.activeForeground': '#3a3a40',
    'editor.selectionBackground': '#d8dbe6',
    'editor.inactiveSelectionBackground': '#e4e6ee',
    'editor.lineHighlightBackground': '#f5f5f6',
    'editorCursor.foreground': '#3a3a40',
    'editorWidget.background': '#ffffff',
    'editorWidget.border': '#e2e2e6',
    'input.background': '#ffffff',
    'diffEditor.insertedTextBackground': '#9ccc2c40',
    'diffEditor.insertedLineBackground': '#9bb95526',
    'diffEditor.removedTextBackground': '#ff000033',
    'diffEditor.removedLineBackground': '#ff00001a',
    'diffEditorGutter.insertedLineBackground': '#9bb95533',
    'diffEditorGutter.removedLineBackground': '#ff000024',
    'diffEditorOverview.insertedForeground': '#2ea04399',
    'diffEditorOverview.removedForeground': '#f8514999',
    'diffEditor.diagonalFill': '#22222224',
  },
})

monaco.editor.defineTheme('starhive-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [{ token: 'comment', foreground: '8c8c98', fontStyle: 'italic' }],
  colors: {
    'editor.background': '#1b1b1f',
    'editor.foreground': '#d9d9de',
    'editorLineNumber.foreground': '#84848f',
    'editorLineNumber.activeForeground': '#b7b7c0',
    'editor.selectionBackground': '#3b3b55',
    'editor.inactiveSelectionBackground': '#2c2c3c',
    'editor.lineHighlightBackground': '#232329',
    'editorCursor.foreground': '#d9d9de',
    'editorWidget.background': '#232328',
    'editorWidget.border': '#3a3a44',
    'input.background': '#1f1f24',
    'diffEditor.insertedTextBackground': '#9ccc2c33',
    'diffEditor.insertedLineBackground': '#9bb95524',
    'diffEditor.removedTextBackground': '#ff000033',
    'diffEditor.removedLineBackground': '#ff000022',
    'diffEditorGutter.insertedLineBackground': '#9bb9552e',
    'diffEditorGutter.removedLineBackground': '#ff000029',
    'diffEditorOverview.insertedForeground': '#2ea04399',
    'diffEditorOverview.removedForeground': '#f8514999',
    'diffEditor.diagonalFill': '#cccccc29',
  },
})

export function monacoThemeFor(scheme: 'light' | 'dark'): 'starhive-light' | 'starhive-dark' {
  return scheme === 'dark' ? 'starhive-dark' : 'starhive-light'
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
}

export function languageForPath(path: string): string {
  const name = path.split('/').pop() ?? path
  if (name === 'Dockerfile' || name.startsWith('Dockerfile.')) return 'dockerfile'
  if (name === 'Makefile') return 'makefile'
  const extension = name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined
  return extension === undefined ? 'plaintext' : (EXTENSIONS[extension] ?? 'plaintext')
}

export { monaco }
