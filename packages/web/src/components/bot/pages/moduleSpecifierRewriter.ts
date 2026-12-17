import type { BotUiBundleFile } from '@starhive/protocol'

export const BOT_PAGE_IMPORT_PREFIX = '@bot-page/'

const MODULE_EXT_RE = /\.(?:m?js|json)$/i
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'of', 'await', 'yield', 'else', 'do', 'export', 'default',
])
const REGEX_PRECEDING_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
])

interface StringSpan {
  start: number
  end: number
  quote: string
  value: string
  nextIdx: number
}

export function resolveBundleRelative(baseDir: string, rawRef: string): string | null {
  const clean = rawRef.split(/[?#]/, 1)[0]?.trim() ?? ''
  if (clean.length === 0 || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//')) {
    return null
  }
  const parts = clean.startsWith('/')
    ? clean.slice(1).split('/')
    : [...(baseDir.length > 0 ? baseDir.split('/') : []), ...clean.split('/')]
  const stack: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length === 0) return null
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  return stack.join('/')
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function skipWsAndComments(code: string, start: number): number {
  let i = start
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < len && code[i] !== '\n' && code[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i = Math.min(len, i + 2)
      continue
    }
    break
  }
  return i
}

function readStringLiteral(code: string, start: number, allowPlainTemplate: boolean): StringSpan | null {
  const quote = code[start]
  if (quote !== "'" && quote !== '"' && !(allowPlainTemplate && quote === '`')) return null
  let i = start + 1
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (quote === '`' && ch === '$' && code[i + 1] === '{') {
      return null
    }
    if (ch === quote) {
      return { start, end: i + 1, quote, value: code.slice(start + 1, i), nextIdx: i + 1 }
    }
    i += 1
  }
  return null
}

function skipRegexLiteral(code: string, start: number): number {
  let i = start + 1
  const len = code.length
  let inClass = false
  while (i < len) {
    const ch = code[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      i += 1
      while (i < len && isIdentStart(code[i]!)) i += 1
      return i
    } else if (ch === '\n' || ch === '\r') {
      return start + 1
    }
    i += 1
  }
  return len
}

function skipTemplateSegment(code: string, start: number, templateBraceDepths: number[]): number {
  let i = start
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return i + 1
    if (ch === '$' && code[i + 1] === '{') {
      templateBraceDepths.push(0)
      return i + 2
    }
    i += 1
  }
  return len
}

function canPrecedeRegex(prevToken: string): boolean {
  if (prevToken === '') return true
  if (REGEX_PRECEDING_KEYWORDS.has(prevToken)) return true
  if (REGEX_PRECEDING_PUNCT.has(prevToken)) return true
  return false
}

function rewriteSpecifierValue(
  rawSpec: string,
  currentDir: string,
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
): string | null {
  if (!rawSpec.startsWith('./') && !rawSpec.startsWith('../') && !rawSpec.startsWith('/')) {
    return null
  }
  const resolved = resolveBundleRelative(currentDir, rawSpec)
  if (resolved === null || !MODULE_EXT_RE.test(resolved)) return null
  if (!filesByPath.has(resolved)) return null
  return `${BOT_PAGE_IMPORT_PREFIX}${resolved}`
}

function scanFromSpecifier(code: string, start: number, isExport: boolean): StringSpan | null {
  let i = skipWsAndComments(code, start)
  const len = code.length
  if (isExport) {
    const ch = code[i]
    if (ch !== '*' && ch !== '{') return null
  }
  let braceDepth = 0
  let parenDepth = 0
  while (i < len) {
    i = skipWsAndComments(code, i)
    if (i >= len) return null
    const ch = code[i]!
    if (ch === ';') return null
    if (ch === '{') { braceDepth += 1; i += 1; continue }
    if (ch === '}') {
      if (braceDepth === 0) return null
      braceDepth -= 1
      i += 1
      continue
    }
    if (ch === '(') { parenDepth += 1; i += 1; continue }
    if (ch === ')') {
      if (parenDepth === 0) return null
      parenDepth -= 1
      i += 1
      continue
    }
    if (ch === "'" || ch === '"') {
      const str = readStringLiteral(code, i, false)
      if (str === null) return null
      i = str.nextIdx
      continue
    }
    if (isIdentStart(ch)) {
      const idStart = i
      i += 1
      while (i < len && isIdentPart(code[i]!)) i += 1
      const ident = code.slice(idStart, i)
      if (braceDepth === 0 && parenDepth === 0 && ident === 'from') {
        const specStart = skipWsAndComments(code, i)
        return readStringLiteral(code, specStart, false)
      }
      continue
    }
    i += 1
  }
  return null
}

/**
 * 词法级改写 JS/ESM 源码中的本地相对/根相对模块 specifier 为虚拟 bare specifier（`@bot-page/<path>`），
 * 正确跳过注释、字符串、正则字面量与模板字符串（同时扫描 `${...}` 插值内的动态 `import()`）。
 */
export function rewriteJsModuleSpecifiers(
  code: string,
  currentDir: string,
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
): string {
  const edits: Array<{ start: number; end: number; replacement: string }> = []
  const templateBraceDepths: number[] = []
  const len = code.length
  let i = 0
  let prevToken = ''

  const tryRecordEdit = (span: StringSpan | null): number | null => {
    if (span === null) return null
    const rewritten = rewriteSpecifierValue(span.value, currentDir, filesByPath)
    if (rewritten !== null) {
      edits.push({ start: span.start, end: span.end, replacement: `${span.quote}${rewritten}${span.quote}` })
    }
    return span.nextIdx
  }

  while (i < len) {
    const ch = code[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < len && code[i] !== '\n' && code[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i = Math.min(len, i + 2)
      continue
    }
    if (ch === "'" || ch === '"') {
      const span = readStringLiteral(code, i, false)
      i = span ? span.nextIdx : len
      prevToken = 'str'
      continue
    }
    if (ch === '`') {
      i = skipTemplateSegment(code, i + 1, templateBraceDepths)
      prevToken = 'tpl'
      continue
    }
    if (ch === '/' && canPrecedeRegex(prevToken)) {
      i = skipRegexLiteral(code, i)
      prevToken = 'regex'
      continue
    }
    if (ch === '{') {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1
      }
      prevToken = '{'
      i += 1
      continue
    }
    if (ch === '}') {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]!
        if (top === 0) {
          templateBraceDepths.pop()
          i = skipTemplateSegment(code, i + 1, templateBraceDepths)
          prevToken = 'tpl'
          continue
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1
      }
      prevToken = '}'
      i += 1
      continue
    }
    if (isIdentStart(ch)) {
      const idStart = i
      i += 1
      while (i < len && isIdentPart(code[i]!)) i += 1
      const ident = code.slice(idStart, i)

      if ((ident === 'import' || ident === 'export') && prevToken !== '.') {
        const after = skipWsAndComments(code, i)
        if (ident === 'import') {
          if (code[after] === "'" || code[after] === '"') {
            const next = tryRecordEdit(readStringLiteral(code, after, false))
            if (next !== null) { i = next; prevToken = 'str'; continue }
          } else if (code[after] === '(') {
            const argStart = skipWsAndComments(code, after + 1)
            const span = readStringLiteral(code, argStart, true)
            if (span !== null) {
              const afterArg = skipWsAndComments(code, span.nextIdx)
              if (code[afterArg] === ')' || code[afterArg] === ',') {
                tryRecordEdit(span)
                i = span.nextIdx
                prevToken = 'str'
                continue
              }
            }
          } else if (code[after] !== '.') {
            const span = scanFromSpecifier(code, after, false)
            const next = tryRecordEdit(span)
            if (next !== null) { i = next; prevToken = 'str'; continue }
          }
        } else {
          const span = scanFromSpecifier(code, after, true)
          const next = tryRecordEdit(span)
          if (next !== null) { i = next; prevToken = 'str'; continue }
        }
      }
      prevToken = ident
      continue
    }
    if (ch === '+' && code[i + 1] === '+') { prevToken = '++'; i += 2; continue }
    if (ch === '-' && code[i + 1] === '-') { prevToken = '--'; i += 2; continue }
    prevToken = ch
    i += 1
  }

  if (edits.length === 0) return code
  let out = ''
  let cursor = 0
  for (const edit of edits) {
    out += code.slice(cursor, edit.start) + edit.replacement
    cursor = edit.end
  }
  return out + code.slice(cursor)
}
