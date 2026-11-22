export interface StarhiveMonacoTheme {
  base: 'vs' | 'vs-dark'
  inherit: boolean
  rules: Array<{ token: string; foreground?: string; fontStyle?: string }>
  colors: Record<string, string>
}

/**
 * Monaco `defineTheme` 的 `colors` 只接受 `#RGB` / `#RGBA` / `#RRGGBB` / `#RRGGBBAA`；
 * 传入 `rgba(...)` 会被 `Color.fromHex` 静默回落成纯红 `#FF0000`。
 * 这里的 Diff 配色采用柔和低饱和绿/玫瑰红半透明叠加，保证浅色与深色背景下代码语法高亮仍清晰护眼。
 */
export const STARHIVE_LIGHT_THEME: StarhiveMonacoTheme = {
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
    'diffEditor.insertedLineBackground': '#2da44e1f',
    'diffEditor.insertedTextBackground': '#2da44e3d',
    'diffEditor.removedLineBackground': '#cf222e1a',
    'diffEditor.removedTextBackground': '#cf222e36',
    'diffEditorGutter.insertedLineBackground': '#2da44e2b',
    'diffEditorGutter.removedLineBackground': '#cf222e24',
    'diffEditorOverview.insertedForeground': '#2da44e99',
    'diffEditorOverview.removedForeground': '#cf222e99',
    'diffEditor.diagonalFill': '#1f1f241c',
    'diffEditor.unchangedRegionBackground': '#f5f5f6',
    'diffEditor.unchangedRegionForeground': '#6c6c74',
  },
}

export const STARHIVE_DARK_THEME: StarhiveMonacoTheme = {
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
    'diffEditor.insertedLineBackground': '#2ea04322',
    'diffEditor.insertedTextBackground': '#2ea04340',
    'diffEditor.removedLineBackground': '#f851491f',
    'diffEditor.removedTextBackground': '#f851493b',
    'diffEditorGutter.insertedLineBackground': '#2ea04330',
    'diffEditorGutter.removedLineBackground': '#f851492e',
    'diffEditorOverview.insertedForeground': '#3fb95099',
    'diffEditorOverview.removedForeground': '#f8514999',
    'diffEditor.diagonalFill': '#6e768129',
    'diffEditor.unchangedRegionBackground': '#1f1f24',
    'diffEditor.unchangedRegionForeground': '#9a9aa4',
  },
}
