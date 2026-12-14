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

/** 判断 candidate 是否等于 root 或位于 root 之内（Windows 大小写不敏感）。 */
export function isInsideSensitiveRoot(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(normRoot, normCandidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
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
  /** 自定义错误构造器（如 `FsError` / `GitError`）。 */
  createError?: (message: string) => Error
  /** 命中敏感目录内部时的错误文案。 */
  insideMessage?: string
  /** 命中敏感目录祖先时的错误文案。 */
  ancestorMessage?: string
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

  for (const root of deniedRoots) {
    if (isInsideSensitiveRoot(root, lexical) || isInsideSensitiveRoot(root, canonical)) {
      throw createError(insideMessage)
    }
    const rootReal = await resolveWithNearestExistingRealpath(root)
    if (
      rootReal !== root &&
      (isInsideSensitiveRoot(rootReal, lexical) || isInsideSensitiveRoot(rootReal, canonical))
    ) {
      throw createError(insideMessage)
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
