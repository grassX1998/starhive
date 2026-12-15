/** 是否为 Windows 盘符绝对路径（如 `C:\repo` 或 `C:/repo`）。 */
export function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value)
}

/** 是否为 Windows UNC 网络路径（如 `\\server\share` 或 `\\server\share\repo`）。 */
export function isWindowsUncPath(value: string): boolean {
  return /^\\\\[^\\/]+\\[^\\/]+/.test(value)
}

/** 是否为 Windows 路径（盘符绝对路径或 UNC 路径）。 */
export function isWindowsPath(value: string): boolean {
  return isWindowsAbsolutePath(value) || isWindowsUncPath(value)
}

/** 是否为 POSIX 绝对路径（以 `/` 开头）。 */
export function isPosixAbsolutePath(value: string): boolean {
  return value.startsWith('/')
}

/** 是否为跨平台绝对路径（POSIX `/...`、Windows 盘符 `C:\...` / `C:/...` 或 UNC `\\server\share...`）。 */
export function isAbsolutePath(value: string): boolean {
  return isPosixAbsolutePath(value) || isWindowsPath(value)
}

function collapsePathSegments(rawSegments: readonly string[]): string[] {
  const stack: string[] = []
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0) stack.pop()
    } else {
      stack.push(segment)
    }
  }
  return stack
}

/**
 * 跨操作系统安全的路径规范化（纯字符串、不依赖当前宿主 OS、绝不拼接本机 CWD）：
 * - Windows 盘符路径（`C:\...` / `C:/...`）：统一分隔符为 `\`、折叠 `.`/`..` 与冗余分隔符、去除非根尾部 `\`（根保留 `C:\`）；
 * - Windows UNC 路径（`\\server\share...`）：保留 `\\server\share` 根、统一分隔符为 `\`、折叠 `.`/`..`、去除尾部 `\`；
 * - POSIX 绝对路径（`/...`）：折叠 `.`/`..` 与冗余 `/`、去除非根尾部 `/`（根保留 `/`）；
 * - 其他非绝对路径：仅 `trim()` 并去除末尾非根斜杠，不强行拼接本机 CWD。
 */
export function normalizeCrossPlatformPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return ''

  const driveMatch = /^([A-Za-z]:)[\\/](.*)$/.exec(trimmed)
  if (driveMatch !== null) {
    const drive = driveMatch[1]!
    const rest = driveMatch[2] ?? ''
    const segments = collapsePathSegments(rest.split(/[\\/]+/))
    return segments.length > 0 ? `${drive}\\${segments.join('\\')}` : `${drive}\\`
  }

  const uncMatch = /^\\\\([^\\/]+)\\([^\\/]+)(?:[\\/](.*))?$/.exec(trimmed)
  if (uncMatch !== null) {
    const server = uncMatch[1]!
    const share = uncMatch[2]!
    const rest = uncMatch[3] ?? ''
    const segments = collapsePathSegments(rest.split(/[\\/]+/))
    return segments.length > 0
      ? `\\\\${server}\\${share}\\${segments.join('\\')}`
      : `\\\\${server}\\${share}`
  }

  if (trimmed.startsWith('/')) {
    const segments = collapsePathSegments(trimmed.split('/'))
    return segments.length > 0 ? `/${segments.join('/')}` : '/'
  }

  return trimmed.replace(/[\\/]+$/, '') || trimmed
}

/**
 * 跨操作系统安全地提取路径最后一段（basename）：
 * - 正确识别 `/` 与 `\` 分隔符，避免在 Linux 上对 Windows 路径调用 `path.basename()` 返回整条路径；
 * - 对根目录（`/`、`C:\`、`C:/`）返回 `''`；
 * - 对 UNC 根 `\\server\share` 返回 `'share'`，对 `\\server\share\repo` 返回 `'repo'`。
 */
export function crossPlatformBasename(rawPath: string): string {
  const norm = normalizeCrossPlatformPath(rawPath)
  if (norm.length === 0 || norm === '/' || /^[A-Za-z]:\\$/.test(norm)) {
    return ''
  }
  const parts = norm.split(/[\\/]+/).filter(p => p.length > 0)
  return parts[parts.length - 1] ?? ''
}

/** 跨操作系统提取项目显示名称（优先最后一段目录名，根路径回退到规范化路径本身）。 */
export function projectDisplayName(rawPath: string): string {
  const norm = normalizeCrossPlatformPath(rawPath)
  return crossPlatformBasename(norm) || norm
}

/** 跨操作系统比较两条项目路径是否等价（Windows 路径大小写不敏感，POSIX 路径大小写敏感）。 */
export function areProjectPathsEqual(a: string, b: string): boolean {
  const na = normalizeCrossPlatformPath(a)
  const nb = normalizeCrossPlatformPath(b)
  if (isWindowsPath(na) && isWindowsPath(nb)) {
    return na.toLowerCase() === nb.toLowerCase()
  }
  return na === nb
}
