import type { ITheme } from '@xterm/xterm'

/** 外观明暗档位。 */
export type ThemeAppearance = 'light' | 'dark'

/** 天体图标主题：精密星盘（线性天文仪）与星曜微光（双色发光体）。 */
export type IconThemeId = 'orbital' | 'luminous'

export interface StarhiveThemeMeta {
  id: string
  name: string
  appearance: ThemeAppearance
  author?: string
  version?: string
  description?: string
  builtin?: boolean
}

export interface StarhiveMonacoRule {
  token: string
  foreground?: string
  fontStyle?: string
}

export interface StarhiveThemePalette {
  surface: {
    bg: string
    panel: string
    card: string
    side: string
    bar: string
    sub: string
    edBar: string
    edSubbar: string
    treeBg: string
    chatBg: string
    chatUser: string
    menuBg: string
    toastBg: string
    scrim: string
    scrimSoft: string
  }
  ink: {
    text: string
    muted: string
    faint: string
    barTx: string
    onPri: string
    edMuted: string
    toastTx: string
    onAccent: string
  }
  border: {
    line: string
    lineStrong: string
    edLine: string
    toastBtnBd: string
  }
  interaction: {
    hover: string
    sel: string
    focusRing: string
    pri: string
    priHover: string
  }
  semantic: {
    run: string
    subrun: string
    automerge: string
    ok: string
    okBg: string
    okBd: string
    warn: string
    warnBg: string
    warnBd: string
    warnTx: string
    warnDot: string
    err: string
    errBg: string
    errBd: string
    errDot: string
    anno: string
    annoBd: string
  }
  git: {
    modified: string
    added: string
    untracked: string
    deleted: string
    conflict: string
    ignored: string
  }
  diff: {
    addBg: string
    addTx: string
    delBg: string
    delTx: string
    monacoInsertedLine: string
    monacoInsertedText: string
    monacoRemovedLine: string
    monacoRemovedText: string
    monacoGutterInserted: string
    monacoGutterRemoved: string
    monacoOverviewInserted: string
    monacoOverviewRemoved: string
    monacoDiagonalFill: string
    monacoUnchangedBg: string
    monacoUnchangedFg: string
  }
  syntax: {
    keyword: string
    string: string
    comment: string
    func: string
    number: string
    type: string
    attr: string
    meta: string
    tag: string
    monacoRules?: StarhiveMonacoRule[]
  }
  editor: {
    background: string
    foreground: string
    lineNumber: string
    lineNumberActive: string
    selection: string
    inactiveSelection: string
    lineHighlight: string
    cursor: string
    widgetBg: string
    widgetBorder: string
    inputBg: string
  }
  terminal: {
    background: string
    foreground: string
    cursor: string
    cursorAccent: string
    selectionBackground: string
    black: string
    red: string
    green: string
    yellow: string
    blue: string
    magenta: string
    cyan: string
    white: string
    brightBlack: string
    brightRed: string
    brightGreen: string
    brightYellow: string
    brightBlue: string
    brightMagenta: string
    brightCyan: string
    brightWhite: string
  }
}

export interface StarhiveThemeTokens {
  radius?: string
  shadow?: string
  fontMono?: string
}

export interface StarhiveThemeOverrides {
  cssVars?: Record<string, string>
  monacoColors?: Record<string, string>
}

export interface StarhiveTheme {
  schemaVersion: 1
  meta: StarhiveThemeMeta
  palette: StarhiveThemePalette
  tokens?: StarhiveThemeTokens
  overrides?: StarhiveThemeOverrides
}

export interface ThemeSelection {
  lightThemeId: string
  darkThemeId: string
}

export type ThemeValidationResult =
  | { ok: true; theme: StarhiveTheme }
  | { ok: false; errors: string[] }

export interface StarhiveMonacoTheme {
  base: 'vs' | 'vs-dark'
  inherit: boolean
  rules: StarhiveMonacoRule[]
  colors: Record<string, string>
}

export type StarhiveXtermTheme = ITheme
