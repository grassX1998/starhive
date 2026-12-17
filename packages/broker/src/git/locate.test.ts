import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../log.js'
import {
  expandWindowsEnvVars,
  locateGitBinary,
  mergePathIntoEnv,
  parseWindowsRegPathOutput,
} from './locate.js'
import { GitError, createGitManager } from './runner.js'

const dirs: string[] = []

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-git-locate-'))
  dirs.push(dir)
  return dir
}

async function createFakeGitExe(dir: string, scriptBody?: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, 'git.exe')
  const content =
    scriptBody ??
    `#!/bin/sh
# 模拟 git status --porcelain=v1 -z -b 输出，同时允许通过环境变量校验 PATH 注入
printf '## main\\0'
`
  await writeFile(filePath, content, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('Windows PATH 解析与合并辅助函数', () => {
  it('parseWindowsRegPathOutput 正确解析 REG_EXPAND_SZ 与 REG_SZ', () => {
    const expandOut = [
      '',
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      '    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Program Files\\Git\\cmd',
      '',
    ].join('\r\n')
    expect(parseWindowsRegPathOutput(expandOut)).toBe(
      '%SystemRoot%\\system32;C:\\Program Files\\Git\\cmd',
    )

    const szOut = '    PATH    REG_SZ    C:\\Tools\\Git\\cmd\r\n'
    expect(parseWindowsRegPathOutput(szOut)).toBe('C:\\Tools\\Git\\cmd')
    expect(parseWindowsRegPathOutput('ERROR: The system was unable to find the specified registry key')).toBeNull()
  })

  it('expandWindowsEnvVars 大小写不敏感展开 %LOCALAPPDATA% / %APPDATA% / %USERPROFILE% 等占位符', () => {
    const expanded = expandWindowsEnvVars(
      '%LOCALAPPDATA%\\Programs\\Git\\cmd;%APPDATA%\\npm;%USERPROFILE%\\.local\\bin;%UNKNOWN%\\bin',
      {
        LocalAppData: 'C:\\Users\\demo\\AppData\\Local',
        AppData: 'C:\\Users\\demo\\AppData\\Roaming',
        userprofile: 'C:\\Users\\demo',
      },
    )
    expect(expanded).toBe(
      'C:\\Users\\demo\\AppData\\Local\\Programs\\Git\\cmd;C:\\Users\\demo\\AppData\\Roaming\\npm;C:\\Users\\demo\\.local\\bin;%UNKNOWN%\\bin',
    )
  })

  it('mergePathIntoEnv 在 win32 下合并 Path/PATH 并大小写不敏感去重', () => {
    const merged = mergePathIntoEnv(
      { Path: '"C:\\Windows\\System32";C:\\Tools', OTHER: '1' },
      'win32',
      ['c:\\windows\\system32\\', 'C:\\Program Files\\Git\\cmd'],
    )
    expect(merged.Path).toBeUndefined()
    expect(merged.PATH).toBe('C:\\Windows\\System32;C:\\Tools;C:\\Program Files\\Git\\cmd')
    expect(merged.OTHER).toBe('1')
  })
})

describe('locateGitBinary (win32)', () => {
  it('优先从当前进程 Path 命中 git.exe（优先于 git.cmd），且不触发注册表查询', async () => {
    const root = await newDir()
    const binDir = join(root, 'Git', 'cmd')
    const gitExe = await createFakeGitExe(binDir)
    await writeFile(join(binDir, 'git.cmd'), '@echo off\r\n', 'utf8')

    const readReg = vi.fn(async () => [])
    const located = await locateGitBinary({
      platform: 'win32',
      env: { Path: `"${binDir}"` },
      readWindowsRegistryPath: readReg,
      windowsCommonGitDirs: [],
      execWhereWindows: async () => null,
    })

    expect(located.binary).toBe(gitExe)
    expect(located.extraPathDirs).toEqual([binDir])
    expect(readReg).not.toHaveBeenCalled()
  })

  it('进程 PATH 不含 git 时动态读取注册表最新 PATH 命中 git.exe', async () => {
    const root = await newDir()
    const regGitDir = join(root, 'Program Files', 'Git', 'cmd')
    const gitExe = await createFakeGitExe(regGitDir)

    const located = await locateGitBinary({
      platform: 'win32',
      env: { PATH: join(root, 'empty-path') },
      readWindowsRegistryPath: async () => [regGitDir],
      windowsCommonGitDirs: [],
      execWhereWindows: async () => null,
    })

    expect(located.binary).toBe(gitExe)
    expect(located.extraPathDirs).toContain(regGitDir)
  })

  it('进程 PATH 与注册表均不含 git 时回退探测常见 Windows 安装目录', async () => {
    const root = await newDir()
    const localAppData = join(root, 'LocalAppData')
    const commonDir = join(localAppData, 'Programs', 'Git', 'cmd')
    const gitExe = await createFakeGitExe(commonDir)

    const located = await locateGitBinary({
      platform: 'win32',
      env: {
        PATH: join(root, 'empty-path'),
        ProgramFiles: join(root, 'ProgramFiles'),
        'ProgramFiles(x86)': join(root, 'ProgramFilesX86'),
        LOCALAPPDATA: localAppData,
        ProgramData: join(root, 'ProgramData'),
      },
      readWindowsRegistryPath: async () => [],
      execWhereWindows: async () => null,
    })

    expect(located.binary).toBe(gitExe)
    expect(located.extraPathDirs).toContain(commonDir)
  })

  it('所有途径均未找到时抛出 SERVICE_UNAVAILABLE 且不依赖 /bin/sh', async () => {
    const root = await newDir()
    await expect(
      locateGitBinary({
        platform: 'win32',
        env: { PATH: join(root, 'empty-path') },
        readWindowsRegistryPath: async () => [],
        windowsCommonGitDirs: [join(root, 'nonexistent')],
        execWhereWindows: async () => null,
      }),
    ).rejects.toMatchObject({
      name: 'GitError',
      code: 'SERVICE_UNAVAILABLE',
    })
  })
})

describe('createGitManager (win32) 免重启态动态恢复', () => {
  it('首次探测失败不缓存负结果；新装 Git 后同一 GitManager 实例无需重启自动恢复并注入刷新 PATH', async () => {
    const root = await newDir()
    const repoDir = join(root, 'repo')
    await mkdir(repoDir, { recursive: true })
    const gitDir = join(root, 'Program Files', 'Git', 'cmd')
    const pathProbeFile = join(root, 'spawned-path.txt')

    let registryDirs: string[] = []
    const manager = createGitManager({
      home: root,
      platform: 'win32',
      env: { Path: join(root, 'stale-system-path') },
      logger: silentLogger,
      readWindowsRegistryPath: async () => registryDirs,
      windowsCommonGitDirs: [gitDir],
    })

    // 1. 安装 Git 前：应报错 SERVICE_UNAVAILABLE，且不缓存失败状态
    await expect(manager.status({ root: repoDir })).rejects.toBeInstanceOf(GitError)

    // 2. 模拟用户在运行期间执行 winget install Git.Git：写入 git.exe 并更新注册表 PATH
    await createFakeGitExe(
      gitDir,
      `#!/bin/sh
printf '%s' "$PATH" > "${pathProbeFile}"
printf '## main\\0'
`,
    )
    registryDirs = [gitDir]

    // 3. 同一 GitManager 实例直接成功，无需重启服务，且子进程收到刷新后的 PATH
    const status = await manager.status({ root: repoDir })
    expect(status).toMatchObject({ branch: 'main', changes: [] })

    const { readFile } = await import('node:fs/promises')
    const childPath = await readFile(pathProbeFile, 'utf8')
    expect(childPath).toContain(gitDir)
  })

  it('已缓存的 git.exe 被移除后自动失效正缓存并重新定位新路径', async () => {
    const root = await newDir()
    const repoDir = join(root, 'repo')
    await mkdir(repoDir, { recursive: true })
    const oldGitDir = join(root, 'old-git')
    const newGitDir = join(root, 'new-git')
    const oldExe = await createFakeGitExe(oldGitDir)

    let registryDirs = [oldGitDir]
    const manager = createGitManager({
      home: root,
      platform: 'win32',
      env: { PATH: join(root, 'stale-path') },
      logger: silentLogger,
      readWindowsRegistryPath: async () => registryDirs,
      windowsCommonGitDirs: [],
    })

    expect((await manager.status({ root: repoDir })).branch).toBe('main')

    // 模拟旧路径被卸载、新路径安装完成
    await rm(oldExe, { force: true })
    await createFakeGitExe(newGitDir)
    registryDirs = [newGitDir]

    // 首次命中失效缓存抛 SERVICE_UNAVAILABLE 并清缓存，随后立刻恢复到新路径
    await expect(manager.status({ root: repoDir })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    })
    expect((await manager.status({ root: repoDir })).branch).toBe('main')
  })
})
