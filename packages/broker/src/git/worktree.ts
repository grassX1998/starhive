import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { createDirectoryScanFilter } from '../shared/dirScanFilter.js'

const MAX_COPY_FILES = 500
const MAX_COPY_FILE_BYTES = 16 * 1024 * 1024

export function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/** 将分支名/仓库名压缩为安全的目录段（禁止 `.` / `..` 或首尾点/横线导致路径穿越）。 */
export function sanitizeWorktreeSlug(input: string): string {
  const replaced = input.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '')
  if (replaced.length === 0 || replaced === '.' || replaced === '..') return 'task'
  return replaced.slice(0, 48)
}

/** 校验 branch/ref 名，阻止命令行参数注入及 Git 非法引用名（遵循 git-check-ref-format 规则）。 */
export function isValidGitRefName(name: string): boolean {
  if (name.length === 0 || name.length > 255 || name === '@') return false
  if (
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.startsWith('.') ||
    name.endsWith('/') ||
    name.endsWith('.')
  ) {
    return false
  }
  if (
    name.endsWith('.lock') ||
    name.includes('.lock/') ||
    name.includes('..') ||
    name.includes('//') ||
    name.includes('/.') ||
    name.includes('@{')
  ) {
    return false
  }
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return false
    const ch = name[index]
    if (ch === '~' || ch === '^' || ch === ':' || ch === '?' || ch === '*' || ch === '[' || ch === '\\') {
      return false
    }
  }
  return true
}

/** 规范化绝对路径并判断 target 是否位于 parent 目录之下（含相等）。 */
export function isPathWithin(target: string, parent: string): boolean {
  const normTarget = resolve(target)
  const normParent = resolve(parent)
  if (normTarget === normParent) return true
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`
  return normTarget.startsWith(prefix)
}

/** 判断 target 是否严格位于 parent 目录之下（排除与 parent 相等）。 */
export function isStrictPathWithin(target: string, parent: string): boolean {
  return isPathWithin(target, parent) && resolve(target) !== resolve(parent)
}

/**
 * 解析路径的真实规范路径：若目标尚不存在，沿祖先目录向上寻找最近存在的目录做 `realpath`，
 * 再拼接剩余相对段，从而在创建前也能识别符号链接逃逸。
 */
export async function resolveExistingRealpath(target: string): Promise<string> {
  const abs = resolve(target)
  try {
    return await realpath(abs)
  } catch {
    const pending: string[] = []
    let current = abs
    while (true) {
      const parent = dirname(current)
      if (parent === current) return abs
      pending.unshift(relative(parent, current))
      current = parent
      try {
        const realParent = await realpath(current)
        return resolve(realParent, ...pending)
      } catch {
        // continue walking up
      }
    }
  }
}

/** 结合词法路径与符号链接解析，校验 target 是否严格落在 parent 边界之内。 */
export async function isRealPathStrictlyWithin(target: string, parent: string): Promise<boolean> {
  if (!isStrictPathWithin(target, parent)) return false
  const [realTarget, realParent] = await Promise.all([
    resolveExistingRealpath(target),
    resolveExistingRealpath(parent),
  ])
  return isStrictPathWithin(realTarget, realParent)
}

function escapeRegExp(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 将 .worktreeinclude 单行模式编译为 POSIX 相对路径匹配函数。 */
function compileIncludeMatcher(rawPattern: string): ((relPath: string) => boolean) | null {
  const trimmed = rawPattern.trim()
  if (trimmed.length === 0 || trimmed.startsWith('#')) return null
  if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) {
    throw new Error(`非法的 worktree include 模式：${rawPattern}`)
  }
  const clean = trimmed.replace(/^\.\//, '')
  const segments = clean.split('/')
  if (segments.some(seg => seg === '..')) {
    throw new Error(`worktree include 模式不允许包含 ..：${rawPattern}`)
  }

  // 目录前缀模式（例如 `.vscode/` 或 `secrets/`）匹配其下所有文件。
  if (clean.endsWith('/')) {
    const prefix = clean.slice(0, -1)
    if (prefix.length === 0) return null
    if (!prefix.includes('*') && !prefix.includes('?')) {
      return rel => rel === prefix || rel.startsWith(`${prefix}/`)
    }
  }

  // 构建 glob 正则；不含 `/` 的模式同时匹配根文件名与任意深度的 basename。
  const globToRegexBody = (glob: string): string => {
    let regex = ''
    for (let i = 0; i < glob.length; i += 1) {
      const ch = glob[i]!
      if (ch === '*') {
        if (glob[i + 1] === '*') {
          if (glob[i + 2] === '/') {
            regex += '(?:.*/)?'
            i += 2
          } else {
            regex += '.*'
            i += 1
          }
        } else {
          regex += '[^/]*'
        }
      } else if (ch === '?') {
        regex += '[^/]'
      } else {
        regex += escapeRegExp(ch)
      }
    }
    return regex
  }

  if (!clean.includes('/')) {
    const matcher = new RegExp(`^(?:.*/)?${globToRegexBody(clean)}$`)
    return rel => matcher.test(rel)
  }

  const normalized = clean.endsWith('/') ? `${clean}**` : clean
  const matcher = new RegExp(`^${globToRegexBody(normalized)}$`)
  return rel => matcher.test(rel)
}

async function readWorktreeIncludeFile(root: string): Promise<string[]> {
  try {
    const content = await readFile(join(root, '.worktreeinclude'), 'utf8')
    return content.split(/\r?\n/)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/**
 * 沿目标目录的相对父路径逐级校验并创建真实子目录。
 * 任一路径段为符号链接（外部/内部/悬空）或非目录，或最终真实路径越出 targetReal 时返回 null。
 */
async function ensureSafeDestDir(
  targetReal: string,
  dirSegments: readonly string[],
): Promise<string | null> {
  let current = targetReal
  for (const seg of dirSegments) {
    if (seg.length === 0 || seg === '.' || seg === '..') return null
    current = join(current, seg)
    try {
      const st = await lstat(current)
      if (st.isSymbolicLink() || !st.isDirectory()) return null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
      try {
        await mkdir(current)
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') return null
        try {
          const st = await lstat(current)
          if (st.isSymbolicLink() || !st.isDirectory()) return null
        } catch {
          return null
        }
      }
    }
  }
  try {
    const realDestDir = await realpath(current)
    return isPathWithin(realDestDir, targetReal) ? realDestDir : null
  } catch {
    return null
  }
}

export interface CopyWorktreeIncludesOptions {
  homeDir?: string
  platform?: NodeJS.Platform
  deniedRoots?: readonly string[]
}

/**
 * 复制主项目下的 `.worktreeinclude` 及显式 `copyPatterns` 匹配文件到新 worktree。
 * 严格拒绝符号链接、路径穿越、macOS TCC / 敏感根目录和目标已存在文件，防止逃逸与覆盖。
 */
export async function copyWorktreeIncludes(
  root: string,
  targetPath: string,
  extraPatterns: readonly string[],
  signal?: AbortSignal,
  options?: CopyWorktreeIncludesOptions,
): Promise<string[]> {
  const filePatterns = await readWorktreeIncludeFile(root)
  const rawPatterns = [...filePatterns, ...extraPatterns]
  const matchers: Array<(relPath: string) => boolean> = []
  let allowsNodeModules = false
  for (const raw of rawPatterns) {
    const compiled = compileIncludeMatcher(raw)
    if (compiled !== null) {
      matchers.push(compiled)
      if (raw.includes('node_modules')) allowsNodeModules = true
    }
  }
  if (matchers.length === 0) return []

  const dirFilter = createDirectoryScanFilter({
    scanRoot: root,
    ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options?.platform !== undefined ? { platform: options.platform } : {}),
    ...(options?.deniedRoots !== undefined ? { deniedRoots: options.deniedRoots } : {}),
    protectedOnly: true,
  })
  const [rootReal, targetReal] = await Promise.all([realpath(root), realpath(targetPath)])
  const copied: string[] = []

  const walk = async (dirRel: string): Promise<void> => {
    if (isSignalAborted(signal)) throw new Error('worktree include copy aborted')
    if (copied.length >= MAX_COPY_FILES) return
    const absDir = dirRel.length === 0 ? root : join(root, dirRel)
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (isSignalAborted(signal)) throw new Error('worktree include copy aborted')
      if (copied.length >= MAX_COPY_FILES) return
      if (entry.name === '.git') continue
      if (entry.name === 'node_modules' && !allowsNodeModules) continue
      const rel = dirRel.length === 0 ? entry.name : `${dirRel}/${entry.name}`
      const abs = join(root, rel)
      const relCheck = relative(root, abs)
      if (relCheck.startsWith(`..${sep}`) || relCheck === '..' || isAbsolute(relCheck)) continue
      if (dirFilter.isProtectedPath(abs)) continue

      let info
      try {
        info = await lstat(abs)
      } catch {
        continue
      }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        await walk(rel)
        continue
      }
      if (!info.isFile()) continue
      if (!matchers.some(match => match(rel))) continue
      if (info.size > MAX_COPY_FILE_BYTES) continue

      let realSrc: string
      try {
        realSrc = await realpath(abs)
      } catch {
        continue
      }
      if (!isPathWithin(realSrc, rootReal) || realSrc === rootReal) continue

      const segments = rel.split('/')
      const fileName = segments.at(-1) ?? ''
      if (fileName.length === 0 || fileName === '.' || fileName === '..') continue

      const safeDestDir = await ensureSafeDestDir(targetReal, segments.slice(0, -1))
      if (safeDestDir === null) continue

      const dest = join(safeDestDir, fileName)
      if (!isStrictPathWithin(dest, targetReal)) continue

      let destMissing = false
      try {
        await lstat(dest)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          destMissing = true
        }
      }
      if (!destMissing) continue

      try {
        await copyFile(abs, dest, constants.COPYFILE_EXCL)
        copied.push(rel)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  }

  await walk('')
  copied.sort()
  return copied
}
