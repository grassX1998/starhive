import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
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
