import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'

export interface RestrictFileOptions {
  platform?: NodeJS.Platform
  execFile?: (
    file: string,
    args: readonly string[],
    options: { stdio: 'ignore'; timeout: number; windowsHide: boolean },
  ) => unknown
  username?: string
}

/**
 * Windows NTFS 会忽略 POSIX `chmod(0o600)`；非默认 `--root` 目录往往继承 `Users:(RX)` 或 `Everyone`。
 * 对敏感文件（如 Named Pipe 认证令牌 `*.endpoint.json`）使用 `icacls` 禁用继承并仅授权当前用户、SYSTEM 与 Administrators。
 */
export function restrictFileToCurrentUser(
  filePath: string,
  options?: RestrictFileOptions,
): boolean {
  const platform = options?.platform ?? process.platform
  if (platform !== 'win32') return false

  const rawUser =
    options?.username ??
    (() => {
      try {
        return userInfo().username
      } catch {
        return process.env.USERNAME ?? ''
      }
    })()
  const username = rawUser.trim()
  if (username === '' || /[\r\n\0"<>|&]/.test(username)) {
    return false
  }
  const userDomain = process.env.USERDOMAIN?.trim()
  const principal =
    options?.username === undefined &&
    userDomain !== undefined &&
    userDomain !== '' &&
    !/[\r\n\0"<>|&\\]/.test(userDomain)
      ? `${userDomain}\\${username}`
      : username

  const runExec =
    options?.execFile ??
    ((file: string, args: readonly string[], opts: { stdio: 'ignore'; timeout: number; windowsHide: boolean }) =>
      execFileSync(file, [...args], opts))

  try {
    runExec(
      'icacls',
      [
        filePath,
        '/inheritance:r',
        '/grant:r',
        `${principal}:(R,W)`,
        '/grant:r',
        '*S-1-5-18:(F)',
        '/grant:r',
        '*S-1-5-32-544:(F)',
      ],
      { stdio: 'ignore', timeout: 5_000, windowsHide: true },
    )
    return true
  } catch {
    return false
  }
}
