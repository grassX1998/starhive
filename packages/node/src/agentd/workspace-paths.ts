/**
 * Workspace path boundary rules (oracle-plan §2.5/§2.7 / WP07).
 *
 * All membership decisions use `path.relative` + component checks, never a
 * string `startsWith`: `/home/alice` must not contain `/home/alice2`. Paths are
 * canonicalised with `realpath` before any root or exclusion decision, and the
 * credential/private-state exclusions are checked on the canonical result.
 *
 * Nothing here expands shell syntax: `~` / `~/...` resolve against the remote
 * home, `~other` is rejected, and `$VAR` stays a literal path component.
 *
 * @module @starhive/node/agentd/workspace-paths
 */
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { realpath } from 'node:fs/promises'

export const WORKSPACE_PATH_MAX_CHARS = 4096

/** Stable failure codes surfaced through `device.query.result.error`. */
export type WorkspaceErrorCode =
  | 'INVALID_PATH'
  | 'PATH_NOT_FOUND'
  | 'PATH_DENIED'
  | 'PATH_CHANGED'
  | 'ROOT_UNAVAILABLE'
  | 'CURSOR_INVALID'
  | 'CURSOR_EXPIRED'
  | 'CURSOR_PATH_MISMATCH'
  | 'TOOLCHAIN_UNAVAILABLE'
  | 'TMUX_UNAVAILABLE'
  | 'SESSION_CONFLICT'
  | 'GENERATION_STALE'
  | 'NOT_MANAGED'
  | 'REQUEST_KEY_CONFLICT'
  | 'OPERATION_ID_CONFLICT'
  | 'TMUX_FAILED'
  | 'RECOVERY_REQUIRED'

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode
  readonly retryable: boolean

  constructor(code: WorkspaceErrorCode, message: string, retryable = false) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    this.retryable = retryable
  }
}

/** One configured allowed root, already canonicalised. */
export interface ResolvedRoot {
  id: string
  path: string
}

export interface AllowedRootInput {
  id: string
  path: string
}

/** Names under the remote home that never enter directory browsing. */
const HOME_EXCLUDED_NAMES = ['.ssh', '.gnupg', '.aws'] as const
/** Prefixes under the remote home that hold broker/private state or PKI. */
const HOME_EXCLUDED_PREFIXES = ['.starhive'] as const

function hasControlCharacter(value: string): boolean {
  return value.includes('\0') || value.includes('\n') || value.includes('\r')
}

/**
 * Map a user-supplied workspace path to an absolute path. `~` and `~/...` bind
 * to the remote home; any other `~user` form is rejected rather than guessed.
 */
export function expandWorkspacePath(input: string, homeDir: string): string {
  if (input.length === 0 || input.length > WORKSPACE_PATH_MAX_CHARS) {
    throw new WorkspaceError('INVALID_PATH', 'path length is outside 1..4096')
  }
  if (hasControlCharacter(input)) {
    throw new WorkspaceError('INVALID_PATH', 'path must not contain NUL or newline')
  }
  let expanded = input
  if (input === '~') {
    expanded = homeDir
  } else if (input.startsWith('~/')) {
    expanded = join(homeDir, input.slice(2))
  } else if (input.startsWith('~')) {
    throw new WorkspaceError('INVALID_PATH', 'only ~ and ~/... resolve to the remote home')
  }
  if (!isAbsolute(expanded)) {
    throw new WorkspaceError('INVALID_PATH', 'workspace paths must be absolute')
  }
  return resolve(expanded)
}

/**
 * True when `target` is `root` itself or a descendant, comparing whole path
 * components. Both values must already be canonical absolute paths.
 */
export function isPathWithin(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Deepest containing root; nested roots win over their parent. */
export function findContainingRoot(
  roots: readonly ResolvedRoot[],
  target: string,
): ResolvedRoot | undefined {
  let best: ResolvedRoot | undefined
  for (const root of roots) {
    if (!isPathWithin(root.path, target)) continue
    if (best === undefined || root.path.length > best.path.length) best = root
  }
  return best
}

/** Canonicalise an existing path; missing paths map to a stable error. */
export async function canonicalExisting(input: string): Promise<string> {
  try {
    return await realpath(input)
  } catch {
    throw new WorkspaceError('PATH_NOT_FOUND', 'path does not exist or cannot be resolved')
  }
}

export interface ExclusionConfig {
  /** Canonical remote home (used for the permanent credential names). */
  homeDir: string
  /** Additional canonical paths (broker state/PKI) that are never browsable. */
  extraPaths?: readonly string[]
}

/** Permanent exclusions: credential dirs and broker private state/PKI subtrees. */
export function isExcluded(target: string, config: ExclusionConfig): boolean {
  for (const extra of config.extraPaths ?? []) {
    if (isPathWithin(extra, target)) return true
  }
  if (!isPathWithin(config.homeDir, target)) return false
  const rel = relative(config.homeDir, target)
  if (rel === '') return false
  const first = rel.split(sep)[0] ?? ''
  if ((HOME_EXCLUDED_NAMES as readonly string[]).includes(first)) return true
  return HOME_EXCLUDED_PREFIXES.some((prefix) => first.startsWith(prefix))
}

export interface ResolveRootsResult {
  roots: ResolvedRoot[]
  warnings: string[]
}

/**
 * Canonicalise configured roots. A root that does not exist is reported as a
 * warning, never silently treated as an empty directory.
 */
export async function resolveAllowedRoots(
  inputs: readonly AllowedRootInput[],
  homeDir: string,
): Promise<ResolveRootsResult> {
  const roots: ResolvedRoot[] = []
  const warnings: string[] = []
  for (const input of inputs) {
    const expanded = expandWorkspacePath(input.path, homeDir)
    try {
      const canonical = await realpath(expanded)
      roots.push({ id: input.id, path: canonical })
    } catch {
      warnings.push(`root_unavailable:${input.id}`)
    }
  }
  return { roots, warnings }
}

/** Resolve and canonicalise a query path, enforcing roots and exclusions. */
export async function resolveWorkspaceTarget(options: {
  input: string
  homeDir: string
  roots: readonly ResolvedRoot[]
  exclusions: ExclusionConfig
}): Promise<{ canonicalPath: string; root: ResolvedRoot }> {
  const expanded = expandWorkspacePath(options.input, options.homeDir)
  const canonical = await canonicalExisting(expanded)
  const root = findContainingRoot(options.roots, canonical)
  if (root === undefined) {
    throw new WorkspaceError('PATH_DENIED', 'path is outside the allowed workspace roots')
  }
  if (isExcluded(canonical, options.exclusions)) {
    throw new WorkspaceError('PATH_DENIED', 'path is a credential or broker-private directory')
  }
  return { canonicalPath: canonical, root }
}
