import { DEFAULT_AGY_MODEL } from '@starhive/protocol'

const AGY_BINARY_NAMES = new Set(['agy', 'agy.exe', 'antigravity', 'antigravity.exe'])

function binaryBasename(command: string): string {
  const normalized = command.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  return (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized).toLowerCase()
}

function hasExplicitModelOrEffortFlag(args: readonly string[]): boolean {
  return args.some(
    arg =>
      arg === '--model' ||
      arg.startsWith('--model=') ||
      arg === '--effort' ||
      arg.startsWith('--effort='),
  )
}

/**
 * 为 `kind: 'agy'` 的终端会话默认追加 `--model gemini-4-neon-medium`：
 * - 仅当首个可执行命令是 `agy` / `antigravity` 时追加（不破坏测试替身如 `sleep 3600`）；
 * - 若调用方/环境变量已显式传入 `--model` 或 `--effort`，保留其选择不覆盖。
 */
export function appendDefaultAgyModelArgs(parts: readonly string[]): string[] {
  const next = [...parts]
  const bin = next[0]
  if (bin === undefined || !AGY_BINARY_NAMES.has(binaryBasename(bin))) return next
  if (hasExplicitModelOrEffortFlag(next.slice(1))) return next
  next.push('--model', DEFAULT_AGY_MODEL)
  return next
}
