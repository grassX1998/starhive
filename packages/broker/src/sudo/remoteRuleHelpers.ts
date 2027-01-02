import { lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'

import { isInsideSensitiveRoot } from '../shared/sensitivePaths.js'

const TRUSTED_SYSTEM_BIN_DIRS = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
] as const

/** 系统二进制符号链接允许解析到的受信任系统目录（如 Ubuntu uutils `/usr/lib/cargo/bin/coreutils/*`、`/usr/libexec/*`）。 */
const TRUSTED_SYSTEM_REALPATH_DIRS = [
  ...TRUSTED_SYSTEM_BIN_DIRS,
  '/usr/lib',
  '/usr/libexec',
  '/lib',
] as const

/** 全局硬禁止的远程切目录、子进程回调与逃逸旗标（即使在 custom 规则中也不允许）。 */
export const GLOBAL_DENIED_REMOTE_FLAGS = new Set([
  '-C',
  '--directory',
  '--chdir',
  '-D',
  '--root',
  '--prefix',
  '--git-dir',
  '--work-tree',
  '--checkpoint-action',
  '--to-command',
  '--use-compress-program',
  '--rsh',
  '--editor',
  '--exec',
  '--file',
  '-H',
  '--host',
  '-M',
  '--machine',
  '--user',
  '--global',
])

/** 硬禁止远程启停/操作的核心守护服务名（归一化去 `.service` 后比对）。 */
const PROTECTED_SYSTEM_SERVICES = new Set([
  'starhive-sudod',
  'com.starhive.sudod',
])

export const SAFE_SERVICE_NAME_RE = /^[A-Za-z0-9@._-]{1,128}$/

export function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\')
}

function matchTrustedDir(filePath: string, dirs: readonly string[]): string | null {
  const norm = resolve(filePath)
  for (const dir of dirs) {
    if (norm.startsWith(`${dir}/`)) return dir
  }
  return null
}

function isNonUserWritablePath(targetPath: string, requireRegularFile: boolean): boolean {
  try {
    const st = statSync(targetPath)
    if (requireRegularFile && !st.isFile()) return false
    if (!requireRegularFile && !st.isDirectory()) return false
    if (st.uid !== 0) return false
    if ((st.mode & 0o022) !== 0) return false
    return true
  } catch {
    return false
  }
}

function areAncestorsNonUserWritable(filePath: string, rootDir: string): boolean {
  let cur = dirname(resolve(filePath))
  while (true) {
    if (!isNonUserWritablePath(cur, false)) return false
    if (cur === rootDir) return true
    const parent = dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

export function isTrustedAbsoluteExecutable(bin: string, allowedItem: string): boolean {
  if (!isAbsolute(bin) || !isAbsolute(allowedItem)) return false
  if (matchTrustedDir(bin, TRUSTED_SYSTEM_BIN_DIRS) === null) return false
  let realBin: string
  let realItem: string
  try {
    realBin = realpathSync(bin)
    realItem = realpathSync(allowedItem)
  } catch {
    return false
  }
  if (realBin !== realItem) return false
  const realRoot = matchTrustedDir(realBin, TRUSTED_SYSTEM_REALPATH_DIRS)
  if (realRoot === null) return false
  if (!isNonUserWritablePath(realBin, true)) return false
  if (!areAncestorsNonUserWritable(realBin, realRoot)) return false
  if (!isNonUserWritablePath(dirname(resolve(bin)), false)) return false
  return true
}

export function matchesAllowedCommand(bin: string, allowed: readonly string[]): boolean {
  if (bin.length === 0) return false
  for (const item of allowed) {
    if (!hasPathSeparator(item)) {
      if (!hasPathSeparator(bin) && bin === item) return true
      continue
    }
    if (isTrustedAbsoluteExecutable(bin, item)) return true
  }
  return false
}

export function normalizeServiceName(service: string): string {
  const trimmed = service.trim().toLowerCase()
  const withoutSystemPrefix = trimmed.startsWith('system/') ? trimmed.slice('system/'.length) : trimmed
  return withoutSystemPrefix.endsWith('.service')
    ? withoutSystemPrefix.slice(0, -'.service'.length)
    : withoutSystemPrefix
}

export function validateRemoteAllowedServiceName(
  service: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = service.trim()
  if (!SAFE_SERVICE_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    return { ok: false, error: `非法服务名 "${service}"（仅允许字母、数字与 @._-）` }
  }
  const normalized = normalizeServiceName(trimmed)
  if (PROTECTED_SYSTEM_SERVICES.has(normalized)) {
    return { ok: false, error: `安全护栏禁止将受保护核心服务 "${service}" 加入远程启停白名单` }
  }
  return { ok: true, normalized }
}

export function splitFlagToken(token: string): { flag: string; inlineValue?: string } {
  const eqIdx = token.indexOf('=')
  if (eqIdx > 0) {
    return { flag: token.slice(0, eqIdx), inlineValue: token.slice(eqIdx + 1) }
  }
  return { flag: token }
}

export function hasDeniedShortFlag(token: string, denied?: ReadonlySet<string>): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length <= 2) return false
  for (let i = 1; i < token.length; i += 1) {
    const single = `-${token[i]!}`
    if (GLOBAL_DENIED_REMOTE_FLAGS.has(single) || denied?.has(single) === true) return true
  }
  return false
}

export function isShortFlagBundleAllowed(
  token: string,
  allowed: ReadonlySet<string>,
  denied?: ReadonlySet<string>,
): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length <= 2) return false
  for (let i = 1; i < token.length; i += 1) {
    const single = `-${token[i]!}`
    if (
      GLOBAL_DENIED_REMOTE_FLAGS.has(single) ||
      denied?.has(single) === true ||
      !allowed.has(single)
    ) {
      return false
    }
  }
  return true
}

const MAX_ANCESTOR_WALK_DEPTH = 64

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code
  }
  return undefined
}

function hasHomePrefix(value: string): boolean {
  return (
    value === '~' ||
    value.startsWith('~/') ||
    value.startsWith('$HOME') ||
    value.startsWith('${HOME}')
  )
}

/**
 * 严格 Fail-Closed 规范路径解析（用于白名单路径约束）：
 * - 对存在路径返回 `realpathSync`；
 * - 若目标尚不存在（`ENOENT`），逐级回溯至最近已存在祖先并拼接剩余段；
 * - 任一步命中悬空符号链接、非 `ENOENT` 错误或超深路径时一律返回 `null`。
 */
export function resolveCanonicalPathStrictSync(target: string): string | null {
  const normalized = resolve(target)
  try {
    return realpathSync(normalized)
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') return null
  }

  const trailing: string[] = []
  let current = normalized
  for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth += 1) {
    try {
      lstatSync(current)
      // realpathSync 报 ENOENT 而 lstatSync 成功，说明命中悬空符号链接或竞态，按 Fail-Closed 拒绝。
      return null
    } catch (err) {
      const code = getErrnoCode(err)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null
    }

    const parent = dirname(current)
    if (parent === current) return null
    trailing.unshift(basename(current))
    current = parent
    try {
      const ancestorReal = realpathSync(current)
      return resolve(ancestorReal, ...trailing)
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') return null
    }
  }
  return null
}

/** 校验目标路径（基于可选 `baseCwd`）的词法与规范 realpath 均落入允许前缀内，阻断符号链接与 `..` 逃逸。 */
export function isPathAllowedByPrefixes(
  targetPath: string,
  allowedPathPrefixes: readonly string[],
  baseCwd?: string,
): boolean {
  if (targetPath.length === 0 || hasHomePrefix(targetPath)) return false
  const targetLexical = baseCwd !== undefined ? resolve(baseCwd, targetPath) : resolve(targetPath)
  const targetReal = resolveCanonicalPathStrictSync(targetLexical)
  if (targetReal === null) return false

  for (const rawPrefix of allowedPathPrefixes) {
    const trimmed = rawPrefix.trim()
    if (trimmed.length === 0 || hasHomePrefix(trimmed)) continue
    const lexicalPrefix = resolve(trimmed)
    const realPrefix = resolveCanonicalPathStrictSync(lexicalPrefix)
    if (realPrefix === null) continue
    const lexicalOk =
      isInsideSensitiveRoot(lexicalPrefix, targetLexical) ||
      isInsideSensitiveRoot(realPrefix, targetLexical)
    if (lexicalOk && isInsideSensitiveRoot(realPrefix, targetReal)) {
      return true
    }
  }
  return false
}

/** 探测路径是否存在（包含悬空符号链接）；非 `ENOENT`/`ENOTDIR` 错误按存在处理（Fail-Closed）。 */
export function hasExistingPathTargetSync(candidatePath: string): boolean {
  try {
    lstatSync(candidatePath)
    return true
  } catch (err) {
    const code = getErrnoCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    return true
  }
}
