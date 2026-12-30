import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { defaultSensitiveRoots, resolveWithNearestExistingRealpathSync } from './sensitivePaths.js'

/** 非 Git 目录扫描与副本评估默认跳过的构建/依赖目录名（全平台）。 */
export const NON_GIT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  '.cache',
  '.turbo',
  '.parcel-cache',
])

/** macOS 用户主目录级 TCC 受保护目录名（在 darwin 上大小写不敏感匹配）。 */
export const MACOS_HOME_TCC_DIR_NAMES: readonly string[] = [
  'Library',
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Movies',
  'Music',
  '.Trash',
  'Applications',
]

/** macOS `~/Library` 内部高危 TCC 容器子目录（仅当 scanRoot 显式位于 `~/Library` 时作为二次兜底启用）。 */
export const MACOS_LIBRARY_TCC_SUBDIR_NAMES: readonly string[] = [
  'Messages',
  'Mail',
  'Photos',
  'HomeKit',
  'Safari',
  'Calendars',
  'Reminders',
  'Containers',
  'Group Containers',
  'CloudStorage',
  'Mobile Documents',
  'Application Support',
  'Cookies',
  'Accounts',
  'Caches',
  'Metadata',
  'Suggestions',
  'Health',
  'PersonalizationPortrait',
  'Biome',
  'Sharing',
  'IdentityServices',
  'StatusKit',
  'Trial',
  'Weather',
  'Contacts',
  'CoreFollowUp',
  'DuetExpertCenter',
  'FindMy',
  'LocationServices',
  'Maps',
  'News',
  'PassKit',
  'VoiceTrigger',
]

/** macOS 系统级受保护根目录（不含 `/private/var/folders`，避免误伤 `os.tmpdir()`）。 */
export const MACOS_SYSTEM_PROTECTED_ROOTS: readonly string[] = [
  '/Volumes',
  '/System',
  '/Library',
  '/dev',
  '/private/var/db',
]

export interface HomeOrRootOptions {
  homeDir?: string
  platform?: NodeJS.Platform
}

export interface DirectoryScanOptions extends HomeOrRootOptions {
  deniedRoots?: readonly string[]
  maxDepth?: number
  skipHidden?: boolean
}

export interface DirectoryScanFilterOptions extends HomeOrRootOptions {
  scanRoot: string
  deniedRoots?: readonly string[]
  /** 仅过滤受保护目录（macOS TCC 与 Starhive 敏感根目录），不跳过通用构建忽略目录。 */
  protectedOnly?: boolean
}

export interface DirectoryScanFilter {
  /** 判定待进入目录是否应跳过（综合受保护目录与通用忽略目录）。 */
  shouldSkipDir(absPath: string, name?: string): boolean
  /** 判定路径是否命中当前扫描上下文下的活跃受保护目录（严格祖先防误伤）。 */
  isProtectedPath(absPath: string): boolean
}

function isCaseInsensitivePlatform(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32'
}

function normalizeForCompare(target: string, caseInsensitive: boolean): string {
  const abs = resolve(target)
  return caseInsensitive ? abs.toLowerCase() : abs
}

function isSamePath(a: string, b: string, caseInsensitive: boolean): boolean {
  return normalizeForCompare(a, caseInsensitive) === normalizeForCompare(b, caseInsensitive)
}

function isNormalizedSameOrWithin(normRoot: string, normCandidate: string): boolean {
  const rel = relative(normRoot, normCandidate)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
  )
}

function isSameOrWithin(root: string, candidate: string, caseInsensitive: boolean): boolean {
  return isNormalizedSameOrWithin(
    normalizeForCompare(root, caseInsensitive),
    normalizeForCompare(candidate, caseInsensitive),
  )
}

function collectCanonicalVariants(target: string): string[] {
  const lexical = resolve(target)
  const canonical = resolveWithNearestExistingRealpathSync(lexical)
  return canonical === lexical ? [lexical] : [lexical, canonical]
}

/**
 * 判断目标路径是否为用户主目录（`~`）或文件系统根目录（`/`、`C:\` 等）。
 * 同时校验词法路径与规范 realpath，防御符号链接或大小写别名绕过。
 */
export function isHomeOrFilesystemRoot(
  targetPath: string,
  options: HomeOrRootOptions = {},
): boolean {
  const platform = options.platform ?? process.platform
  const caseInsensitive = isCaseInsensitivePlatform(platform)
  const variants = collectCanonicalVariants(targetPath)
  for (const variant of variants) {
    if (dirname(variant) === variant) return true
  }
  const rawHome = options.homeDir ?? homedir()
  if (rawHome.trim().length === 0) return false
  const homeVariants = collectCanonicalVariants(rawHome)
  for (const variant of variants) {
    for (const homeVariant of homeVariants) {
      if (isSamePath(variant, homeVariant, caseInsensitive)) return true
    }
  }
  return false
}

/**
 * 创建面向目录遍历与文件探测的统一过滤器。
 *
 * 核心防误伤不变量（严格祖先原则）：
 * - 仅当 `scanRoot` 位于受保护目录 `P` 之外时，才将 `P` 纳入活跃拦截集合；
 * - 若调用方已显式定位到 `~/Documents/my-repo`、`~/Library/Logs/my-app` 或 `<brokerRoot>/state/device-workspace`，
 *   不会误伤其内部常规子目录或项目内同名 `src/Library`。
 */
export function createDirectoryScanFilter(
  options: DirectoryScanFilterOptions,
): DirectoryScanFilter {
  const platform = options.platform ?? process.platform
  const caseInsensitive = isCaseInsensitivePlatform(platform)
  const protectedOnly = options.protectedOnly === true
  const scanRoots = collectCanonicalVariants(options.scanRoot)
  const rawHome = options.homeDir ?? homedir()
  const homeVariants = rawHome.trim().length > 0 ? collectCanonicalVariants(rawHome) : []

  const isScanRootInside = (protectedRoot: string): boolean =>
    scanRoots.some(sr => isSameOrWithin(protectedRoot, sr, caseInsensitive))

  const activeProtectedSet = new Set<string>()
  const addProtectedIfStrictAncestor = (candidateRoot: string): boolean => {
    const variants = collectCanonicalVariants(candidateRoot)
    // 若 scanRoot 本身已经位于该受保护目录之内，放行以避免误伤显式定位的子项目
    if (variants.some(v => isScanRootInside(v))) return false
    for (const v of variants) {
      activeProtectedSet.add(normalizeForCompare(v, caseInsensitive))
    }
    return true
  }

  // 1. 全平台：Starhive 自身敏感根目录与额外拒绝目录
  const sensitiveRoots =
    homeVariants.length > 0
      ? defaultSensitiveRoots(homeVariants[0]!, options.deniedRoots)
      : (options.deniedRoots ?? []).filter(r => r.trim().length > 0).map(r => resolve(r))
  for (const root of sensitiveRoots) {
    addProtectedIfStrictAncestor(root)
  }
  // 若 homeDir 与其 realpath 不同，补充 realpath 下的默认敏感根目录
  if (homeVariants.length > 1) {
    for (const root of defaultSensitiveRoots(homeVariants[1]!)) {
      addProtectedIfStrictAncestor(root)
    }
  }

  // 2. macOS 专属：TCC 受保护目录与系统受保护根目录
  if (platform === 'darwin') {
    for (const sysRoot of MACOS_SYSTEM_PROTECTED_ROOTS) {
      addProtectedIfStrictAncestor(sysRoot)
    }
    for (const homeVariant of homeVariants) {
      let libraryInsideScanRoot = false
      for (const dirName of MACOS_HOME_TCC_DIR_NAMES) {
        const added = addProtectedIfStrictAncestor(join(homeVariant, dirName))
        if (!added && dirName === 'Library') {
          libraryInsideScanRoot = true
        }
      }
      // 仅当 scanRoot 显式位于 ~/Library 之内时，启用 ~/Library 高危 TCC 子目录二次兜底
      if (libraryInsideScanRoot) {
        const libraryDir = join(homeVariant, 'Library')
        for (const subName of MACOS_LIBRARY_TCC_SUBDIR_NAMES) {
          addProtectedIfStrictAncestor(join(libraryDir, subName))
        }
      }
    }
  }

  const activeProtectedRoots = [...activeProtectedSet]

  const isProtectedPath = (absPath: string): boolean => {
    if (activeProtectedRoots.length === 0) return false
    const normCandidate = normalizeForCompare(absPath, caseInsensitive)
    for (const protectedRoot of activeProtectedRoots) {
      if (isNormalizedSameOrWithin(protectedRoot, normCandidate)) {
        return true
      }
    }
    return false
  }

  const shouldSkipDir = (absPath: string, name?: string): boolean => {
    if (!protectedOnly && NON_GIT_IGNORED_DIRS.has(name ?? basename(absPath))) {
      return true
    }
    return isProtectedPath(absPath)
  }

  return { shouldSkipDir, isProtectedPath }
}
