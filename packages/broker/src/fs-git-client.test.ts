import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { enrollDevice } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'
import { createBroker, type Broker } from './index.js'
import { silentLogger } from './log.js'
import { delay, disposeTmuxServer, uniqueTmuxSocket, waitFor } from './test-helpers.js'

interface Context {
  gateway: FakeGateway
  root: string
  home: string
  tmuxSocket: string
  broker: Broker
}

const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

async function setup(): Promise<Context> {
  const gateway = new FakeGateway()
  gateways.push(gateway)
  const url = await gateway.start()

  const root = await newDir('starhive-broker-fsgit-root-')
  const home = await newDir('starhive-broker-fsgit-home-')
  const tmuxSocket = uniqueTmuxSocket('sh2fsgit')
  sockets.push(tmuxSocket)
  await enrollDevice({ gatewayUrl: url, token: gateway.token, root })

  const broker = createBroker({
    root,
    home,
    tmuxSocket,
    logger: silentLogger,
    toolsDetector: async () => ({ codex: false, claude: false, opencode: false }),
    tailnetDetector: async () => null,
    timeouts: {
      reconnectMinMs: 60,
      reconnectMaxMs: 500,
      requestTimeoutMs: 5_000,
    },
  })
  brokers.push(broker)
  await broker.start()
  return { gateway, root, home, tmuxSocket, broker }
}

async function tempUploads(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.startsWith('.starhive-upload-'))
}

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('broker hello caps', () => {
  it('上报 fs/git，不上报 chat', async () => {
    const context = await setup()
    const connection = await context.gateway.waitForConnection(0, 5_000)
    const hello = await connection.waitForHello(5_000)
    expect(hello.caps).toEqual(['fs', 'git'])
  })
})

describe('fs.* 经 WS 全链路', () => {
  it('writeBegin/chunk/commit → read/stat/list/watch/unwatch', async () => {
    const context = await setup()
    const connection = await context.gateway.waitForConnection(0, 5_000)
    await connection.waitForHello(5_000)

    const filePath = join(context.home, 'hello.txt')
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

    const listing = await connection.request('fs.list', { path: context.home })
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

    await connection.request('fs.mkdir', { path: join(context.home, 'nested'), recursive: true })
    await connection.request('fs.rename', {
      from: join(context.home, 'hello.txt'),
      to: join(context.home, 'nested', 'moved.txt'),
    })
    await connection.request('fs.delete', { path: join(context.home, 'nested'), recursive: true })
    await expect(readFile(join(context.home, 'nested', 'moved.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    })

    await expect(
      connection.request('fs.unwatch', { watchId: 'w-missing' }),
    ).rejects.toThrow(/NOT_FOUND/)
  })

  it('sha256 冲突经 WS 返回 CONFLICT', async () => {
    const context = await setup()
    const connection = await context.gateway.waitForConnection(0, 5_000)
    await connection.waitForHello(5_000)

    const filePath = join(context.home, 'conflict.txt')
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
    expect(await tempUploads(context.home)).toHaveLength(0)
  })
})

describe('git.* 经 WS 全链路', () => {
  it('status/stage/commit/branches/checkout/diffBase', async () => {
    const context = await setup()
    const connection = await context.gateway.waitForConnection(0, 5_000)
    await connection.waitForHello(5_000)

    const repo = join(context.home, 'repo')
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
    const context = await setup()
    const first = await context.gateway.waitForConnection(0, 5_000)
    await first.waitForHello(5_000)

    const filePath = join(context.home, 'watched.txt')
    await writeFile(filePath, 'one')
    const begin = await first.request('fs.writeBegin', {
      path: join(context.home, 'pending.txt'),
      baseSha256: null,
      size: 3,
    })
    await first.request('fs.writeChunk', {
      uploadId: begin.uploadId,
      offset: 0,
      data: Buffer.from('abc').toString('base64'),
    })
    await first.request('fs.watch', { path: filePath })
    expect(await tempUploads(context.home)).toHaveLength(1)

    first.terminate()

    const second = await context.gateway.waitForConnection(1, 5_000)
    await second.waitForHello(5_000)
    await waitFor(
      async () => ((await tempUploads(context.home)).length === 0 ? true : undefined),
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
    const context = await setup()
    const connection = await context.gateway.waitForConnection(0, 5_000)
    await connection.waitForHello(5_000)
    await expect(connection.request('chat.list', {})).rejects.toThrow(/UNSUPPORTED_BY_DEVICE/)
  })
})
