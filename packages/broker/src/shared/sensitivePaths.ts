import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'

/**
 * 返回默认受保护的系统敏感根目录集合：
 * - `~/.local/share/starhive-net`
 * - `~/.local/share/starhive-broker2/state`
 * - `~/.config/starhive-hub`
 * - 以及额外显式传入的敏感根目录（如自定义 `<brokerRoot>/state`）。
 */
export function defaultSensitiveRoots(home: string, extra?: readonly string[]): string[] {
  const roots = [
    resolve(home, '.local', 'share', 'starhive-net'),
    resolve(home, '.local', 'share', 'starhive-broker2', 'state'),
    resolve(home, '.config', 'starhive-hub'),
    ...(extra ?? []).filter(r => r.trim().length > 0).map(r => resolve(r)),
  ]
  return [...new Set(roots)]
}

/** 默认受控的设备级隐藏系统工作区子目录名（`<brokerRoot>/state/device-workspace`）。 */
export const DEVICE_WORKSPACE_DIR_NAME = 'device-workspace'

/** 返回默认受控 Git 豁免白名单（默认 broker state 下的 `device-workspace` 及显式传入的受控目录）。 */
export function defaultAllowedGitRoots(home: string, extra?: readonly string[]): string[] {
  const roots = [
    resolve(home, '.local', 'share', 'starhive-broker2', 'state', DEVICE_WORKSPACE_DIR_NAME),
    ...(extra ?? []).filter(r => r.trim().length > 0).map(r => resolve(r)),
  ]
  return [...new Set(roots)]
}

/** 判断 candidate 是否等于 root 或位于 root 之内（Windows 大小写不敏感）。 */
export function isInsideSensitiveRoot(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(normRoot, normCandidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isSamePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isStrictSubpath(root: string, candidate: string): boolean {
  return !isSamePath(root, candidate) && isInsideSensitiveRoot(root, candidate)
}

/** 异步解析路径的规范 realpath；若末尾段尚不存在，则回溯最近已存在祖先并拼接剩余段。 */
export async function resolveWithNearestExistingRealpath(target: string): Promise<string> {
  const normalized = resolve(target)
  try {
    return await realpath(normalized)
  } catch {
    // 路径或其末尾段尚未存在时，向上定位最近的已存在祖先并解析其 realpath。
  }
  const trailing: string[] = []
  let current = normalized
  while (true) {
    const parent = dirname(current)
    if (parent === current) return normalized
    trailing.unshift(basename(current))
    current = parent
    try {
      const ancestorReal = await realpath(current)
      return resolve(ancestorReal, ...trailing)
    } catch {
      // 继续向上探测
    }
  }
}

/** 同步解析路径的规范 realpath；若末尾段尚不存在，则回溯最近已存在祖先并拼接剩余段。 */
export function resolveWithNearestExistingRealpathSync(target: string): string {
  const normalized = resolve(target)
  try {
    return realpathSync(normalized)
  } catch {
    // 路径或其末尾段尚未存在时，向上定位最近的已存在祖先并解析其 realpath。
  }
  const trailing: string[] = []
  let current = normalized
  for (let i = 0; i < 64; i += 1) {
    const parent = dirname(current)
    if (parent === current) return normalized
    trailing.unshift(basename(current))
    current = parent
    try {
      const ancestorReal = realpathSync(current)
      return resolve(ancestorReal, ...trailing)
    } catch {
      // 继续向上探测
    }
  }
  return normalized
}

/** 同步收集所有敏感根目录及其规范 realpath（供 sudo 同步策略校验复用）。 */
export function collectCanonicalSensitiveRootsSync(
  home: string,
  extra?: readonly string[],
): string[] {
  const roots = defaultSensitiveRoots(home, extra)
  const dirs = new Set<string>()
  for (const root of roots) {
    dirs.add(root)
    dirs.add(resolveWithNearestExistingRealpathSync(root))
  }
  return [...dirs]
}

export interface AssertPathAllowedOptions {
  /** 是否同时禁止目标路径作为敏感根目录的祖先目录（防重命名/删除/git init 囊括敏感目录）。 */
  forbidAncestors?: boolean
  /**
   * 显式豁免的受控子目录白名单（例如 `<brokerRoot>/state/device-workspace`）。
   * 仅当白名单路径为对应敏感根目录的严格子目录、自身无符号链接逃逸，
   * 且目标路径的词法路径与 realpath 均位于白名单内时生效。
   */
  allowedRoots?: readonly string[]
  /** 自定义错误构造器（如 `FsError` / `GitError`）。 */
  createError?: (message: string) => Error
  /** 命中敏感目录内部时的错误文案。 */
  insideMessage?: string
  /** 命中敏感目录祖先时的错误文案。 */
  ancestorMessage?: string
}

interface ResolvedAllowedRoot {
  lexical: string
  canonical: string
}

async function resolveSafeAllowedRoots(
  allowedRoots: readonly string[] | undefined,
): Promise<ResolvedAllowedRoot[]> {
  if (allowedRoots === undefined || allowedRoots.length === 0) return []
  const resolved: ResolvedAllowedRoot[] = []
  for (const raw of allowedRoots) {
    if (raw.trim().length === 0) continue
    const lexical = resolve(raw)
    const canonical = await resolveWithNearestExistingRealpath(lexical)
    const parentReal = await resolveWithNearestExistingRealpath(dirname(lexical))
    const expectedCanonical = resolve(parentReal, basename(lexical))
    // 若白名单目录本身被替换为指向其他位置的符号链接，拒绝豁免以防逃逸。
    if (!isSamePath(canonical, expectedCanonical)) continue
    resolved.push({ lexical, canonical })
  }
  return resolved
}

const CHAT_ID_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const NON_BROKER_STATE_ROOT_NAMES = new Set(['starhive-net', 'starhive-hub'])

function isNonBrokerStateRoot(root: string): boolean {
  const name = basename(root)
  const norm = process.platform === 'win32' ? name.toLowerCase() : name
  return NON_BROKER_STATE_ROOT_NAMES.has(norm)
}

function matchChatPlanIdFromRelative(rel: string): string | null {
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  const segments = rel.split(/[\\/]+/)
  if (segments.length < 3) return null
  if (segments[0] !== 'chats' || segments[2] !== 'plan') return null
  const chatId = segments[1]
  if (chatId === undefined || !CHAT_ID_SEGMENT_RE.test(chatId)) return null
  return chatId
}

/**
 * 针对只读文件系统操作，精准解析 `<stateDir>/chats/<chatId>/plan` 及其子路径的受控白名单目录。
 *
 * 安全不变量：
 * - 仅针对 broker state 敏感根目录（排除 `starhive-net` / `starhive-hub`）；
 * - 词法路径必须严格匹配 `<stateDir>/chats/<chatId>/plan(/...)?`；
 * - `<stateDir>/chats`、`<chatId>`、`plan` 任一段均不得为指向其他位置的符号链接
 *   （规范 realpath 必须严格等于 `resolve(rootReal, 'chats', chatId, 'plan')`）；
 * - 目标路径自身的 realpath 校验由调用方 `assertPathAllowed` 统一兜底。
 */
export async function resolveReadOnlyPlanAllowedRoots(
  target: string,
  deniedRoots: readonly string[],
): Promise<string[]> {
  const lexical = resolve(target)
  const allowed: string[] = []
  for (const root of deniedRoots) {
    if (isNonBrokerStateRoot(root)) continue
    const rootReal = await resolveWithNearestExistingRealpath(root)
    let chatId: string | null = null
    if (isInsideSensitiveRoot(root, lexical)) {
      chatId = matchChatPlanIdFromRelative(relative(root, lexical))
    }
    if (chatId === null && rootReal !== root && isInsideSensitiveRoot(rootReal, lexical)) {
      chatId = matchChatPlanIdFromRelative(relative(rootReal, lexical))
    }
    if (chatId === null) continue
    const planLexical = resolve(root, 'chats', chatId, 'plan')
    const expectedCanonical = resolve(rootReal, 'chats', chatId, 'plan')
    const actualCanonical = await resolveWithNearestExistingRealpath(planLexical)
    if (!isSamePath(actualCanonical, expectedCanonical)) continue
    allowed.push(planLexical)
  }
  return allowed
}

/**
 * 基于词法路径与 realpath 校验目标路径不得落入受保护的敏感目录；
 * 当 `forbidAncestors: true` 时同时禁止目标路径成为任何敏感目录的祖先目录。
 */
export async function assertPathAllowed(
  target: string,
  deniedRoots: readonly string[],
  opts?: AssertPathAllowedOptions,
): Promise<void> {
  const lexical = resolve(target)
  const canonical = await resolveWithNearestExistingRealpath(lexical)
  const forbidAncestors = opts?.forbidAncestors === true
  const createError =
    opts?.createError ??
    ((message: string) => Object.assign(new Error(message), { code: 'UNAUTHORIZED' as const }))
  const insideMessage = opts?.insideMessage ?? '禁止访问受保护的系统敏感目录'
  const ancestorMessage = opts?.ancestorMessage ?? '禁止操作包含受保护系统敏感目录的祖先目录'
  const safeAllowedRoots = await resolveSafeAllowedRoots(opts?.allowedRoots)

  for (const root of deniedRoots) {
    const rootReal = await resolveWithNearestExistingRealpath(root)
    const insideDenied =
      isInsideSensitiveRoot(root, lexical) ||
      isInsideSensitiveRoot(root, canonical) ||
      (rootReal !== root &&
        (isInsideSensitiveRoot(rootReal, lexical) || isInsideSensitiveRoot(rootReal, canonical)))

    if (insideDenied) {
      const exempted = safeAllowedRoots.some(
        allowed =>
          isStrictSubpath(root, allowed.lexical) &&
          isStrictSubpath(rootReal, allowed.canonical) &&
          (isInsideSensitiveRoot(allowed.lexical, lexical) ||
            isInsideSensitiveRoot(allowed.canonical, lexical)) &&
          isInsideSensitiveRoot(allowed.canonical, canonical),
      )
      if (!exempted) {
        throw createError(insideMessage)
      }
    }

    if (
      forbidAncestors &&
      (isInsideSensitiveRoot(lexical, root) ||
        isInsideSensitiveRoot(canonical, root) ||
        isInsideSensitiveRoot(lexical, rootReal) ||
        isInsideSensitiveRoot(canonical, rootReal))
    ) {
      throw createError(ancestorMessage)
    }
  }
}
