import { clampMonacoDiffAlpha, toMonacoHex, toMonacoTokenHex } from './colorUtils'
import { DEFAULT_DARK_THEME_ID, DEFAULT_LIGHT_THEME_ID } from './presets'
import type {
  StarhiveMonacoRule,
  StarhiveMonacoTheme,
  StarhiveTheme,
  StarhiveXtermTheme,
} from './types'

/** 将主题完整映射到全局 CSS 变量集合，同步驱动界面、编辑器/Git 状态与代码块高亮。 */
export function themeToCssVars(theme: StarhiveTheme): Record<string, string> {
  const { surface, ink, border, interaction, semantic, git, diff, syntax } = theme.palette
  const vars: Record<string, string> = {
    '--bg': surface.bg,
    '--panel': surface.panel,
    '--card': surface.card,
    '--side': surface.side,
    '--text': ink.text,
    '--muted': ink.muted,
    '--faint': ink.faint,
    '--line': border.line,
    '--line-strong': border.lineStrong,
    '--bar': surface.bar,
    '--bar-tx': ink.barTx,
    '--hover': interaction.hover,
    '--sel': interaction.sel,
    '--focus-ring': interaction.focusRing,
    '--pri': interaction.pri,
    '--pri-hover': interaction.priHover,
    '--on-pri': ink.onPri,
    '--on-accent': ink.onAccent,
    '--run': semantic.run,
    '--subrun': semantic.subrun,
    '--automerge': semantic.automerge,
    '--ok': semantic.ok,
    '--okbg': semantic.okBg,
    '--okbd': semantic.okBd,
    '--warn': semantic.warn,
    '--warnbg': semantic.warnBg,
    '--warnbd': semantic.warnBd,
    '--warn-tx': semantic.warnTx,
    '--warn-dot': semantic.warnDot,
    '--err': semantic.err,
    '--errbg': semantic.errBg,
    '--errbd': semantic.errBd,
    '--err-dot': semantic.errDot,
    '--sub': surface.sub,
    '--anno': semantic.anno,
    '--annobd': semantic.annoBd,
    '--term': theme.palette.terminal.background,
    '--termtx': theme.palette.terminal.foreground,
    '--menu-bg': surface.menuBg,
    '--toast-bg': surface.toastBg,
    '--toast-tx': ink.toastTx,
    '--toast-btn-bd': border.toastBtnBd,
    '--scrim': surface.scrim,
    '--scrim-soft': surface.scrimSoft,
    '--ed-bg': theme.palette.terminal.background,
    '--ed-bar': surface.edBar,
    '--ed-subbar': surface.edSubbar,
    '--ed-line': border.edLine,
    '--ed-muted': ink.edMuted,
    '--tree-bg': surface.treeBg,
    '--diff-add-bg': diff.addBg,
    '--diff-add-tx': diff.addTx,
    '--diff-del-bg': diff.delBg,
    '--diff-del-tx': diff.delTx,
    '--git-modified': git.modified,
    '--git-added': git.added,
    '--git-untracked': git.untracked,
    '--git-deleted': git.deleted,
    '--git-conflict': git.conflict,
    '--git-ignored': git.ignored,
    '--chat-bg': surface.chatBg,
    '--chat-user': surface.chatUser,
    '--hl-keyword': syntax.keyword,
    '--hl-string': syntax.string,
    '--hl-comment': syntax.comment,
    '--hl-func': syntax.func,
    '--hl-number': syntax.number,
    '--hl-type': syntax.type,
    '--hl-attr': syntax.attr,
    '--hl-meta': syntax.meta,
    '--hl-tag': syntax.tag,
  }

  if (theme.tokens?.radius !== undefined) vars['--r'] = theme.tokens.radius
  if (theme.tokens?.shadow !== undefined) vars['--sh'] = theme.tokens.shadow
  if (theme.tokens?.fontMono !== undefined) vars['--mono'] = theme.tokens.fontMono

  if (theme.overrides?.cssVars !== undefined) {
    for (const [key, value] of Object.entries(theme.overrides.cssVars)) {
      vars[key] = value
    }
  }
  return vars
}

/** Monaco 主题名只允许 `[a-z0-9-]`。 */
export function monacoThemeIdFor(theme: StarhiveTheme): string {
  if (theme.meta.id === DEFAULT_LIGHT_THEME_ID) return 'starhive-light'
  if (theme.meta.id === DEFAULT_DARK_THEME_ID) return 'starhive-dark'
  const slug = theme.meta.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  return `starhive-ext-${slug}`
}

/** 转为 Monaco `defineTheme` 主题定义；强制所有色值为合法十六进制且 diff 背景保持低透明通道。 */
export function toMonacoTheme(theme: StarhiveTheme): StarhiveMonacoTheme {
  const { editor, diff, syntax, ink } = theme.palette
  const rules: StarhiveMonacoRule[] =
    syntax.monacoRules !== undefined
      ? syntax.monacoRules.map(rule => ({ ...rule }))
      : [
          { token: 'keyword', foreground: toMonacoTokenHex(syntax.keyword) },
          { token: 'string', foreground: toMonacoTokenHex(syntax.string) },
          { token: 'comment', foreground: toMonacoTokenHex(syntax.comment), fontStyle: 'italic' },
          { token: 'type', foreground: toMonacoTokenHex(syntax.type) },
          { token: 'function', foreground: toMonacoTokenHex(syntax.func) },
          { token: 'number', foreground: toMonacoTokenHex(syntax.number) },
        ]

  const colors: Record<string, string> = {
    'editor.background': toMonacoHex(editor.background, '#ffffff'),
    'editor.foreground': toMonacoHex(editor.foreground, '#1f1f24'),
    'editorLineNumber.foreground': toMonacoHex(editor.lineNumber, ink.faint),
    'editorLineNumber.activeForeground': toMonacoHex(editor.lineNumberActive, ink.text),
    'editor.selectionBackground': toMonacoHex(editor.selection, '#d8dbe6'),
    'editor.inactiveSelectionBackground': toMonacoHex(editor.inactiveSelection, '#e4e6ee'),
    'editor.lineHighlightBackground': toMonacoHex(editor.lineHighlight, '#f5f5f6'),
    'editorCursor.foreground': toMonacoHex(editor.cursor, ink.text),
    'editorWidget.background': toMonacoHex(editor.widgetBg, editor.background),
    'editorWidget.border': toMonacoHex(editor.widgetBorder, '#e2e2e6'),
    'input.background': toMonacoHex(editor.inputBg, editor.background),
    'diffEditor.insertedLineBackground': clampMonacoDiffAlpha(diff.monacoInsertedLine, '#2da44e1f'),
    'diffEditor.insertedTextBackground': clampMonacoDiffAlpha(diff.monacoInsertedText, '#2da44e3d'),
    'diffEditor.removedLineBackground': clampMonacoDiffAlpha(diff.monacoRemovedLine, '#cf222e1a'),
    'diffEditor.removedTextBackground': clampMonacoDiffAlpha(diff.monacoRemovedText, '#cf222e36'),
    'diffEditorGutter.insertedLineBackground': clampMonacoDiffAlpha(
      diff.monacoGutterInserted,
      '#2da44e2b',
    ),
    'diffEditorGutter.removedLineBackground': clampMonacoDiffAlpha(
      diff.monacoGutterRemoved,
      '#cf222e24',
    ),
    'diffEditorOverview.insertedForeground': toMonacoHex(diff.monacoOverviewInserted, '#2da44e99'),
    'diffEditorOverview.removedForeground': toMonacoHex(diff.monacoOverviewRemoved, '#cf222e99'),
    'diffEditor.diagonalFill': toMonacoHex(diff.monacoDiagonalFill, '#1f1f241c'),
    'diffEditor.unchangedRegionBackground': toMonacoHex(diff.monacoUnchangedBg, '#f5f5f6'),
    'diffEditor.unchangedRegionForeground': toMonacoHex(diff.monacoUnchangedFg, ink.muted),
  }

  if (theme.overrides?.monacoColors !== undefined) {
    for (const [key, value] of Object.entries(theme.overrides.monacoColors)) {
      colors[key] = toMonacoHex(value, colors[key] ?? editor.background)
    }
  }

  return {
    base: theme.meta.appearance === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules,
    colors,
  }
}

/** 转为 xterm 16 色与画布主题。 */
export function toXtermTheme(theme: StarhiveTheme): StarhiveXtermTheme {
  const { terminal } = theme.palette
  return {
    background: terminal.background,
    foreground: terminal.foreground,
    cursor: terminal.cursor,
    cursorAccent: terminal.cursorAccent,
    selectionBackground: terminal.selectionBackground,
    black: terminal.black,
    red: terminal.red,
    green: terminal.green,
    yellow: terminal.yellow,
    blue: terminal.blue,
    magenta: terminal.magenta,
    cyan: terminal.cyan,
    white: terminal.white,
    brightBlack: terminal.brightBlack,
    brightRed: terminal.brightRed,
    brightGreen: terminal.brightGreen,
    brightYellow: terminal.brightYellow,
    brightBlue: terminal.brightBlue,
    brightMagenta: terminal.brightMagenta,
    brightCyan: terminal.brightCyan,
    brightWhite: terminal.brightWhite,
  }
}
