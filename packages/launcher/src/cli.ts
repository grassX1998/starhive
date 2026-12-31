import path from 'node:path'

export const DEFAULT_CONFIRM_MS = 30_000
export const DEFAULT_TERM_GRACE_MS = 15_000
export const DEFAULT_EXIT_GRACE_MS = 15_000
export const DEFAULT_BACKOFF_MS = 1_000
export const DEFAULT_BACKOFF_MAX_MS = 30_000
export const DEFAULT_HOOK_TIMEOUT_MS = 30_000

export const USAGE = `starhive launcher

Usage:
  node launcher.mjs --root <root> [options] [-- <child args...>]

Options:
  --root <path>             starhive root directory (required)
  --confirm-ms <ms>         confirmation window after a switch (default ${DEFAULT_CONFIRM_MS})
  --term-grace-ms <ms>      SIGTERM grace before SIGKILL (default ${DEFAULT_TERM_GRACE_MS})
  --exit-grace-ms <ms>      update exit grace before SIGKILL (default ${DEFAULT_EXIT_GRACE_MS})
  --backoff-ms <ms>         initial restart backoff after a committed crash (default ${DEFAULT_BACKOFF_MS})
  --backoff-max-ms <ms>     restart backoff ceiling (default ${DEFAULT_BACKOFF_MAX_MS})
  --hook-timeout-ms <ms>    rollback hook timeout (default ${DEFAULT_HOOK_TIMEOUT_MS})
  --help, -h                show this help

Arguments after \`--\` are passed verbatim to every \`current/main.mjs\` child
(initial launch, exit-75 relaunch, committed restarts and post-rollback old version).

Environment injected into the child:
  STARHIVE_ROOT             resolved root
  STARHIVE_LAUNCH_GEN       monotonically increasing launch generation
`

export interface LauncherOptions {
  root: string
  confirmMs: number
  termGraceMs: number
  exitGraceMs: number
  backoffMs: number
  backoffMaxMs: number
  hookTimeoutMs: number
  /** Arguments after `--`, forwarded to every child launch. */
  childArgs: string[]
}

export class CliError extends Error {
  override readonly name = 'CliError'
}

function parseNonNegativeInt(name: string, raw: string): number {
  if (!/^\d+$/.test(raw)) throw new CliError(`${name} must be a non-negative integer`)
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value)) throw new CliError(`${name} is out of range`)
  return value
}

export function parseArgs(argv: string[]): LauncherOptions & { help: boolean } {
  const options: LauncherOptions = {
    root: '',
    confirmMs: DEFAULT_CONFIRM_MS,
    termGraceMs: DEFAULT_TERM_GRACE_MS,
    exitGraceMs: DEFAULT_EXIT_GRACE_MS,
    backoffMs: DEFAULT_BACKOFF_MS,
    backoffMaxMs: DEFAULT_BACKOFF_MAX_MS,
    hookTimeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
    childArgs: [],
  }
  let help = false
  type NumericKey = 'confirmMs' | 'termGraceMs' | 'exitGraceMs' | 'backoffMs' | 'backoffMaxMs' | 'hookTimeoutMs'
  const numberFlags: Record<string, NumericKey> = {
    '--confirm-ms': 'confirmMs',
    '--term-grace-ms': 'termGraceMs',
    '--exit-grace-ms': 'exitGraceMs',
    '--backoff-ms': 'backoffMs',
    '--backoff-max-ms': 'backoffMaxMs',
    '--hook-timeout-ms': 'hookTimeoutMs',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (arg === '--') {
      options.childArgs = argv.slice(i + 1)
      break
    }
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1)
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new CliError(`missing value for ${flag}`)
      }
      i += 1
      return next
    }
    if (flag === '--root') {
      options.root = takeValue()
      continue
    }
    const numberKey = numberFlags[flag]
    if (numberKey !== undefined) {
      options[numberKey] = parseNonNegativeInt(flag, takeValue())
      continue
    }
    throw new CliError(`unknown option: ${arg}`)
  }
  if (!help && options.root === '') throw new CliError('--root is required')
  if (options.root !== '') options.root = path.resolve(options.root)
  return { ...options, help }
}
