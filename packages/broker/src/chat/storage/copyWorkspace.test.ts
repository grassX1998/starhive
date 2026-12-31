import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  applyCopyWorkspaceToProject,
  createCopyWorkspace,
  evaluateCopyEligibility,
  removeCopyWorkspace,
  saveCopyBaseManifest,
} from './copyWorkspace.js'
import {
  captureNonGitBaseline,
  computeDirFingerprint,
  scanNonGitDirectory,
} from './nonGitSnapshot.js'

const dirs: string[] = []

async function makeTempDir(prefix = 'starhive-copy-ws-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('copyWorkspace security isolation and depth guard', () => {
  it('applyCopyWorkspaceToProject blocks sensitive project root (<root>/state)', async () => {
    const root = await makeTempDir()
    const worktreesDir = join(root, 'worktrees')
    const stateProject = join(root, 'state', 'secrets-dir')
    await mkdir(stateProject, { recursive: true })
    await writeFile(join(stateProject, 'a.txt'), 'v1\n', 'utf8')

    const { copyPath, manifest } = await createCopyWorkspace(worktreesDir, stateProject)
    await mkdir(join(root, 'state', 'chats', 'chat-sensitive'), { recursive: true })
    await saveCopyBaseManifest(root, 'chat-sensitive', manifest)
    await writeFile(join(copyPath, 'a.txt'), 'v2\n', 'utf8')

    await expect(
      applyCopyWorkspaceToProject(root, 'chat-sensitive', copyPath),
    ).rejects.toThrow(/敏感目录/)
    expect(await readFile(join(stateProject, 'a.txt'), 'utf8')).toBe('v1\n')
  })

  it('applyCopyWorkspaceToProject skips symlink targets and symlink parent dirs on write and delete', async () => {
    const root = await makeTempDir()
    const worktreesDir = join(root, 'worktrees')
    const projectDir = join(root, 'project')
    const outsideDir = join(root, 'outside')
    await mkdir(projectDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(projectDir, 'safe.txt'), 'safe-v1\n', 'utf8')
    await writeFile(join(projectDir, 'del-target.txt'), 'keep\n', 'utf8')
    await writeFile(join(outsideDir, 'secret.txt'), 'outside-original\n', 'utf8')

    const { copyPath, manifest } = await createCopyWorkspace(worktreesDir, projectDir)
    await mkdir(join(root, 'state', 'chats', 'chat-symlink'), { recursive: true })
    await saveCopyBaseManifest(root, 'chat-symlink', manifest)

    // 1. 副本修改合法文件、新增经软链父目录的文件、并删除一个文件
    await writeFile(join(copyPath, 'safe.txt'), 'safe-v2\n', 'utf8')
    await mkdir(join(copyPath, 'linked-dir'), { recursive: true })
    await writeFile(join(copyPath, 'linked-dir', 'secret.txt'), 'pwned\n', 'utf8')
    await rm(join(copyPath, 'del-target.txt'))

    // 2. 主目录将 linked-dir 替换为指向 outsideDir 的软链，将 del-target.txt 替换为软链
    await symlink(outsideDir, join(projectDir, 'linked-dir'))
    await rm(join(projectDir, 'del-target.txt'))
    await symlink(join(outsideDir, 'secret.txt'), join(projectDir, 'del-target.txt'))

    const res = await applyCopyWorkspaceToProject(root, 'chat-symlink', copyPath, {
      overwriteConflicts: true,
    })

    expect(res.written).toEqual(['safe.txt'])
    expect(res.deleted).toEqual([])
    expect(res.conflicts).toEqual(expect.arrayContaining(['linked-dir/secret.txt', 'del-target.txt']))
    expect(await readFile(join(projectDir, 'safe.txt'), 'utf8')).toBe('safe-v2\n')
    expect(await readFile(join(outsideDir, 'secret.txt'), 'utf8')).toBe('outside-original\n')
    expect((await lstat(join(projectDir, 'del-target.txt'))).isSymbolicLink()).toBe(true)
  })

  it('removeCopyWorkspace enforces 2-level copy-* depth, rejects symlinks and non-copy dirs, and deletes valid copy dirs safely', async () => {
    const root = await makeTempDir()
    const worktreesDir = join(root, 'worktrees')
    const projectDir = join(root, 'project')
    const outsideDir = join(root, 'outside')
    await mkdir(join(projectDir, 'node_modules'), { recursive: true })
    await writeFile(join(projectDir, 'node_modules', 'dep.txt'), 'dep-keep\n', 'utf8')
    await writeFile(join(projectDir, 'index.txt'), 'hello\n', 'utf8')
    await mkdir(outsideDir, { recursive: true })

    const { copyPath } = await createCopyWorkspace(worktreesDir, projectDir, {
      symlinkIgnoredDeps: true,
    })
    const slugDir = join(worktreesDir, 'project')
    const gitWtDir = join(slugDir, 'feat-branch-1234')
    const nestedCopyDir = join(copyPath, 'sub')
    const symlinkCopyDir = join(slugDir, 'copy-symlink')
    await mkdir(gitWtDir, { recursive: true })
    await mkdir(nestedCopyDir, { recursive: true })
    await symlink(outsideDir, symlinkCopyDir)

    // 拒绝 1 级 <worktreesDir>/<slug>
    expect(await removeCopyWorkspace(root, null, worktreesDir, slugDir)).toBe(false)
    // 拒绝非 copy- 前缀目录（如 Git worktree）
    expect(await removeCopyWorkspace(root, null, worktreesDir, gitWtDir)).toBe(false)
    // 拒绝 3 级嵌套目录
    expect(await removeCopyWorkspace(root, null, worktreesDir, nestedCopyDir)).toBe(false)
    // 拒绝软链目录
    expect(await removeCopyWorkspace(root, null, worktreesDir, symlinkCopyDir)).toBe(false)
    // 拒绝越界目录
    expect(await removeCopyWorkspace(root, null, worktreesDir, outsideDir)).toBe(false)

    // 所有被拒绝的目标必须完好无损
    await expect(lstat(gitWtDir)).resolves.toBeDefined()
    await expect(lstat(outsideDir)).resolves.toBeDefined()
    await expect(lstat(copyPath)).resolves.toBeDefined()

    // 合法 2 级 copy-* 目录允许删除，且不会穿透删除顶层软链指向的主目录 node_modules
    expect(await removeCopyWorkspace(root, null, worktreesDir, copyPath)).toBe(true)
    await expect(lstat(copyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(projectDir, 'node_modules', 'dep.txt'), 'utf8')).toBe('dep-keep\n')
  })

  it('home/root short-circuits baseline, copy eligibility, createCopyWorkspace, and shallow-scans fingerprint', async () => {
    const base = await makeTempDir('starhive-home-guard-')
    const brokerRoot = join(base, 'broker')
    const worktreesDir = join(brokerRoot, 'worktrees')
    const fakeHome = join(base, 'home')
    await mkdir(join(fakeHome, 'Library', 'Messages'), { recursive: true })
    await mkdir(join(fakeHome, 'sub'), { recursive: true })
    await writeFile(join(fakeHome, 'top.txt'), 'hello\n', 'utf8')
    await writeFile(join(fakeHome, '.zsh_history'), 'secret-cmd\n', 'utf8')
    await writeFile(join(fakeHome, 'Library', 'Messages', 'chat.db'), 'tcc\n', 'utf8')
    await writeFile(join(fakeHome, 'sub', 'nested.txt'), 'nested\n', 'utf8')

    // 1. scanNonGitDirectory 对主目录降级浅层扫描：仅扫顶层非隐藏文件，绝不进子目录
    const scannedHome = await scanNonGitDirectory(fakeHome, 100, {
      homeDir: fakeHome,
      platform: 'darwin',
    })
    expect(scannedHome.entries.map(e => e.relPath)).toEqual(['top.txt'])

    // 2. computeDirFingerprint 忽略子目录变更，仅响应顶层常规文件
    const fp1 = await computeDirFingerprint(fakeHome, { homeDir: fakeHome, platform: 'darwin' })
    await writeFile(join(fakeHome, 'Library', 'Messages', 'chat.db'), 'changed\n', 'utf8')
    const fp2 = await computeDirFingerprint(fakeHome, { homeDir: fakeHome, platform: 'darwin' })
    expect(fp2).toBe(fp1)

    // 3. captureNonGitBaseline 遇主目录直接短路写 skipped=true，不创建 backups/
    await mkdir(join(brokerRoot, 'state', 'chats', 'chat-home'), { recursive: true })
    const manifest = await captureNonGitBaseline(brokerRoot, 'chat-home', fakeHome, {
      homeDir: fakeHome,
      platform: 'darwin',
    })
    expect(manifest.skipped).toBe(true)
    expect(manifest.files).toEqual({})
    expect(manifest.backupBytes).toBe(0)
    await expect(lstat(join(brokerRoot, 'state', 'chats', 'chat-home', 'backups'))).rejects.toMatchObject({
      code: 'ENOENT',
    })

    // 4. evaluateCopyEligibility 与 createCopyWorkspace 零扫描直接拒绝主目录
    const elig = await evaluateCopyEligibility(fakeHome, {
      root: brokerRoot,
      home: fakeHome,
      platform: 'darwin',
    })
    expect(elig.eligible).toBe(false)
    expect(elig.fileCount).toBe(0)
    await expect(
      createCopyWorkspace(worktreesDir, fakeHome, {
        root: brokerRoot,
        home: fakeHome,
        platform: 'darwin',
      }),
    ).rejects.toThrow(/用户主目录或系统根目录不支持副本隔离模式/)
  })

  it('darwin: scanNonGitDirectory 与 assertNoSensitiveSymlinksInSource 跳过 TCC/敏感目录且不误伤显式子项目', async () => {
    const base = await makeTempDir('starhive-tcc-scan-')
    const brokerRoot = join(base, 'broker')
    const worktreesDir = join(brokerRoot, 'worktrees')
    const fakeHome = join(base, 'Users', 'alice')
    const brokerStateInHome = join(fakeHome, '.local', 'share', 'starhive-broker2', 'state')
    const explicitRepo = join(fakeHome, 'Documents', 'my-repo')
    await mkdir(join(fakeHome, 'Library', 'Photos'), { recursive: true })
    await mkdir(join(fakeHome, 'Library', 'Logs'), { recursive: true })
    await mkdir(brokerStateInHome, { recursive: true })
    await mkdir(join(explicitRepo, 'src', 'Library'), { recursive: true })
    await writeFile(join(fakeHome, 'Library', 'Photos', 'p.jpg'), 'photo\n', 'utf8')
    await writeFile(join(fakeHome, 'Library', 'Logs', 'app.log'), 'log\n', 'utf8')
    await writeFile(join(brokerStateInHome, 'token.json'), 'secret\n', 'utf8')
    await writeFile(join(explicitRepo, 'src', 'Library', 'util.ts'), 'export const x = 1\n', 'utf8')
    // 在被跳过的 Library/Photos 内放一个指向 state 的软链：若过滤器生效，遍历不会进入 Library
    await symlink(join(brokerStateInHome, 'token.json'), join(fakeHome, 'Library', 'Photos', 'leak-link'))

    // 扫描 ~/Library 时：跳过 Photos，保留 Logs
    const libScan = await scanNonGitDirectory(join(fakeHome, 'Library'), 100, {
      homeDir: fakeHome,
      platform: 'darwin',
    })
    expect(libScan.entries.map(e => e.relPath)).toEqual(['Logs/app.log'])

    // 扫描 Users/（主目录父级）时：跳过 ~/Library、~/Documents 与 ~/.local/share/starhive-broker2/state
    const usersScan = await scanNonGitDirectory(join(base, 'Users'), 100, {
      homeDir: fakeHome,
      platform: 'darwin',
    })
    expect(usersScan.entries).toEqual([])

    // createCopyWorkspace 扫描 Users/ 时不会进入 ~/Library/Photos 触碰其中的软链
    await writeFile(join(fakeHome, 'readme.txt'), 'ok\n', 'utf8')
    const usersCopy = await createCopyWorkspace(worktreesDir, join(base, 'Users'), {
      root: brokerRoot,
      home: fakeHome,
      platform: 'darwin',
    })
    expect(Object.keys(usersCopy.manifest.files)).toEqual(['alice/readme.txt'])

    // 显式定位到 ~/Documents/my-repo 时，src/Library 不被误伤
    const repoScan = await scanNonGitDirectory(explicitRepo, 100, {
      homeDir: fakeHome,
      platform: 'darwin',
    })
    expect(repoScan.entries.map(e => e.relPath)).toEqual(['src/Library/util.ts'])
  })
})
