import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { assertPathAllowed } from '../shared/sensitivePaths.js'
import { GitError, createGitManager, normalizeGitPath, type GitManager } from './runner.js'

const dirs: string[] = []

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-broker-git-'))
  dirs.push(dir)
  return dir
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

async function createRepo(): Promise<string> {
  const dir = await newDir()
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'broker-test@example.com'])
  await git(dir, ['config', 'user.name', 'Broker Test'])
  await writeFile(join(dir, 'a.txt'), 'base\n')
  await git(dir, ['add', '--', 'a.txt'])
  await git(dir, ['commit', '-q', '-m', 'initial'])
  return dir
}

function createManager(home: string, env: NodeJS.ProcessEnv = process.env): GitManager {
  return createGitManager({ home, env, logger: silentLogger })
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('git.status / stage / unstage / commit', () => {
  it('干净仓库、修改、未跟踪与暂存/取消暂存', async () => {
    const repo = await createRepo()
    const manager = createManager(repo)

    const clean = await manager.status({ root: repo })
    expect(clean).toMatchObject({ branch: 'main', ahead: 0, behind: 0, changes: [] })

    await writeFile(join(repo, 'a.txt'), 'changed\n')
    await writeFile(join(repo, 'untracked.txt'), 'new\n')
    const dirty = await manager.status({ root: repo })
    expect(dirty.changes).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', index: 'unmodified', workingTree: 'modified', kind: 'modified' },
        {
          path: 'untracked.txt',
          index: 'untracked',
          workingTree: 'untracked',
          kind: 'untracked',
        },
      ]),
    )

    await manager.stage({ root: repo, paths: ['a.txt', 'untracked.txt'] })
    const staged = await manager.status({ root: repo })
    expect(staged.changes).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', index: 'modified', workingTree: 'unmodified', kind: 'modified' },
        { path: 'untracked.txt', index: 'added', workingTree: 'unmodified', kind: 'added' },
      ]),
    )

    await manager.unstage({ root: repo, paths: ['a.txt', 'untracked.txt'] })
    const unstaged = await manager.status({ root: repo })
    expect(unstaged.changes).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', index: 'unmodified', workingTree: 'modified', kind: 'modified' },
        {
          path: 'untracked.txt',
          index: 'untracked',
          workingTree: 'untracked',
          kind: 'untracked',
        },
      ]),
    )
  })

  it('commit 后工作区干净且提交说明被记录', async () => {
    const repo = await createRepo()
    const manager = createManager(repo)
    await writeFile(join(repo, 'a.txt'), 'next\n')
    await manager.stage({ root: repo, paths: ['a.txt'] })
    await manager.commit({ root: repo, message: 'feat: update a' })

    expect((await manager.status({ root: repo })).changes).toEqual([])
    expect((await git(repo, ['log', '-1', '--pretty=%B'])).trim()).toBe('feat: update a')
  })

  it('空仓库中 unstage 使用 rm --cached 回退', async () => {
    const repo = await newDir()
    await git(repo, ['init', '-q', '-b', 'main'])
    await git(repo, ['config', 'user.email', 'broker-test@example.com'])
    await git(repo, ['config', 'user.name', 'Broker Test'])
    await writeFile(join(repo, 'first.txt'), 'x\n')
    const manager = createManager(repo)

    await manager.stage({ root: repo, paths: ['first.txt'] })
    await manager.unstage({ root: repo, paths: ['first.txt'] })
    const status = await manager.status({ root: repo })
    expect(status.branch).toBe('main')
    expect(status.changes[0]).toMatchObject({ path: 'first.txt', kind: 'untracked' })
  })
})

describe('git.discard', () => {
  it('恢复已跟踪文件的修改、恢复删除、删除未跟踪文件', async () => {
    const repo = await createRepo()
    const manager = createManager(repo)
    await writeFile(join(repo, 'a.txt'), 'modified\n')
    await writeFile(join(repo, 'untracked.txt'), 'new\n')

    await manager.discard({ root: repo, paths: ['a.txt', 'untracked.txt'] })
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('base\n')
    await expect(stat(join(repo, 'untracked.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

    await rm(join(repo, 'a.txt'))
    await manager.discard({ root: repo, paths: ['a.txt'] })
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('base\n')
  })

  it('在子目录 root 下正确换算 repo 相对 porcelain 路径且不倍增路径、不越界误删', async () => {
    const repo = await createRepo()
    const subRoot = join(repo, 'apps', 'web')
    const decoyDir = join(subRoot, 'apps', 'web')
    await mkdir(decoyDir, { recursive: true })
    await writeFile(join(subRoot, 'tracked.txt'), 'orig-sub\n')
    await writeFile(join(subRoot, 'rename-src.txt'), 'rename-body\n')
    await writeFile(join(repo, 'outside.txt'), 'outside-orig\n')
    await git(repo, ['add', '--', 'apps/web/tracked.txt', 'apps/web/rename-src.txt', 'outside.txt'])
    await git(repo, ['commit', '-m', 'add subproject files'])

    // 预置同名倍增路径诱饵文件（若误用 join(root, porcelainPath) 将会误删这些诱饵）
    await writeFile(join(decoyDir, 'untracked.txt'), 'decoy-keep-1\n')
    await writeFile(join(decoyDir, 'staged-new.txt'), 'decoy-keep-2\n')

    // 子目录内：修改已跟踪文件、新增未跟踪文件、暂存新增文件、子目录内重命名、跨边界从仓库根 mv 进子目录
    await writeFile(join(subRoot, 'tracked.txt'), 'dirty-sub\n')
    await writeFile(join(subRoot, 'untracked.txt'), 'drop-me\n')
    await writeFile(join(subRoot, 'staged-new.txt'), 'drop-staged\n')
    await git(repo, ['add', '--', 'apps/web/staged-new.txt'])
    await git(repo, ['mv', 'apps/web/rename-src.txt', 'apps/web/rename-dst.txt'])
    await git(repo, ['mv', 'outside.txt', 'apps/web/moved-in.txt'])

    const manager = createManager(repo)
    await manager.discard({
      root: subRoot,
      paths: ['tracked.txt', 'untracked.txt', 'staged-new.txt', 'rename-src.txt', 'rename-dst.txt', 'moved-in.txt'],
    })

    // 子目录内的改动全部正确回滚/删除
    expect(await readFile(join(subRoot, 'tracked.txt'), 'utf8')).toBe('orig-sub\n')
    await expect(stat(join(subRoot, 'untracked.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(subRoot, 'staged-new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(subRoot, 'rename-dst.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(subRoot, 'rename-src.txt'), 'utf8')).toBe('rename-body\n')
    await expect(stat(join(subRoot, 'moved-in.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

    // 倍增路径诱饵文件完好无损，且未越界写回子目录外的 outside.txt
    expect(await readFile(join(decoyDir, 'untracked.txt'), 'utf8')).toBe('decoy-keep-1\n')
    expect(await readFile(join(decoyDir, 'staged-new.txt'), 'utf8')).toBe('decoy-keep-2\n')
    await expect(stat(join(repo, 'outside.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('git.diffBase', () => {
  it('HEAD/INDEX 基准内容、未跟踪文件为空、支持分块', async () => {
    const repo = await createRepo()
    const manager = createManager(repo)

    const head = await manager.diffBase({ root: repo, path: 'a.txt', ref: 'HEAD' })
    expect(head).toEqual({ data: Buffer.from('base\n').toString('base64'), eof: true, totalSize: 5 })

    const index = await manager.diffBase({ root: repo, path: 'a.txt', ref: 'INDEX' })
    expect(index).toEqual(head)

    await writeFile(join(repo, 'a.txt'), 'working tree\n')
    await manager.stage({ root: repo, paths: ['a.txt'] })
    const stagedIndex = await manager.diffBase({ root: repo, path: 'a.txt', ref: 'INDEX' })
    expect(Buffer.from(stagedIndex.data, 'base64').toString('utf8')).toBe('working tree\n')
    const stillHead = await manager.diffBase({ root: repo, path: 'a.txt', ref: 'HEAD' })
    expect(Buffer.from(stillHead.data, 'base64').toString('utf8')).toBe('base\n')

    const missing = await manager.diffBase({ root: repo, path: 'untracked.txt', ref: 'HEAD' })
    expect(missing).toEqual({ data: '', eof: true, totalSize: 0 })

    const chunked = await manager.diffBase({
      root: repo,
      path: 'a.txt',
      ref: 'INDEX',
      offset: 0,
      length: 6,
    })
    expect(chunked).toEqual({
      data: Buffer.from('workin').toString('base64'),
      eof: false,
      totalSize: Buffer.byteLength('working tree\n'),
    })
  })

  it('超过可编辑上限的 blob 返回 BAD_REQUEST', async () => {
    const repo = await createRepo()
    const large = Buffer.alloc(MAX_EDITABLE_FILE_BYTES + 1, 0x61)
    await writeFile(join(repo, 'large.bin'), large)
    const manager = createManager(repo)
    await expect(
      manager.diffBase({ root: repo, path: 'large.bin', ref: 'INDEX' }),
    ).resolves.toEqual({ data: '', eof: true, totalSize: 0 })
    await manager.stage({ root: repo, paths: ['large.bin'] })
    await expect(
      manager.diffBase({ root: repo, path: 'large.bin', ref: 'INDEX' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('子目录未跟踪文件与空仓库（无 HEAD）新增文件均返回空基线而不报 NOT_FOUND', async () => {
    const repo = await newDir()
    await git(repo, ['init', '-q', '-b', 'main'])
    await git(repo, ['config', 'user.email', 'broker-test@example.com'])
    await git(repo, ['config', 'user.name', 'Broker Test'])
    const nestedDir = join(repo, 'src', 'TankGateway')
    await import('node:fs/promises').then(fs => fs.mkdir(nestedDir, { recursive: true }))
    await writeFile(join(nestedDir, 'NewFile.cs'), 'class NewFile {}\n')
    const manager = createManager(repo)

    await expect(
      manager.diffBase({ root: repo, path: 'src/TankGateway/NewFile.cs', ref: 'INDEX' }),
    ).resolves.toEqual({ data: '', eof: true, totalSize: 0 })
    await expect(
      manager.diffBase({ root: repo, path: 'src/TankGateway/NewFile.cs', ref: 'HEAD' }),
    ).resolves.toEqual({ data: '', eof: true, totalSize: 0 })

    await manager.stage({ root: repo, paths: ['src/TankGateway/NewFile.cs'] })
    await expect(
      manager.diffBase({ root: repo, path: 'src/TankGateway/NewFile.cs', ref: 'HEAD' }),
    ).resolves.toEqual({ data: '', eof: true, totalSize: 0 })
  })
})

describe('git.branches / checkout', () => {
  it('列出本地与远端分支并切换', async () => {
    const repo = await createRepo()
    await git(repo, ['branch', 'feat/编辑器'])
    await git(repo, ['remote', 'add', 'origin', 'https://example.invalid/repo.git'])
    await git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    const manager = createManager(repo)

    const list = await manager.branches({ root: repo })
    expect(list.current).toBe('main')
    expect(list.branches).toEqual(
      expect.arrayContaining([
        { name: 'main', current: true },
        { name: 'feat/编辑器', current: false },
        { name: 'origin/main', current: false, remote: true },
      ]),
    )

    await manager.checkout({ root: repo, branch: 'feat/编辑器' })
    expect((await manager.status({ root: repo })).branch).toBe('feat/编辑器')
    await expect(
      manager.checkout({ root: repo, branch: '--detach' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })
})

describe('编码与并发', () => {
  it('没有 LANG/LC_* 的环境下中文文件名仍正确解析', async () => {
    const repo = await createRepo()
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.LANG
    delete env.LC_ALL
    delete env.LC_CTYPE
    await writeFile(join(repo, '中文 文件.txt'), '内容\n')
    const manager = createManager(repo, env)

    const status = await manager.status({ root: repo })
    expect(status.changes.map(change => change.path)).toContain('中文 文件.txt')
  })

  it('index.lock 存在时返回 CONFLICT 且不删除锁文件', async () => {
    const repo = await createRepo()
    const manager = createManager(repo)
    const lockPath = join(repo, '.git', 'index.lock')
    await writeFile(lockPath, '')

    await expect(manager.stage({ root: repo, paths: ['a.txt'] })).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect((await stat(lockPath)).isFile()).toBe(true)
  })

  it('同一仓库的并发写命令全部成功（串行互斥）', async () => {
    const repo = await createRepo()
    await writeFile(join(repo, 'b.txt'), 'b\n')
    await writeFile(join(repo, 'c.txt'), 'c\n')
    const manager = createManager(repo)

    await Promise.all([
      manager.stage({ root: repo, paths: ['b.txt'] }),
      manager.stage({ root: repo, paths: ['c.txt'] }),
    ])
    const changes = (await manager.status({ root: repo })).changes
    expect(changes.map(change => change.path).sort()).toEqual(['b.txt', 'c.txt'])
  })
})

describe('路径与仓库校验', () => {
  it('拒绝越出仓库根的路径', () => {
    expect(() => normalizeGitPath('/repo/root', '../etc/passwd')).toThrow(GitError)
    expect(() => normalizeGitPath('/repo/root', '/etc/passwd')).toThrow(GitError)
    expect(normalizeGitPath('/repo/root', 'src/a.ts')).toBe('src/a.ts')
    expect(normalizeGitPath('/repo/root', '/repo/root/src/a.ts')).toBe('src/a.ts')
  })

  it('非 git 仓库返回 BAD_REQUEST', async () => {
    const dir = await newDir()
    const manager = createManager(dir)
    await expect(manager.status({ root: dir })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })
})

describe('敏感目录防护（git.* / initProject / worktreeRemove / symlink）', () => {
  it('拦截 <brokerRoot>/state、starhive-net、starhive-hub 及其 symlink 上的 git 操作且不生成 .git', async () => {
    const home = await newDir()
    const brokerRoot = join(home, 'custom-broker')
    const stateDir = join(brokerRoot, 'state')
    const netDir = join(home, '.local', 'share', 'starhive-net')
    const hubDir = join(home, '.config', 'starhive-hub')
    const repo = await createRepo()
    await mkdir(stateDir, { recursive: true })
    await mkdir(netDir, { recursive: true })
    await mkdir(hubDir, { recursive: true })
    await writeFile(join(stateDir, 'identity.json'), '{"secret":"s1"}')
    await writeFile(join(netDir, 'node.key'), 'net-secret')
    await writeFile(join(hubDir, 'hub.key'), 'hub-secret')

    const stateLink = join(home, 'link-state')
    const netLink = join(home, 'link-net')
    const ancestorLink = join(home, 'link-broker')
    await symlink(stateDir, stateLink)
    await symlink(netDir, netLink)
    await symlink(brokerRoot, ancestorLink)

    const manager = createGitManager({
      home,
      deniedRoots: [stateDir],
      logger: silentLogger,
    })

    for (const target of [stateDir, netDir, hubDir, stateLink, netLink]) {
      await expect(manager.initProject!({ projectPath: target })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      })
      await expect(manager.initRepo!(target)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(manager.status({ root: target })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(manager.stage({ root: target, paths: ['identity.json'] })).rejects.toMatchObject(
        { code: 'UNAUTHORIZED' },
      )
      await expect(
        manager.diffBase({ root: target, path: 'identity.json', ref: 'INDEX' }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(
        manager.discard({ root: target, paths: ['identity.json'] }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(
        manager.worktreeRemove({ root: repo, path: target, force: true }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(stat(join(target, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
    }

    // 包含敏感目录的祖先目录及其 symlink 禁止 initProject / initRepo / worktreeRemove
    for (const ancestor of [brokerRoot, join(home, '.local', 'share'), ancestorLink]) {
      await expect(manager.initProject!({ projectPath: ancestor })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      })
      await expect(manager.initRepo!(ancestor)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(
        manager.worktreeRemove({ root: repo, path: ancestor, force: true }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(stat(join(ancestor, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
    }

    // 外层仓库试图通过相对路径 stage / diffBase / discard 敏感文件或祖先目录均应被拦截
    await git(home, ['init', '-q', '-b', 'main'])
    await expect(
      manager.stage({ root: home, paths: ['custom-broker/state/identity.json'] }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      manager.diffBase({ root: home, path: '.local/share/starhive-net/node.key', ref: 'INDEX' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      manager.discard({ root: home, paths: ['custom-broker'] }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 外部目录通过 .git 文件指向敏感目录内的 gitdir 时，写操作（git-common-dir 校验）应被拦截
    const hiddenGitDir = join(stateDir, 'hidden.git')
    await mkdir(hiddenGitDir, { recursive: true })
    await git(hiddenGitDir, ['init', '--bare', '-q'])
    const spoofRepo = join(home, 'spoof-repo')
    await mkdir(spoofRepo, { recursive: true })
    await writeFile(join(spoofRepo, '.git'), `gitdir: ${hiddenGitDir}\n`)
    await writeFile(join(spoofRepo, 'x.txt'), 'x')
    await expect(
      manager.stage({ root: spoofRepo, paths: ['x.txt'] }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 确认敏感文件内容完好无损
    expect(await readFile(join(stateDir, 'identity.json'), 'utf8')).toBe('{"secret":"s1"}')
    expect(await readFile(join(netDir, 'node.key'), 'utf8')).toBe('net-secret')
    expect(await readFile(join(hubDir, 'hub.key'), 'utf8')).toBe('hub-secret')
  })

  it('豁免受控 device-workspace 全生命周期 Git 操作，同时拦截路径穿越、符号链接逃逸与普通敏感路径', async () => {
    const home = await newDir()
    const brokerRoot = join(home, 'custom-broker')
    const stateDir = join(brokerRoot, 'state')
    const deviceWorkspace = join(stateDir, 'device-workspace')
    const defaultDeviceWorkspace = join(home, '.local', 'share', 'starhive-broker2', 'state', 'device-workspace')
    const worktreesDir = join(brokerRoot, 'worktrees')
    await mkdir(deviceWorkspace, { recursive: true })
    await mkdir(defaultDeviceWorkspace, { recursive: true })
    await writeFile(join(stateDir, 'identity.json'), '{"secret":"s-dw"}')
    await mkdir(join(stateDir, 'device-workspace-evil'), { recursive: true })

    const manager = createGitManager({
      home,
      worktreesDir,
      deniedRoots: [stateDir],
      allowedRoots: [deviceWorkspace],
      logger: silentLogger,
    })

    // 1. 自定义 brokerRoot 与默认 brokerRoot 下的 device-workspace 均允许 initRepo / status / worktree / mergeLocal / worktreeRemove / branchDelete
    const initDefault = await manager.initRepo!(defaultDeviceWorkspace)
    expect(initDefault.initialized).toBe(true)

    const initCustom = await manager.initRepo!(deviceWorkspace)
    expect(initCustom.initialized).toBe(true)
    await git(deviceWorkspace, ['config', 'user.email', 'broker-test@example.com'])
    await git(deviceWorkspace, ['config', 'user.name', 'Broker Test'])
    await writeFile(join(deviceWorkspace, 'README.md'), '# Device Workspace\n')
    await manager.stage({ root: deviceWorkspace, paths: ['README.md'] })
    await manager.commit({ root: deviceWorkspace, message: 'docs: add readme' })
    expect((await manager.status({ root: deviceWorkspace })).changes).toHaveLength(0)

    const wt = await manager.worktreeCreate({
      root: deviceWorkspace,
      baseRef: initCustom.branch ?? 'main',
      branch: 'task/dev-ops-1',
    })
    await mkdir(join(wt.path, 'notes'), { recursive: true })
    await writeFile(join(wt.path, 'notes', 'check.txt'), 'ok\n')
    await manager.stage({ root: wt.path, paths: ['notes/check.txt'] })
    await manager.commit({ root: wt.path, message: 'feat: device check' })
    const diff = await manager.diffBase({ root: wt.path, path: 'notes/check.txt', ref: 'HEAD' })
    expect(Buffer.from(diff.data, 'base64').toString('utf8')).toBe('ok\n')

    const merged = await manager.mergeLocal!({
      repoRoot: deviceWorkspace,
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: wt.baseBranch,
    })
    expect(merged.merged).toBe(true)

    const check = await manager.mergeCheck({
      root: wt.path,
      branch: wt.branch,
      baseRef: wt.baseBranch,
    })
    expect(check.isAncestor).toBe(true)

    await manager.worktreeRemove({ root: deviceWorkspace, path: wt.path, force: true })
    await manager.branchDelete({ root: deviceWorkspace, branch: wt.branch, force: true })

    // 2. 拦截路径穿越、兄弟目录前缀碰撞、内部 symlink 逃逸与普通 state 敏感路径
    const escapeLink = join(deviceWorkspace, 'escape-identity.json')
    const escapeDirLink = join(deviceWorkspace, 'escape-state-dir')
    await symlink(join(stateDir, 'identity.json'), escapeLink)
    await symlink(stateDir, escapeDirLink)

    for (const badTarget of [
      join(deviceWorkspace, '..', 'identity.json'),
      join(deviceWorkspace, '..'),
      join(stateDir, 'device-workspace-evil'),
      escapeDirLink,
      stateDir,
    ]) {
      await expect(manager.status({ root: badTarget })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }
    await expect(
      manager.stage({ root: deviceWorkspace, paths: ['escape-identity.json'] }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      manager.diffBase({ root: deviceWorkspace, path: 'escape-identity.json', ref: 'INDEX' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      manager.discard({ root: deviceWorkspace, paths: ['escape-state-dir'] }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 3. 若 device-workspace 本身被替换为指向 state 的 symlink，豁免失效并拦截
    const spoofedRoot = join(home, 'spoofed-broker')
    const spoofedState = join(spoofedRoot, 'state')
    const spoofedDw = join(spoofedState, 'device-workspace')
    await mkdir(spoofedState, { recursive: true })
    await symlink(spoofedState, spoofedDw)
    const spoofedMgr = createGitManager({
      home,
      deniedRoots: [spoofedState],
      allowedRoots: [spoofedDw],
      logger: silentLogger,
    })
    await expect(spoofedMgr.status({ root: spoofedDw })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })

    // 4. 未传 allowedRoots（如 FsManager）时继续严格拦截 device-workspace
    await expect(assertPathAllowed(deviceWorkspace, [stateDir])).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
  })
})
