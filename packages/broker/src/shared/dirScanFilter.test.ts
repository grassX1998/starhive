import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  MACOS_HOME_TCC_DIR_NAMES,
  MACOS_LIBRARY_TCC_SUBDIR_NAMES,
  createDirectoryScanFilter,
  isHomeOrFilesystemRoot,
} from './dirScanFilter.js'

const dirs: string[] = []

async function makeTempDir(prefix = 'starhive-scan-filter-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('dirScanFilter', () => {
  it.each([
    ...MACOS_HOME_TCC_DIR_NAMES,
    'library',
    'LIBRARY',
    'documents',
    '.trash',
  ])('darwin: scanRoot=home 时跳过主目录级 TCC 目录 %s（含大小写变体）', async dirName => {
    const tmpHome = await makeTempDir()
    const filter = createDirectoryScanFilter({
      scanRoot: tmpHome,
      homeDir: tmpHome,
      platform: 'darwin',
    })
    const target = join(tmpHome, dirName)
    expect(filter.isProtectedPath(target)).toBe(true)
    expect(filter.shouldSkipDir(target, dirName)).toBe(true)
    expect(filter.isProtectedPath(join(target, 'nested'))).toBe(true)
  })

  it('darwin: scanRoot=home 时跳过 Starhive 敏感根目录与系统受保护根，但不拦截普通项目目录', async () => {
    const tmpHome = await makeTempDir()
    const customState = join(tmpHome, 'custom-broker', 'state')
    const filter = createDirectoryScanFilter({
      scanRoot: tmpHome,
      homeDir: tmpHome,
      platform: 'darwin',
      deniedRoots: [customState],
    })

    expect(filter.isProtectedPath(join(tmpHome, '.local', 'share', 'starhive-broker2', 'state'))).toBe(true)
    expect(filter.isProtectedPath(join(tmpHome, '.local', 'share', 'starhive-net'))).toBe(true)
    expect(filter.isProtectedPath(join(tmpHome, '.config', 'starhive-hub'))).toBe(true)
    expect(filter.isProtectedPath(customState)).toBe(true)

    expect(filter.isProtectedPath('/Volumes')).toBe(true)
    expect(filter.isProtectedPath('/System')).toBe(true)
    expect(filter.isProtectedPath('/private/var/db')).toBe(true)
    expect(filter.isProtectedPath('/private/var/folders/xx/tmp')).toBe(false)

    expect(filter.isProtectedPath(join(tmpHome, 'projects', 'app'))).toBe(false)
    expect(filter.shouldSkipDir(join(tmpHome, 'projects', 'app'), 'app')).toBe(false)
    expect(filter.shouldSkipDir(join(tmpHome, 'projects', 'node_modules'), 'node_modules')).toBe(true)
  })

  it.each([
    {
      label: '显式定位 ~/Documents/my-repo 放行常规子目录与同名 src/Library',
      scanRel: ['Documents', 'my-repo'],
      allowedRels: [['src'], ['src', 'Library'], ['docs']],
    },
    {
      label: '显式定位 ~/Library/Logs/my-tool 放行内部子目录',
      scanRel: ['Library', 'Logs', 'my-tool'],
      allowedRels: [['2026'], ['archive']],
    },
    {
      label: '显式定位 ~/.local/share/my-logs 放行内部子目录',
      scanRel: ['.local', 'share', 'my-logs'],
      allowedRels: [['2026']],
    },
    {
      label: '显式定位 <state>/device-workspace 放行内部子目录',
      scanRel: ['.local', 'share', 'starhive-broker2', 'state', 'device-workspace'],
      allowedRels: [['src'], ['docs']],
    },
  ])('darwin 严格祖先防误伤：$label', async ({ scanRel, allowedRels }) => {
    const tmpHome = await makeTempDir()
    const scanRoot = join(tmpHome, ...scanRel)
    await mkdir(scanRoot, { recursive: true })
    const filter = createDirectoryScanFilter({
      scanRoot,
      homeDir: tmpHome,
      platform: 'darwin',
    })
    for (const rel of allowedRels) {
      const target = join(scanRoot, ...rel)
      expect(filter.isProtectedPath(target)).toBe(false)
      expect(filter.shouldSkipDir(target, rel.at(-1))).toBe(false)
    }
  })

  it('darwin: scanRoot 显式设为 ~/Library 时拦截高危 TCC 子目录并放行 ~/Library/Logs', async () => {
    const tmpHome = await makeTempDir()
    const libraryDir = join(tmpHome, 'Library')
    await mkdir(libraryDir, { recursive: true })
    const filter = createDirectoryScanFilter({
      scanRoot: libraryDir,
      homeDir: tmpHome,
      platform: 'darwin',
    })

    for (const sub of ['Messages', 'messages', 'Photos', 'Mail', 'HomeKit', 'Containers', 'Application Support']) {
      expect(MACOS_LIBRARY_TCC_SUBDIR_NAMES.some(n => n.toLowerCase() === sub.toLowerCase())).toBe(true)
      expect(filter.isProtectedPath(join(libraryDir, sub))).toBe(true)
    }
    expect(filter.isProtectedPath(join(libraryDir, 'Logs'))).toBe(false)
    expect(filter.shouldSkipDir(join(libraryDir, 'Logs'), 'Logs')).toBe(false)
  })

  it('linux: 不误拦普通 Library/Documents，仅过滤通用忽略目录与 Starhive 敏感根目录', async () => {
    const tmpHome = await makeTempDir()
    const filter = createDirectoryScanFilter({
      scanRoot: tmpHome,
      homeDir: tmpHome,
      platform: 'linux',
    })
    expect(filter.isProtectedPath(join(tmpHome, 'Library'))).toBe(false)
    expect(filter.isProtectedPath(join(tmpHome, 'Documents'))).toBe(false)
    expect(filter.isProtectedPath(join(tmpHome, '.local', 'share', 'starhive-broker2', 'state'))).toBe(true)
    expect(filter.shouldSkipDir(join(tmpHome, 'dist'), 'dist')).toBe(true)

    const protectedOnlyFilter = createDirectoryScanFilter({
      scanRoot: tmpHome,
      homeDir: tmpHome,
      platform: 'linux',
      protectedOnly: true,
    })
    expect(protectedOnlyFilter.shouldSkipDir(join(tmpHome, 'dist'), 'dist')).toBe(false)
    expect(protectedOnlyFilter.shouldSkipDir(join(tmpHome, '.local', 'share', 'starhive-broker2', 'state'))).toBe(true)
  })

  it('isHomeOrFilesystemRoot 准确识别主目录、主目录软链与文件系统根，放行普通子目录', async () => {
    const base = await makeTempDir()
    const realHome = join(base, 'real-home')
    const linkHome = join(base, 'link-home')
    const projectDir = join(realHome, 'projects', 'demo')
    await mkdir(projectDir, { recursive: true })
    await symlink(realHome, linkHome)

    expect(isHomeOrFilesystemRoot(realHome, { homeDir: realHome, platform: 'darwin' })).toBe(true)
    expect(isHomeOrFilesystemRoot(linkHome, { homeDir: realHome, platform: 'darwin' })).toBe(true)
    expect(isHomeOrFilesystemRoot(realHome.toUpperCase(), { homeDir: realHome, platform: 'darwin' })).toBe(true)
    expect(isHomeOrFilesystemRoot('/', { homeDir: realHome, platform: 'darwin' })).toBe(true)
    expect(isHomeOrFilesystemRoot(projectDir, { homeDir: realHome, platform: 'darwin' })).toBe(false)
  })
})
