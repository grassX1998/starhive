import { clampMonacoDiffAlpha, toMonacoHex } from './colorUtils'
import { BUILTIN_THEME_IDS, STARHIVE_DARK, STARHIVE_LIGHT } from './presets'
import type {
  StarhiveMonacoRule,
  StarhiveTheme,
  StarhiveThemePalette,
  ThemeAppearance,
  ThemeValidationResult,
} from './types'

const SAFE_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/
const SAFE_CSS_VAR_RE = /^--[a-z0-9-]+$/i
const UNSAFE_VALUE_RE = /[;{}]|\b(?:url|expression)\s*\(|@import\b/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeCssValue(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 240) return false
  return !UNSAFE_VALUE_RE.test(trimmed)
}

function mergeGroup<T extends Record<string, string>>(
  base: T,
  rawGroup: unknown,
  groupName: string,
  errors: string[],
): T {
  if (rawGroup === undefined) return { ...base }
  if (!isRecord(rawGroup)) {
    errors.push(`palette.${groupName} 必须是对象。`)
    return { ...base }
  }
  const result: Record<string, string> = { ...base }
  for (const key of Object.keys(base)) {
    const candidate = rawGroup[key]
    if (candidate === undefined) continue
    if (typeof candidate !== 'string' || !isSafeCssValue(candidate)) {
      errors.push(`palette.${groupName}.${key} 取值无效或不安全。`)
      continue
    }
    result[key] = candidate.trim()
  }
  return result as T
}

function mergeSyntax(
  base: StarhiveThemePalette['syntax'],
  rawSyntax: unknown,
  errors: string[],
): StarhiveThemePalette['syntax'] {
  if (rawSyntax === undefined) {
    return {
      ...base,
      ...(base.monacoRules === undefined ? {} : { monacoRules: base.monacoRules.map(r => ({ ...r })) }),
    }
  }
  if (!isRecord(rawSyntax)) {
    errors.push('palette.syntax 必须是对象。')
    return {
      ...base,
      ...(base.monacoRules === undefined ? {} : { monacoRules: base.monacoRules.map(r => ({ ...r })) }),
    }
  }
  const stringKeys = ['keyword', 'string', 'comment', 'func', 'number', 'type', 'attr', 'meta', 'tag'] as const
  const result: StarhiveThemePalette['syntax'] = {
    keyword: base.keyword,
    string: base.string,
    comment: base.comment,
    func: base.func,
    number: base.number,
    type: base.type,
    attr: base.attr,
    meta: base.meta,
    tag: base.tag,
  }
  for (const key of stringKeys) {
    const candidate = rawSyntax[key]
    if (candidate === undefined) continue
    if (typeof candidate !== 'string' || !isSafeCssValue(candidate)) {
      errors.push(`palette.syntax.${key} 取值无效或不安全。`)
      continue
    }
    result[key] = candidate.trim()
  }
  if (rawSyntax.monacoRules !== undefined) {
    if (!Array.isArray(rawSyntax.monacoRules)) {
      errors.push('palette.syntax.monacoRules 必须是数组。')
    } else {
      const rules: StarhiveMonacoRule[] = []
      for (let i = 0; i < rawSyntax.monacoRules.length; i += 1) {
        const entry = rawSyntax.monacoRules[i]
        if (!isRecord(entry) || typeof entry.token !== 'string' || entry.token.trim() === '') {
          errors.push(`palette.syntax.monacoRules[${i}] 缺少有效的 token 字段。`)
          continue
        }
        const rule: StarhiveMonacoRule = { token: entry.token.trim() }
        if (entry.foreground !== undefined) {
          if (typeof entry.foreground !== 'string' || !/^[0-9a-fA-F]{6}$/.test(entry.foreground.trim())) {
            errors.push(`palette.syntax.monacoRules[${i}].foreground 必须是 6 位十六进制值。`)
            continue
          }
          rule.foreground = entry.foreground.trim().toLowerCase()
        }
        if (entry.fontStyle !== undefined) {
          if (typeof entry.fontStyle !== 'string' || !isSafeCssValue(entry.fontStyle)) {
            errors.push(`palette.syntax.monacoRules[${i}].fontStyle 取值无效。`)
            continue
          }
          rule.fontStyle = entry.fontStyle.trim()
        }
        rules.push(rule)
      }
      result.monacoRules = rules
    }
  } else if (base.monacoRules !== undefined) {
    result.monacoRules = base.monacoRules.map(r => ({ ...r }))
  }
  return result
}

export interface ValidateThemeOptions {
  /** 内部加载预设或测试校验内置主题时可放行内置 ID。 */
  allowBuiltinId?: boolean
}

/**
 * 校验并规范化外部/自定义 JSON 主题：
 * - 允许只填写部分色板字段，缺失部分按 `meta.appearance` 自动继承内置浅色/深色默认值；
 * - 拒绝危险 CSS 值与非法 Monaco 色值，保证不会把界面或编辑器渲染坏。
 */
export function validateAndNormalizeTheme(
  input: unknown,
  options: ValidateThemeOptions = {},
): ThemeValidationResult {
  let raw: unknown = input
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed === '') {
      return { ok: false, errors: ['请输入主题 JSON 内容。'] }
    }
    try {
      raw = JSON.parse(trimmed)
    } catch {
      return { ok: false, errors: ['JSON 格式有误，请检查括号、引号或逗号。'] }
    }
  }

  if (!isRecord(raw)) {
    return { ok: false, errors: ['主题配置根节点必须是 JSON 对象。'] }
  }

  const errors: string[] = []

  const schemaVersion = raw.schemaVersion ?? 1
  if (schemaVersion !== 1) {
    errors.push('不支持的主题格式版本，仅支持 schemaVersion: 1。')
  }

  const rawMeta = raw.meta
  let id = ''
  let name = ''
  let appearance: ThemeAppearance = 'light'
  let author: string | undefined
  let version: string | undefined
  let description: string | undefined

  if (!isRecord(rawMeta)) {
    errors.push('缺少 meta 对象。')
  } else {
    if (typeof rawMeta.id !== 'string' || !SAFE_ID_RE.test(rawMeta.id.trim())) {
      errors.push('meta.id 必须是 1-64 位小写字母、数字、连字符或下划线，且以字母/数字开头。')
    } else {
      id = rawMeta.id.trim()
      if (options.allowBuiltinId !== true && BUILTIN_THEME_IDS.has(id)) {
        errors.push(`主题标识「${id}」为内置保留名，请更换其他标识后导入。`)
      }
    }

    if (typeof rawMeta.name !== 'string' || rawMeta.name.trim().length === 0 || rawMeta.name.trim().length > 64) {
      errors.push('meta.name 必须是 1-64 个字符的主题名称。')
    } else {
      name = rawMeta.name.trim()
    }

    if (rawMeta.appearance !== 'light' && rawMeta.appearance !== 'dark') {
      errors.push('meta.appearance 必须是 "light" 或 "dark"。')
    } else {
      appearance = rawMeta.appearance
    }

    if (typeof rawMeta.author === 'string' && rawMeta.author.trim() !== '') {
      author = rawMeta.author.trim().slice(0, 80)
    }
    if (typeof rawMeta.version === 'string' && rawMeta.version.trim() !== '') {
      version = rawMeta.version.trim().slice(0, 32)
    }
    if (typeof rawMeta.description === 'string' && rawMeta.description.trim() !== '') {
      description = rawMeta.description.trim().slice(0, 200)
    }
  }

  const base = appearance === 'dark' ? STARHIVE_DARK : STARHIVE_LIGHT
  const rawPalette = raw.palette
  if (rawPalette !== undefined && !isRecord(rawPalette)) {
    errors.push('palette 必须是对象。')
  }
  const paletteSource = isRecord(rawPalette) ? rawPalette : {}

  const diffMerged = mergeGroup(base.palette.diff, paletteSource.diff, 'diff', errors)
  diffMerged.monacoInsertedLine = clampMonacoDiffAlpha(
    diffMerged.monacoInsertedLine,
    base.palette.diff.monacoInsertedLine,
  )
  diffMerged.monacoInsertedText = clampMonacoDiffAlpha(
    diffMerged.monacoInsertedText,
    base.palette.diff.monacoInsertedText,
  )
  diffMerged.monacoRemovedLine = clampMonacoDiffAlpha(
    diffMerged.monacoRemovedLine,
    base.palette.diff.monacoRemovedLine,
  )
  diffMerged.monacoRemovedText = clampMonacoDiffAlpha(
    diffMerged.monacoRemovedText,
    base.palette.diff.monacoRemovedText,
  )
  diffMerged.monacoGutterInserted = clampMonacoDiffAlpha(
    diffMerged.monacoGutterInserted,
    base.palette.diff.monacoGutterInserted,
  )
  diffMerged.monacoGutterRemoved = clampMonacoDiffAlpha(
    diffMerged.monacoGutterRemoved,
    base.palette.diff.monacoGutterRemoved,
  )

  const palette: StarhiveThemePalette = {
    surface: mergeGroup(base.palette.surface, paletteSource.surface, 'surface', errors),
    ink: mergeGroup(base.palette.ink, paletteSource.ink, 'ink', errors),
    border: mergeGroup(base.palette.border, paletteSource.border, 'border', errors),
    interaction: mergeGroup(base.palette.interaction, paletteSource.interaction, 'interaction', errors),
    semantic: mergeGroup(base.palette.semantic, paletteSource.semantic, 'semantic', errors),
    git: mergeGroup(base.palette.git, paletteSource.git, 'git', errors),
    diff: diffMerged,
    syntax: mergeSyntax(base.palette.syntax, paletteSource.syntax, errors),
    editor: mergeGroup(base.palette.editor, paletteSource.editor, 'editor', errors),
    terminal: mergeGroup(base.palette.terminal, paletteSource.terminal, 'terminal', errors),
  }

  let tokens = base.tokens === undefined ? undefined : { ...base.tokens }
  if (raw.tokens !== undefined) {
    if (!isRecord(raw.tokens)) {
      errors.push('tokens 必须是对象。')
    } else {
      const nextTokens: NonNullable<StarhiveTheme['tokens']> = { ...tokens }
      for (const key of ['radius', 'shadow', 'fontMono'] as const) {
        const val = raw.tokens[key]
        if (val === undefined) continue
        if (typeof val !== 'string' || !isSafeCssValue(val)) {
          errors.push(`tokens.${key} 取值无效或不安全。`)
          continue
        }
        nextTokens[key] = val.trim()
      }
      tokens = nextTokens
    }
  }

  let overrides: StarhiveTheme['overrides']
  if (raw.overrides !== undefined) {
    if (!isRecord(raw.overrides)) {
      errors.push('overrides 必须是对象。')
    } else {
      const nextOverrides: NonNullable<StarhiveTheme['overrides']> = {}
      if (raw.overrides.cssVars !== undefined) {
        if (!isRecord(raw.overrides.cssVars)) {
          errors.push('overrides.cssVars 必须是键值对对象。')
        } else {
          const cssVars: Record<string, string> = {}
          for (const [key, val] of Object.entries(raw.overrides.cssVars)) {
            if (!SAFE_CSS_VAR_RE.test(key)) {
              errors.push(`overrides.cssVars 键名「${key}」必须以 -- 开头。`)
              continue
            }
            if (typeof val !== 'string' || !isSafeCssValue(val)) {
              errors.push(`overrides.cssVars["${key}"] 取值无效或不安全。`)
              continue
            }
            cssVars[key] = val.trim()
          }
          if (Object.keys(cssVars).length > 0) nextOverrides.cssVars = cssVars
        }
      }
      if (raw.overrides.monacoColors !== undefined) {
        if (!isRecord(raw.overrides.monacoColors)) {
          errors.push('overrides.monacoColors 必须是键值对对象。')
        } else {
          const monacoColors: Record<string, string> = {}
          for (const [key, val] of Object.entries(raw.overrides.monacoColors)) {
            if (key.trim() === '' || typeof val !== 'string') {
              errors.push(`overrides.monacoColors["${key}"] 取值无效。`)
              continue
            }
            monacoColors[key.trim()] = toMonacoHex(val, palette.editor.background)
          }
          if (Object.keys(monacoColors).length > 0) nextOverrides.monacoColors = monacoColors
        }
      }
      if (nextOverrides.cssVars !== undefined || nextOverrides.monacoColors !== undefined) {
        overrides = nextOverrides
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  const theme: StarhiveTheme = {
    schemaVersion: 1,
    meta: {
      id,
      name,
      appearance,
      builtin: options.allowBuiltinId === true && BUILTIN_THEME_IDS.has(id),
      ...(author === undefined ? {} : { author }),
      ...(version === undefined ? {} : { version }),
      ...(description === undefined ? {} : { description }),
    },
    palette,
    ...(tokens === undefined ? {} : { tokens }),
    ...(overrides === undefined ? {} : { overrides }),
  }

  return { ok: true, theme }
}
