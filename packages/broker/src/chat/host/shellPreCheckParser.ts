import { basename } from 'node:path'

export interface ShellWord {
  readonly raw: string
  readonly value: string
  readonly quoteKind: 'none' | 'single' | 'double' | 'mixed'
}

export interface ShellRedirect {
  readonly op: string
  readonly target?: string
  readonly isWrite: boolean
  readonly isNullOrFdDup: boolean
}

export interface ShellStage {
  readonly command: string
  readonly rawCommand: string
  readonly args: readonly string[]
  readonly words: readonly ShellWord[]
  readonly envAssignments: readonly string[]
  readonly redirects: readonly ShellRedirect[]
  readonly usedPrivilegeWrapper: boolean
  readonly xargsStage?: ShellStage
}

export interface ShellPipeline {
  readonly stages: readonly ShellStage[]
  readonly background: boolean
}

export interface ParsedShellCommand {
  readonly pipelines: readonly ShellPipeline[]
  readonly embeddedCommands: readonly string[]
  readonly hasDynamicExpansion: boolean
  readonly hasSubshell: boolean
  readonly hasOpaqueEval: boolean
  readonly hasRemoteSubshellExec: boolean
}

type RawToken =
  | { kind: 'word'; word: ShellWord }
  | { kind: 'op'; op: string }
  | { kind: 'redirect'; op: string; fdDup?: string }

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish'])
const TRANSPARENT_WRAPPERS = new Set(['env', 'command', 'nohup', 'time', 'nice', 'stdbuf', 'timeout'])
const PRIVILEGE_WRAPPERS = new Set(['sudo', 'doas', 'pkexec'])
const DOWNLOADER_COMMANDS = new Set(['curl', 'wget', 'fetch', 'http', 'xh'])
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r'
}

function readBalancedParen(input: string, openIndex: number): { inner: string; nextIndex: number } {
  let depth = 1
  let i = openIndex + 1
  let inSingle = false
  let inDouble = false
  while (i < input.length && depth > 0) {
    const ch = input[i]!
    if (inSingle) {
      if (ch === "'") inSingle = false
      i += 1
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      i += 2
      continue
    }
    if (inDouble) {
      if (ch === '"') inDouble = false
      i += 1
      continue
    }
    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return { inner: input.slice(openIndex + 1, i), nextIndex: i + 1 }
    }
    i += 1
  }
  return { inner: input.slice(openIndex + 1), nextIndex: input.length }
}

function readBacktick(input: string, openIndex: number): { inner: string; nextIndex: number } {
  let inner = ''
  let i = openIndex + 1
  while (i < input.length) {
    const ch = input[i]!
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!
      if (next === '`' || next === '\\' || next === '$') {
        inner += next
        i += 2
        continue
      }
    }
    if (ch === '`') return { inner, nextIndex: i + 1 }
    inner += ch
    i += 1
  }
  return { inner, nextIndex: input.length }
}

function readRedirectOp(input: string, start: number): { op: string; end: number; fdDup?: string } | null {
  let pos = start
  let fd = ''
  if (
    (input[pos] === '0' || input[pos] === '1' || input[pos] === '2') &&
    (input[pos + 1] === '>' || input[pos + 1] === '<')
  ) {
    fd = input[pos]!
    pos += 1
  }
  const three = input.slice(pos, pos + 3)
  if (three === '<<<' || three === '&>>') return { op: fd + three, end: pos + 3 }
  const two = input.slice(pos, pos + 2)
  if (two === '>>' || two === '>|' || two === '&>' || two === '<<') return { op: fd + two, end: pos + 2 }
  if (two === '>&' || two === '<&') {
    let dupEnd = pos + 2
    while (dupEnd < input.length && /[0-9-]/.test(input[dupEnd]!)) dupEnd += 1
    const fdDup = input.slice(pos + 2, dupEnd)
    return { op: fd + two, end: dupEnd, ...(fdDup.length > 0 ? { fdDup } : {}) }
  }
  const one = input[pos]
  return one === '>' || one === '<' ? { op: fd + one, end: pos + 1 } : null
}

function tokenizeShell(input: string): {
  tokens: RawToken[]
  embeddedCommands: string[]
  hasDynamicExpansion: boolean
} {
  const tokens: RawToken[] = []
  const embeddedCommands: string[] = []
  let hasDynamicExpansion = false
  let i = 0
  const n = input.length

  while (i < n) {
    const ch = input[i]!
    if (isWhitespace(ch)) {
      i += 1
      continue
    }
    if (ch === '\n') {
      tokens.push({ kind: 'op', op: '\n' })
      i += 1
      continue
    }
    if (ch === '#') {
      while (i < n && input[i] !== '\n') i += 1
      continue
    }
    if ((ch === '<' || ch === '>') && input[i + 1] === '(') {
      const { inner, nextIndex } = readBalancedParen(input, i + 1)
      const raw = input.slice(i, nextIndex)
      if (inner.trim().length > 0) embeddedCommands.push(inner.trim())
      hasDynamicExpansion = true
      tokens.push({ kind: 'word', word: { raw, value: raw, quoteKind: 'none' } })
      i = nextIndex
      continue
    }
    const two = input.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '|&' || two === ';;') {
      tokens.push({ kind: 'op', op: two })
      i += 2
      continue
    }
    if (ch === '|' || ch === ';' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'op', op: ch })
      i += 1
      continue
    }
    if (ch === '&' && input[i + 1] !== '>') {
      tokens.push({ kind: 'op', op: '&' })
      i += 1
      continue
    }
    const redir = readRedirectOp(input, i)
    if (redir !== null) {
      tokens.push({ kind: 'redirect', op: redir.op, ...(redir.fdDup !== undefined ? { fdDup: redir.fdDup } : {}) })
      i = redir.end
      continue
    }

    const wordStart = i
    let value = ''
    let sawSingle = false
    let sawDouble = false
    let sawUnquoted = false

    while (i < n) {
      const c = input[i]!
      if (isWhitespace(c) || c === '\n' || c === '|' || c === ';' || c === '&' || c === '(' || c === ')') break
      if ((c === '>' || c === '<') && input[i + 1] !== '(') break
      if (c === "'") {
        sawSingle = true
        i += 1
        while (i < n && input[i] !== "'") {
          value += input[i]!
          i += 1
        }
        if (i < n && input[i] === "'") i += 1
        continue
      }
      if (c === '$' && input[i + 1] === "'") {
        sawSingle = true
        i += 2
        while (i < n && input[i] !== "'") {
          if (input[i] === '\\' && i + 1 < n) {
            value += input[i + 1]!
            i += 2
          } else {
            value += input[i]!
            i += 1
          }
        }
        if (i < n && input[i] === "'") i += 1
        continue
      }
      if (c === '"') {
        sawDouble = true
        i += 1
        while (i < n && input[i] !== '"') {
          const dc = input[i]!
          if (dc === '\\' && i + 1 < n) {
            const next = input[i + 1]!
            if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
              value += next
              i += 2
              continue
            }
          }
          if (dc === '$' && input[i + 1] === '(') {
            const { inner, nextIndex } = readBalancedParen(input, i + 1)
            if (inner.trim().length > 0) embeddedCommands.push(inner.trim())
            hasDynamicExpansion = true
            value += input.slice(i, nextIndex)
            i = nextIndex
            continue
          }
          if (dc === '`') {
            const { inner, nextIndex } = readBacktick(input, i)
            if (inner.trim().length > 0) embeddedCommands.push(inner.trim())
            hasDynamicExpansion = true
            value += input.slice(i, nextIndex)
            i = nextIndex
            continue
          }
          value += dc
          i += 1
        }
        if (i < n && input[i] === '"') i += 1
        continue
      }
      if (c === '\\' && i + 1 < n) {
        sawUnquoted = true
        if (input[i + 1] !== '\n') value += input[i + 1]!
        i += 2
        continue
      }
      if (c === '$' && input[i + 1] === '(') {
        sawUnquoted = true
        const { inner, nextIndex } = readBalancedParen(input, i + 1)
        if (inner.trim().length > 0) embeddedCommands.push(inner.trim())
        hasDynamicExpansion = true
        value += input.slice(i, nextIndex)
        i = nextIndex
        continue
      }
      if (c === '`') {
        sawUnquoted = true
        const { inner, nextIndex } = readBacktick(input, i)
        if (inner.trim().length > 0) embeddedCommands.push(inner.trim())
        hasDynamicExpansion = true
        value += input.slice(i, nextIndex)
        i = nextIndex
        continue
      }
      sawUnquoted = true
      value += c
      i += 1
    }

    const raw = input.slice(wordStart, i)
    const quoteKind: ShellWord['quoteKind'] =
      sawSingle && !sawDouble && !sawUnquoted
        ? 'single'
        : sawDouble && !sawSingle && !sawUnquoted
          ? 'double'
          : !sawSingle && !sawDouble
            ? 'none'
            : 'mixed'
    tokens.push({ kind: 'word', word: { raw, value, quoteKind } })
  }

  return { tokens, embeddedCommands, hasDynamicExpansion }
}

function normalizeCommandName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/')).toLowerCase()
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

function unwrapStageWords(
  words: readonly ShellWord[],
): { startIndex: number; usedPrivilegeWrapper: boolean; envAssignments: string[] } {
  const envAssignments: string[] = []
  let idx = 0
  let usedPrivilegeWrapper = false

  while (idx < words.length) {
    const word = words[idx]!
    if (word.quoteKind === 'none' && ENV_ASSIGN_RE.test(word.value)) {
      envAssignments.push(word.value)
      idx += 1
      continue
    }
    const cmd = normalizeCommandName(word.value)
    if (PRIVILEGE_WRAPPERS.has(cmd)) {
      usedPrivilegeWrapper = true
      idx += 1
      while (idx < words.length && words[idx]!.value.startsWith('-')) {
        const flag = words[idx]!.value
        idx += 1
        if (flag === '--') break
        if ((flag === '-u' || flag === '-g' || flag === '-h' || flag === '-p' || flag === '-C' || flag === '-T') && idx < words.length) {
          idx += 1
        }
      }
      continue
    }
    if (TRANSPARENT_WRAPPERS.has(cmd)) {
      const savedIdx = idx
      const savedEnvCount = envAssignments.length
      idx += 1
      if (cmd === 'timeout') {
        while (idx < words.length && words[idx]!.value.startsWith('-')) {
          const flag = words[idx]!.value
          idx += 1
          if (flag === '--') break
          if ((flag === '-k' || flag === '-s') && idx < words.length) idx += 1
        }
        if (idx < words.length) idx += 1
      } else {
        while (idx < words.length) {
          const cur = words[idx]!.value
          if (cur === '--') {
            idx += 1
            break
          }
          if (cmd === 'env' && ENV_ASSIGN_RE.test(cur)) {
            envAssignments.push(cur)
            idx += 1
            continue
          }
          if (cur.startsWith('-')) {
            idx += 1
            if (
              ((cmd === 'nice' && cur === '-n') ||
                (cmd === 'env' && (cur === '-u' || cur === '-C' || cur === '-S')) ||
                (cmd === 'stdbuf' && (cur === '-i' || cur === '-o' || cur === '-e'))) &&
              idx < words.length
            ) {
              idx += 1
            }
            continue
          }
          break
        }
      }
      if (idx >= words.length) {
        idx = savedIdx
        envAssignments.length = savedEnvCount
        break
      }
      continue
    }
    break
  }

  return { startIndex: idx, usedPrivilegeWrapper, envAssignments }
}

function buildXargsSubStage(args: readonly ShellWord[]): ShellStage | undefined {
  let idx = 0
  while (idx < args.length) {
    const val = args[idx]!.value
    if (val === '--') {
      idx += 1
      break
    }
    if (!val.startsWith('-')) break
    idx += 1
    if (
      (val === '-I' || val === '-L' || val === '-n' || val === '-P' || val === '-s' || val === '-d' || val === '-E' || val === '-a') &&
      idx < args.length
    ) {
      idx += 1
    }
  }
  return idx < args.length ? buildStageFromTokens(args.slice(idx), []) : undefined
}

function buildStageFromTokens(
  rawWords: readonly ShellWord[],
  redirects: readonly ShellRedirect[],
): ShellStage | undefined {
  if (rawWords.length === 0 && redirects.length === 0) return undefined
  const { startIndex, usedPrivilegeWrapper, envAssignments } = unwrapStageWords(rawWords)
  const effectiveWords = rawWords.slice(startIndex)
  if (effectiveWords.length === 0) {
    return { command: '', rawCommand: '', args: [], words: [], envAssignments, redirects, usedPrivilegeWrapper }
  }
  const rawCommand = effectiveWords[0]!.value
  const command = normalizeCommandName(rawCommand)
  const argWords = effectiveWords.slice(1)
  const xargsStage = command === 'xargs' ? buildXargsSubStage(argWords) : undefined
  return {
    command,
    rawCommand,
    args: argWords.map(item => item.value),
    words: effectiveWords,
    envAssignments,
    redirects,
    usedPrivilegeWrapper,
    ...(xargsStage !== undefined ? { xargsStage } : {}),
  }
}

function inspectStageEmbedded(
  stage: ShellStage,
  embeddedOut: string[],
): { dynamic: boolean; opaqueEval: boolean; remoteSubshellExec: boolean } {
  let dynamic = false
  let opaqueEval = false
  let remoteSubshellExec = false

  const isInterpreterOrEval =
    SHELL_INTERPRETERS.has(stage.command) || stage.command === 'eval' || stage.command === 'source' || stage.command === '.'
  if (isInterpreterOrEval) {
    for (const arg of stage.args) {
      const subMatch = /^(?:<\(|\$\(|`)\s*([\s\S]+?)(?:\)|`)$/.exec(arg.trim())
      if (subMatch !== null) {
        const firstWord = subMatch[1]!.trim().split(/\s+/)[0] ?? ''
        if (DOWNLOADER_COMMANDS.has(normalizeCommandName(firstWord))) remoteSubshellExec = true
      }
    }
  }

  if (SHELL_INTERPRETERS.has(stage.command)) {
    for (let i = 0; i < stage.args.length; i += 1) {
      const arg = stage.args[i]!
      if (arg === '--') break
      if (arg === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
        const script = stage.args[i + 1]
        if (script !== undefined && script.trim().length > 0) {
          embeddedOut.push(script)
          dynamic = true
        }
        break
      }
    }
  } else if (stage.command === 'eval') {
    dynamic = true
    const joined = stage.args.join(' ').trim()
    if (joined.length > 0) {
      embeddedOut.push(joined)
      if (/\$[A-Za-z_{]/.test(joined)) opaqueEval = true
    }
  }

  if (stage.xargsStage !== undefined) {
    const sub = inspectStageEmbedded(stage.xargsStage, embeddedOut)
    dynamic = dynamic || sub.dynamic
    opaqueEval = opaqueEval || sub.opaqueEval
    remoteSubshellExec = remoteSubshellExec || sub.remoteSubshellExec
  }
  return { dynamic, opaqueEval, remoteSubshellExec }
}

/** 确定性、零外部依赖的轻量 Shell 解析器：区分引号边界、重定向、管道分段与内嵌子命令。 */
export function parseShellCommand(command: string): ParsedShellCommand {
  const { tokens, embeddedCommands, hasDynamicExpansion: tokDynamic } = tokenizeShell(command)
  const pipelines: ShellPipeline[] = []
  let currentStages: ShellStage[] = []
  let currentWords: ShellWord[] = []
  let currentRedirects: ShellRedirect[] = []
  let hasDynamicExpansion = tokDynamic
  let hasSubshell = false
  let hasOpaqueEval = false
  let hasRemoteSubshellExec = false

  const flushStage = (): void => {
    const stage = buildStageFromTokens(currentWords, currentRedirects)
    if (stage !== undefined) {
      currentStages.push(stage)
      const inspected = inspectStageEmbedded(stage, embeddedCommands)
      if (inspected.dynamic) hasDynamicExpansion = true
      if (inspected.opaqueEval) hasOpaqueEval = true
      if (inspected.remoteSubshellExec) hasRemoteSubshellExec = true
    }
    currentWords = []
    currentRedirects = []
  }

  const flushPipeline = (background: boolean): void => {
    flushStage()
    if (currentStages.length > 0) {
      pipelines.push({ stages: currentStages, background })
      if (background) hasDynamicExpansion = true
    }
    currentStages = []
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.kind === 'word') {
      currentWords.push(token.word)
    } else if (token.kind === 'redirect') {
      let target: string | undefined
      if (token.fdDup === undefined && i + 1 < tokens.length && tokens[i + 1]!.kind === 'word') {
        target = (tokens[i + 1] as { kind: 'word'; word: ShellWord }).word.value
        i += 1
      }
      currentRedirects.push({
        op: token.op,
        ...(target !== undefined ? { target } : {}),
        isWrite: token.op.includes('>') && !token.op.startsWith('<'),
        isNullOrFdDup:
          token.fdDup !== undefined ||
          target === '/dev/null' ||
          target === 'NUL' ||
          target === 'nul' ||
          token.op === '>&' ||
          token.op === '<&',
      })
    } else if (token.op === '|' || token.op === '|&') {
      flushStage()
    } else {
      if (token.op === '(' || token.op === ')') hasSubshell = true
      flushPipeline(token.op === '&')
    }
  }
  flushPipeline(false)

  return {
    pipelines,
    embeddedCommands,
    hasDynamicExpansion,
    hasSubshell,
    hasOpaqueEval,
    hasRemoteSubshellExec,
  }
}
