import { lstat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

/** 校验目标绝对路径是否严格位于根目录内（兼容 Windows 大小写不敏感路径）。 */
export function isWithinDir(target: string, rootDir: string): boolean {
  const rRoot = resolve(rootDir)
  const rTarget = resolve(target)
  const normRoot = process.platform === 'win32' ? rRoot.toLowerCase() : rRoot
  const normTarget = process.platform === 'win32' ? rTarget.toLowerCase() : rTarget
  return normTarget === normRoot || normTarget.startsWith(normRoot + sep)
}

export async function isSymlinkPath(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath)
    return st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 逐级校验 `rootDir` 下相对路径 `relPath` 的所有祖先目录与目标本身是否包含符号链接。
 * - 若路径越界（`..` 逃逸）或任意已存在中间段/末段为符号链接，返回 `true`；
 * - 若遇到 `ENOENT`（尚待创建的目录/文件），停止向上校验并返回 `false`；
 * - 其他非 `ENOENT` I/O 异常按 Fail-Closed 返回 `true`。
 */
export async function hasSymlinkSegment(rootDir: string, relPath: string): Promise<boolean> {
  const resolvedRoot = resolve(rootDir)
  const resolvedTarget = resolve(resolvedRoot, relPath)
  if (!isWithinDir(resolvedTarget, resolvedRoot)) return true
  const segments = relPath.split(/[\\/]+/).filter(Boolean)
  let current = resolvedRoot
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return true
    current = join(current, seg)
    try {
      const st = await lstat(current)
      if (st.isSymbolicLink()) return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return false
      return true
    }
  }
  return false
}

/** 校验 `relPath` 在 `rootDir` 下既不越界也不经过任何符号链接祖先或末段。 */
export async function isSafeTargetPath(rootDir: string, relPath: string): Promise<boolean> {
  return !(await hasSymlinkSegment(rootDir, relPath))
}
