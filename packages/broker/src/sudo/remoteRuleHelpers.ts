import { realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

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

export function isShortFlagBundleAllowed(token: string, allowed: ReadonlySet<string>): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length <= 2) return false
  for (let i = 1; i < token.length; i += 1) {
    const single = `-${token[i]!}`
    if (GLOBAL_DENIED_REMOTE_FLAGS.has(single) || !allowed.has(single)) return false
  }
  return true
}
