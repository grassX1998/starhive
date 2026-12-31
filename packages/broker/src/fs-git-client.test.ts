import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createZeroHubTestNode, type ZeroHubTestNode } from './test/zeroHubTestHarness.js'
import { delay, waitFor } from './test-helpers.js'

const nodes: ZeroHubTestNode[] = []

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

async function setup(): Promise<ZeroHubTestNode> {
  const node = await createZeroHubTestNode({
    prefix: 'starhive-broker-fsgit-',
    chatSupported: false,
    timeouts: {
      requestTimeoutMs: 5_000,
    },
  })
  nodes.push(node)
  return node
}

async function tempUploads(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.startsWith('.starhive-upload-'))
}

afterEach(async () => {
  for (const node of nodes.splice(0)) await node.dispose()
})

describe('broker local summary caps', () => {
  it('上报 fs/git，不上报 chat', async () => {
    const node = await setup()
    expect(node.client.buildLocalSummary().caps).toEqual(['fs', 'git'])
    expect(node.workspace.toPeerDirectoryDocument().devices[0]?.caps).toEqual(['fs', 'git'])
  })
})

describe('fs.* 经 Zero-Hub PeerSession 全链路', () => {
  it('writeBegin/chunk/commit → read/stat/list/watch/unwatch', async () => {
    const node = await setup()
    const connection = node.peer

    const filePath = join(node.home, 'hello.txt')
    const begin = await connection.request('fs.writeBegin', {
      path: filePath,
      baseSha256: null,
      size: 5,
    })
    await connection.request('fs.writeChunk', {
      uploadId: begin.uploadId,
      offset: 0,
      data: Buffer.from('hello').toString('base64'),
    })
    const commit = await connection.request('fs.writeCommit', {
      uploadId: begin.uploadId,
    })
    expect(commit.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(await readFile(filePath, 'utf8')).toBe('hello')

    const readResult = await connection.request('fs.read', { path: filePath })
    expect(Buffer.from(readResult.data, 'base64').toString('utf8')).toBe('hello')
    expect(readResult.eof).toBe(true)

    const info = await connection.request('fs.stat', { path: filePath })
    expect(info).toMatchObject({ type: 'file', size: 5, isBinary: false, sha256: commit.sha256 })

    const listing = await connection.request('fs.list', { path: node.home })
    expect(listing.entries.map(entry => entry.name)).toContain('hello.txt')

    const { watchId } = await connection.request('fs.watch', { path: filePath })
    await writeFile(filePath, 'hello again')
    await connection.waitForEvent(
      'fs.changed',
      frame =>
        frame.op === 'fs.changed' &&
        frame.body.watchId === watchId &&
        frame.body.kind === 'modified',
      5_000,
    )
    await connection.request('fs.unwatch', { watchId })

    await connection.request('fs.mkdir', { path: join(node.home, 'nested'), recursive: true })
    await connection.request('fs.rename', {
      from: join(node.home, 'hello.txt'),
      to: join(node.home, 'nested', 'moved.txt'),
    })
    await connection.request('fs.delete', { path: join(node.home, 'nested'), recursive: true })
    await expect(readFile(join(node.home, 'nested', 'moved.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    })

    await expect(
      connection.request('fs.unwatch', { watchId: 'w-missing' }),
    ).rejects.toThrow(/NOT_FOUND/)
  })

  it('sha256 冲突经 PeerSession 返回 CONFLICT', async () => {
    const node = await setup()
    const connection = node.peer

    const filePath = join(node.home, 'conflict.txt')
    await writeFile(filePath, 'base')
    const info = await connection.request('fs.stat', { path: filePath })
    expect(info.sha256).toBeDefined()

    const begin = await connection.request('fs.writeBegin', {
      path: filePath,
      baseSha256: info.sha256 ?? null,
      size: 4,
    })
    await writeFile(filePath, 'changed-externally')
    await connection.request('fs.writeChunk', {
      uploadId: begin.uploadId,
      offset: 0,
      data: Buffer.from('next').toString('base64'),
    })
    await expect(
      connection.request('fs.writeCommit', { uploadId: begin.uploadId }),
    ).rejects.toThrow(/CONFLICT/)
    expect(await readFile(filePath, 'utf8')).toBe('changed-externally')
    expect(await tempUploads(node.home)).toHaveLength(0)
  })
})

describe('git.* 经 Zero-Hub PeerSession 全链路', () => {
  it('status/stage/commit/branches/checkout/diffBase', async () => {
    const node = await setup()
    const connection = node.peer

    const repo = join(node.home, 'repo')
    await mkdir(repo)
    await git(repo, ['init', '-q', '-b', 'main'])
    await git(repo, ['config', 'user.email', 'broker-test@example.com'])
    await git(repo, ['config', 'user.name', 'Broker Test'])

    const empty = await connection.request('git.status', { root: repo })
    expect(empty).toMatchObject({ branch: 'main', changes: [] })

    await writeFile(join(repo, 'app.ts'), 'export const a = 1\n')
    const untracked = await connection.request('git.status', { root: repo })
    expect(untracked.changes).toEqual([
      { path: 'app.ts', index: 'untracked', workingTree: 'untracked', kind: 'untracked' },
    ])

    await connection.request('git.stage', { root: repo, paths: ['app.ts'] })
    await connection.request('git.commit', { root: repo, message: 'feat: app' })
    expect((await connection.request('git.status', { root: repo })).changes).toEqual([])

    const base = await connection.request('git.diffBase', {
      root: repo,
      path: 'app.ts',
      ref: 'HEAD',
    })
    expect(Buffer.from(base.data, 'base64').toString('utf8')).toBe('export const a = 1\n')

    await git(repo, ['branch', 'feature'])
    const branches = await connection.request('git.branches', { root: repo })
    expect(branches).toMatchObject({ current: 'main' })
    expect(branches.branches).toEqual(
      expect.arrayContaining([
        { name: 'main', current: true },
        { name: 'feature', current: false },
      ]),
    )
    await connection.request('git.checkout', { root: repo, branch: 'feature' })
    expect((await connection.request('git.status', { root: repo })).branch).toBe('feature')
  })
})

describe('断线清理', () => {
  it('关闭 watch 并删除未提交的上传临时文件；旧 uploadId 失效', async () => {
    const node = await setup()
    const first = node.peer

    const filePath = join(node.home, 'watched.txt')
    await writeFile(filePath, 'one')
    const begin = await first.request('fs.writeBegin', {
      path: join(node.home, 'pending.txt'),
      baseSha256: null,
      size: 3,
    })
    await first.request('fs.writeChunk', {
      uploadId: begin.uploadId,
      offset: 0,
      data: Buffer.from('abc').toString('base64'),
    })
    await first.request('fs.watch', { path: filePath })
    expect(await tempUploads(node.home)).toHaveLength(1)

    await first.close()

    const second = node.connect()
    await waitFor(
      async () => ((await tempUploads(node.home)).length === 0 ? true : undefined),
      3_000,
      'upload temp cleanup',
    )

    await expect(
      second.request('fs.writeChunk', {
        uploadId: begin.uploadId,
        offset: 0,
        data: Buffer.from('x').toString('base64'),
      }),
    ).rejects.toThrow(/NOT_FOUND/)

    await writeFile(filePath, 'two')
    await delay(300)
    expect(second.events.filter(frame => frame.op === 'fs.changed')).toHaveLength(0)
  })
})

describe('chat.* 尚未实现', () => {
  it('返回 UNSUPPORTED_BY_DEVICE', async () => {
    const node = await setup()
    await expect(node.peer.request('chat.list', {})).rejects.toThrow(/UNSUPPORTED_BY_DEVICE/)
  })
})
