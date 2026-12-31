import { stat } from 'node:fs/promises'
import { join } from 'node:path'

/** Antigravity CLI 强制使用文件存储 OAuth 凭据（绕过 macOS Keychain / D-Bus keyring）的环境变量名。 */
export const AGY_FORCE_FILE_STORAGE_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'

/** Antigravity CLI 在 macOS Keychain 中可能使用的服务名（仅作元数据探测，不读取密文）。 */
export const AGY_MAC_KEYCHAIN_SERVICES: readonly string[] = [
  'jetski-standalone-oauth-token',
  'antigravity-oauth-token',
]

/** Antigravity CLI 文件型 OAuth 凭据路径列表（按优先级排列）。 */
export function agyOauthTokenFilePaths(home: string): readonly string[] {
  return [
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(home, '.config', 'antigravity', 'antigravity-oauth-token'),
  ]
}

/** 检查指定路径是否为非空普通文件。 */
export async function isNonEmptyFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/** 是否存在非空的 Antigravity 文件型 OAuth 凭据。 */
export async function hasAgyOauthTokenFile(home: string): Promise<boolean> {
  for (const filePath of agyOauthTokenFilePaths(home)) {
    if (await isNonEmptyFile(filePath)) return true
  }
  return false
}

/** 是否运行在 macOS launchd（系统级 LaunchDaemon，无 GUI 用户登录钥匙串访问权限）环境下。 */
export function isMacLaunchdEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'darwin' && env.STARHIVE_SUPERVISOR === 'launchd'
}

/**
 * 判断启动 Antigravity CLI 子进程时是否应自动注入 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`：
 * - 调用方已显式配置该变量时不覆盖；
 * - Windows：统一保障文件凭据，避免无头服务或凭据管理器阻塞；
 * - macOS：LaunchDaemon（无权访问用户登录钥匙串）或本机已写入文件型凭据时生效；
 * - Linux：无 D-Bus 会话总线（`DBUS_SESSION_BUS_ADDRESS` 缺失）或本机已写入文件型凭据时生效，
 *   避免 `agy acp` 尝试访问不可达的 keyring/钥匙串导致超时或 `-32000: Authentication required`。
 */
export async function shouldForceAgyFileStorage(
  home: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const explicit = env[AGY_FORCE_FILE_STORAGE_ENV]
  if (explicit !== undefined && explicit.length > 0) return false
  if (platform === 'win32') return true
  if (platform === 'darwin') {
    if (isMacLaunchdEnv(env, platform)) return true
    if (home !== undefined && home.length > 0 && (await hasAgyOauthTokenFile(home))) {
      return true
    }
    return false
  }
  if (platform === 'linux') {
    const dbus = env.DBUS_SESSION_BUS_ADDRESS?.trim()
    if (dbus === undefined || dbus.length === 0) return true
    if (home !== undefined && home.length > 0 && (await hasAgyOauthTokenFile(home))) {
      return true
    }
    return false
  }
  return false
}
