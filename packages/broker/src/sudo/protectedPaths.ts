import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { collectCanonicalSensitiveRootsSync } from '../shared/sensitivePaths.js'

/** `starhive-sudod` 系统级 root-only 策略、凭据与审计默认路径。 */
export const DEFAULT_SUDOD_CONFIG_DIR = '/etc/starhive-sudod'
export const DEFAULT_SUDOD_POLICY_PATH = '/etc/starhive-sudod/sudo-policy.json'
export const DEFAULT_SUDOD_AUTH_TOKEN_PATH = '/etc/starhive-sudod/auth.token'
export const DEFAULT_SUDOD_AUDIT_DIR = '/var/log/starhive-sudod'
export const DEFAULT_SUDOD_AUDIT_PATH = '/var/log/starhive-sudod/sudo-audit.jsonl'
export const DEFAULT_SUDOD_SYSTEMD_UNIT_PATH = '/etc/systemd/system/starhive-sudod.service'
export const DEFAULT_SUDOD_SYSTEMD_DROPIN_DIR = '/etc/systemd/system/starhive-sudod.service.d'
export const DEFAULT_SUDOD_LAUNCHD_PLIST_PATH = '/Library/LaunchDaemons/com.starhive.sudod.plist'
export const DEFAULT_BROKER_LAUNCHD_PLIST_PATH = '/Library/LaunchDaemons/com.starhive.broker.plist'
export const ETC_SUDOERS_PATH = '/etc/sudoers'
export const ETC_SUDOERS_DIR = '/etc/sudoers.d'

/** Broker Linux systemd user drop-in 目录（存放 `10-sudod-auth.conf` 明文认证凭据）。 */
export function brokerSystemdAuthDropInDir(brokerHome: string): string {
  return join(resolve(brokerHome), '.config', 'systemd', 'user', 'starhive-broker.service.d')
}

/** Broker Linux systemd user auth drop-in 文件路径。 */
export function brokerSystemdAuthDropInPath(brokerHome: string): string {
  return join(brokerSystemdAuthDropInDir(brokerHome), '10-sudod-auth.conf')
}

/** Broker macOS auth token 存放目录（`~/.config/starhive-broker2`）。 */
export function brokerMacosAuthDir(brokerHome: string): string {
  return join(resolve(brokerHome), '.config', 'starhive-broker2')
}

/** Broker macOS auth token 文件路径（`~/.config/starhive-broker2/sudod-auth.token`）。 */
export function brokerMacosAuthTokenPath(brokerHome: string): string {
  return join(brokerMacosAuthDir(brokerHome), 'sudod-auth.token')
}

/**
 * 静态策略护栏使用的敏感目录与关键配置文件单一真相源：
 * - `<brokerRoot>/state` 与 `~/.local/share/starhive-broker2/state`
 * - `~/.local/share/starhive-net`
 * - `~/.config/starhive-hub`
 * - `~/.config/systemd/user/starhive-broker.service.d`（保护 `10-sudod-auth.conf` 明文 token）
 * - `/etc/starhive-sudod` 与 `/var/log/starhive-sudod`
 * - `/etc/systemd/system/starhive-sudod.service` 与 `.d` drop-in 目录
 * - `/Library/LaunchDaemons/com.starhive.{sudod,broker}.plist`
 * - `/etc/sudoers` 与 `/etc/sudoers.d`
 */
export function collectSudoProtectedDirs(opts: {
  brokerRoot?: string
  brokerHome: string
  extraSensitiveDirs?: readonly string[]
}): string[] {
  const extras: string[] = [
    ...(opts.brokerRoot?.trim() ? [join(resolve(opts.brokerRoot), 'state')] : []),
    brokerSystemdAuthDropInDir(opts.brokerHome),
    brokerMacosAuthDir(opts.brokerHome),
    DEFAULT_SUDOD_CONFIG_DIR,
    DEFAULT_SUDOD_AUDIT_DIR,
    DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
    DEFAULT_SUDOD_SYSTEMD_DROPIN_DIR,
    DEFAULT_SUDOD_LAUNCHD_PLIST_PATH,
    DEFAULT_BROKER_LAUNCHD_PLIST_PATH,
    ETC_SUDOERS_PATH,
    ETC_SUDOERS_DIR,
    ...(opts.extraSensitiveDirs ?? []),
  ]
  return collectCanonicalSensitiveRootsSync(opts.brokerHome, extras)
}

/**
 * 用于文本后缀匹配的规范敏感路径片段（不含前导 `/`），
 * 拦截诸如 `tar -C / -cf - etc/starhive-sudod/sudo-policy.json` 或相对 home 路径引用。
 */
export const SENSITIVE_RELATIVE_PATH_SEGMENTS = [
  'etc/starhive-sudod',
  'var/log/starhive-sudod',
  'etc/systemd/system/starhive-sudod.service',
  'etc/systemd/system/starhive-sudod.service.d',
  'etc/sudoers',
  'etc/sudoers.d',
  'Library/LaunchDaemons/com.starhive.sudod.plist',
  'Library/LaunchDaemons/com.starhive.broker.plist',
  '.local/share/starhive-broker2/state',
  '.local/share/starhive-net',
  '.config/starhive-hub',
  '.config/systemd/user/starhive-broker.service.d',
  '.config/starhive-broker2',
] as const

export interface SystemdUnitPathOptions {
  brokerRoot?: string
  brokerHome?: string
  policyPath?: string
  authTokenPath?: string
  inaccessiblePaths?: readonly string[]
}

/**
 * Linux `starhive-sudod.service` 顶层 `InaccessiblePaths=` 清单（单一真相源）。
 * 注意：不包含 `/etc/starhive-sudod` 与 `/var/log/starhive-sudod`，因为 `sudod` 主进程自身需要读策略/凭据与写审计；
 * 该两目录由 `ReadOnlyPaths=` + 子进程独立 Mount Namespace 遮蔽保护。
 */
export function collectSystemdUnitInaccessiblePaths(opts: SystemdUnitPathOptions): string[] {
  const candidates: string[] = [
    DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
    DEFAULT_SUDOD_SYSTEMD_DROPIN_DIR,
    ETC_SUDOERS_PATH,
    ETC_SUDOERS_DIR,
  ]
  if (opts.brokerRoot?.trim()) {
    candidates.push(join(resolve(opts.brokerRoot), 'state'))
  }
  if (opts.brokerHome?.trim()) {
    const h = resolve(opts.brokerHome)
    candidates.push(join(h, '.local', 'share', 'starhive-broker2', 'state'))
    candidates.push(join(h, '.local', 'share', 'starhive-net'))
    candidates.push(join(h, '.config', 'starhive-hub'))
    candidates.push(brokerSystemdAuthDropInDir(h))
  }
  for (const p of opts.inaccessiblePaths ?? []) {
    if (p.trim().length > 0) candidates.push(resolve(p))
  }
  return [...new Set(candidates)]
}

/**
 * Linux `starhive-sudod.service` 顶层 `ReadOnlyPaths=` 清单：
 * `sudod` 仅需读 `auth.token` 与热读 `sudo-policy.json`，内核级阻止进程与子进程覆写策略或密钥。
 */
export function collectSystemdUnitReadOnlyPaths(opts: SystemdUnitPathOptions): string[] {
  const dirs = new Set<string>([DEFAULT_SUDOD_CONFIG_DIR])
  if (opts.policyPath?.trim()) dirs.add(dirname(resolve(opts.policyPath)))
  if (opts.authTokenPath?.trim()) dirs.add(dirname(resolve(opts.authTokenPath)))
  return [...dirs]
}

const UNSAFE_MASK_MOUNTPOINTS = new Set([
  '/',
  '/etc',
  '/var',
  '/var/log',
  '/tmp',
  '/usr',
  '/home',
  '/root',
  '/run',
])

/**
 * Linux 子进程级 Mount Namespace 遮蔽目录清单：
 * 在子进程私有 mount namespace 中以只读空 tmpfs（mode=0000）覆盖 `/etc/starhive-sudod` 与 `/var/log/starhive-sudod`，
 * 避免遮蔽 `/etc`、`/var/log`、`/tmp` 等公共系统目录。
 */
export function collectChildMountMaskDirs(opts?: {
  policyPath?: string
  auditPath?: string
  authTokenPath?: string
  extraMaskDirs?: readonly string[]
}): string[] {
  const dirs = new Set<string>([DEFAULT_SUDOD_CONFIG_DIR, DEFAULT_SUDOD_AUDIT_DIR])
  const maybeAdd = (dirPath: string): void => {
    const norm = resolve(dirPath)
    if (UNSAFE_MASK_MOUNTPOINTS.has(norm)) return
    dirs.add(norm)
  }
  if (opts?.policyPath?.trim()) maybeAdd(dirname(opts.policyPath))
  if (opts?.auditPath?.trim()) maybeAdd(dirname(opts.auditPath))
  if (opts?.authTokenPath?.trim()) maybeAdd(dirname(opts.authTokenPath))
  for (const extra of opts?.extraMaskDirs ?? []) {
    if (extra.trim().length > 0) maybeAdd(extra)
  }
  return [...dirs]
}

/**
 * 检测已安装的 Linux `starhive-sudod.service` 是否缺失新版内核加固项
 * （`ReadOnlyPaths=-/etc/starhive-sudod` 与 `InaccessiblePaths` 中的 unit、drop-in、sudoers、broker auth drop-in）。
 */
export function inspectSudodSystemdUnitNeedsRefresh(
  unitPath: string = DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'linux') return false
  if (!existsSync(unitPath)) return false
  let content = ''
  try {
    content = readFileSync(unitPath, 'utf8')
  } catch {
    return false
  }
  const readOnlyLine = /^ReadOnlyPaths=(.+)$/m.exec(content)?.[1] ?? ''
  const inaccessibleLine = /^InaccessiblePaths=(.+)$/m.exec(content)?.[1] ?? ''
  if (!readOnlyLine.includes(DEFAULT_SUDOD_CONFIG_DIR)) return true
  const requiredInaccessible = [
    DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
    DEFAULT_SUDOD_SYSTEMD_DROPIN_DIR,
    ETC_SUDOERS_PATH,
    ETC_SUDOERS_DIR,
    'starhive-broker.service.d',
  ]
  return requiredInaccessible.some(marker => !inaccessibleLine.includes(marker))
}
