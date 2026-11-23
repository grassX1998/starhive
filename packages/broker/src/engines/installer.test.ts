import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { packTarGz } from '@starhive/release'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { waitFor } from '../test-helpers.js'
import { EngineError, createEngineManager, type EngineManager } from './installer.js'

const temps: string[] = []
const servers: Server[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-engine-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

// ---------------------------------------------------------------------------
// tar 夹具
// ---------------------------------------------------------------------------

function writeOctal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(`${value.toString(8).padStart(width - 1, '0')}\0`, offset, width, 'ascii')
}

interface RawEntry {
  name: string
  type?: string
  data?: Buffer | string
  mode?: number
  linkname?: string
}

function rawHeader(entry: RawEntry, size: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(entry.name, 0, 100, 'utf8')
  writeOctal(header, 100, 8, entry.mode ?? 0o644)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write(entry.type ?? '0', 156, 1, 'ascii')
  if (entry.linkname !== undefined) header.write(entry.linkname, 157, 100, 'utf8')
  header.write('ustar\0', 257, 6, 'binary')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  return header
}

function buildTgz(entries: readonly RawEntry[]): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '')
    chunks.push(rawHeader(entry, data.length))
    chunks.push(data)
    const padding = (512 - (data.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

function integrityOf(tgz: Buffer): string {
  return `sha512-${createHash('sha512').update(tgz).digest('base64')}`
}

interface FixtureServer {
  url: string
  requests: number
  /** 下一次请求中断（只发一半后 destroy）。 */
  interruptNext: boolean
}

async function serve(tgz: Buffer): Promise<FixtureServer> {
  const fixture: FixtureServer = { url: '', requests: 0, interruptNext: false }
  const server = createServer((request, response) => {
    fixture.requests += 1
    if (fixture.interruptNext) {
      fixture.interruptNext = false
      response.writeHead(200, { 'content-length': String(tgz.byteLength) })
      response.write(tgz.subarray(0, Math.floor(tgz.byteLength / 2)))
      setTimeout(() => response.destroy(), 10)
      return
    }
    response.writeHead(200, { 'content-length': String(tgz.byteLength) })
    response.end(tgz)
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  fixture.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/pkg.tgz`
  return fixture
}

async function makeEngineTgz(binPath = 'package/bin/engine'): Promise<Buffer> {
  const src = await tempDir()
  const binDir = join(src, ...binPath.split('/').slice(0, -1))
  await mkdir(binDir, { recursive: true })
  await writeFile(join(src, ...binPath.split('/')), '#!/bin/sh\necho engine\n', { mode: 0o755 })
  await writeFile(join(src, 'package.json'), '{"name":"fixture-engine"}\n')
  return packTarGz({ srcDir: src })
}

function lockFor(url: string, integrity: string, options: { version?: string } = {}) {
  return {
    claude: {
      'linux-x64': {
        version: options.version ?? '1.0.0',
        tarballUrl: url,
        integrity,
        bin: 'package/bin/engine',
        unpackedSize: 4096,
      },
    },
  }
}

function makeManager(root: string, lock: ReturnType<typeof lockFor>): EngineManager {
  return createEngineManager({
    root,
    platform: 'linux-x64',
    lock,
    allowTestUrls: true,
    logger: silentLogger,
    downloadTimeoutMs: 5_000,
  })
}

async function listEngineDir(root: string, engine = 'claude'): Promise<string[]> {
  try {
    return await readdir(join(root, 'engines', engine))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

describe('engine installer', () => {
  it('下载、校验 integrity、安全解包并原子发布，保留可执行位', async () => {
    const tgz = await makeEngineTgz()
    const fixture = await serve(tgz)
    const root = await tempDir()
    const manager = makeManager(root, lockFor(fixture.url, integrityOf(tgz)))

    await manager.scan()
    expect(manager.statusOf('claude').status).toBe('missing')

    await expect(manager.ensure('claude', '1.0.0')).resolves.toBe('accepted')
    await manager.waitForIdle()

    const status = manager.statusOf('claude')
    expect(status).toMatchObject({ status: 'ready', activeVersion: '1.0.0' })
    const installed = manager.installed('claude')
    expect(installed).not.toBeNull()
    const bin = installed!.binPath
    expect((await stat(bin)).mode & 0o111).not.toBe(0)
    expect(await listEngineDir(root)).toEqual(['1.0.0'])
  })

  it('只接受锁表版本，其余返回 BAD_REQUEST', async () => {
    const root = await tempDir()
    const manager = makeManager(root, lockFor('http://127.0.0.1:9/x.tgz', integrityOf(Buffer.from('x'))))
    await expect(manager.ensure('claude', '9.9.9')).rejects.toMatchObject({
      name: 'EngineError',
      code: 'BAD_REQUEST',
    })
    expect(await listEngineDir(root)).toEqual([])
  })

  it('integrity 不符时失败并清理临时目录，activeVersion 不变', async () => {
    const tgz = await makeEngineTgz()
    const fixture = await serve(tgz)
    const root = await tempDir()
    // 先手工放一个可用的旧版本，确保失败不会清掉它。
    const oldBinDir = join(root, 'engines', 'claude', '0.9.0', 'package', 'bin')
    await mkdir(oldBinDir, { recursive: true })
    await writeFile(join(oldBinDir, 'engine'), '#!/bin/sh\n', { mode: 0o755 })
    const manager = makeManager(root, lockFor(fixture.url, integrityOf(tgz), { version: '1.0.0' }))
    await manager.scan()
    expect(manager.statusOf('claude')).toMatchObject({ status: 'ready', activeVersion: '0.9.0' })

    fixture.interruptNext = false
    const badIntegrity = `sha512-${Buffer.alloc(64).toString('base64')}`
    const badManager = makeManager(root, lockFor(fixture.url, badIntegrity, { version: '1.0.0' }))
    await badManager.scan()
    await badManager.ensure('claude', '1.0.0')
    await badManager.waitForIdle()

    expect(badManager.statusOf('claude')).toMatchObject({
      status: 'failed',
      activeVersion: '0.9.0',
      targetVersion: '1.0.0',
    })
    expect((await listEngineDir(root)).sort()).toEqual(['0.9.0'])
    void manager
  })

  it('拒绝绝对路径、.. 与链接逃逸，发布目录不残留', async () => {
    for (const entry of [
      { name: '../x', data: 'escape' },
      { name: '/etc/passwd', data: 'escape' },
      { name: 'package/bin/link', type: '2', linkname: '/etc/passwd' },
    ]) {
      const tgz = buildTgz([
        { name: 'package/bin/engine', data: '#!/bin/sh\n', mode: 0o755 },
        entry,
      ])
      const fixture = await serve(tgz)
      const root = await tempDir()
      const manager = makeManager(root, lockFor(fixture.url, integrityOf(tgz)))
      await manager.ensure('claude', '1.0.0')
      await manager.waitForIdle()
      expect(manager.statusOf('claude').status).toBe('failed')
      expect(await listEngineDir(root)).toEqual([])
    }
  })

  it('下载中断导致失败，不留半成品', async () => {
    const tgz = await makeEngineTgz()
    const fixture = await serve(tgz)
    const root = await tempDir()
    const manager = makeManager(root, lockFor(fixture.url, integrityOf(tgz)))
    fixture.interruptNext = true
    await manager.ensure('claude', '1.0.0')
    await manager.waitForIdle()
    expect(manager.statusOf('claude').status).toBe('failed')
    expect(await listEngineDir(root)).toEqual([])
  })

  it('同一目标的并发请求合并为一次下载', async () => {
    const tgz = await makeEngineTgz()
    const fixture = await serve(tgz)
    const root = await tempDir()
    const manager = makeManager(root, lockFor(fixture.url, integrityOf(tgz)))
    await Promise.all([
      manager.ensure('claude', '1.0.0'),
      manager.ensure('claude', '1.0.0'),
      manager.ensure('claude', '1.0.0'),
    ])
    await manager.waitForIdle()
    expect(manager.statusOf('claude').status).toBe('ready')
    expect(fixture.requests).toBe(1)
  })

  it('启动扫描已安装版本；GC 只保留锁定版本与 retained 引用', async () => {
    const tgz = await makeEngineTgz()
    const fixture = await serve(tgz)
    const root = await tempDir()
    for (const version of ['0.5.0', '0.9.0']) {
      const binDir = join(root, 'engines', 'claude', version, 'package', 'bin')
      await mkdir(binDir, { recursive: true })
      await writeFile(join(binDir, 'engine'), '#!/bin/sh\n', { mode: 0o755 })
    }
    const manager = makeManager(root, lockFor(fixture.url, integrityOf(tgz), { version: '1.0.0' }))
    await manager.scan()
    expect(manager.statusOf('claude')).toMatchObject({ status: 'ready', activeVersion: '0.9.0' })
    manager.retain('claude', '0.5.0')

    await manager.ensure('claude', '1.0.0')
    await manager.waitForIdle()
    await waitFor(
      async () => {
        const names = await listEngineDir(root)
        return names.includes('1.0.0') && !names.includes('0.9.0') ? names.sort() : undefined
      },
      3_000,
      'engine gc',
    )
    expect((await listEngineDir(root)).sort()).toEqual(['0.5.0', '1.0.0'])
    manager.release('claude', '0.5.0')
    await manager.gc()
    expect(await listEngineDir(root)).toEqual(['1.0.0'])
  })

  it('版本不在锁表时抛出 EngineError', async () => {
    const root = await tempDir()
    const manager = makeManager(root, lockFor('http://127.0.0.1:9/x.tgz', integrityOf(Buffer.from('x'))))
    await expect(manager.ensure('codex', '0.1.0')).rejects.toBeInstanceOf(EngineError)
  })

  it('多引擎并发安装：先装完的引擎触发 gc 不会删除其他引擎在途的临时压缩包（回归）', async () => {
    const fastTgz = await makeEngineTgz()
    const slowTgz = await makeEngineTgz()
    const fast = await serve(fastTgz)

    // 慢速服务器：先发一半，等快引擎装完并 gc 之后再发剩余部分。
    let releaseSlow: () => void = () => undefined
    const slowGate = new Promise<void>(resolve => {
      releaseSlow = resolve
    })
    const slowServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': String(slowTgz.byteLength) })
      const half = Math.floor(slowTgz.byteLength / 2)
      response.write(slowTgz.subarray(0, half))
      void slowGate.then(() => response.end(slowTgz.subarray(half)))
    })
    servers.push(slowServer)
    await new Promise<void>(resolve => slowServer.listen(0, '127.0.0.1', () => resolve()))
    const slowUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/slow.tgz`

    const root = await tempDir()
    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      lock: {
        claude: {
          'linux-x64': {
            version: '1.0.0',
            tarballUrl: fast.url,
            integrity: integrityOf(fastTgz),
            bin: 'package/bin/engine',
            unpackedSize: 4096,
          },
        },
        codex: {
          'linux-x64': {
            version: '2.0.0',
            tarballUrl: slowUrl,
            integrity: integrityOf(slowTgz),
            bin: 'package/bin/engine',
            unpackedSize: 4096,
          },
        },
      },
      allowTestUrls: true,
      logger: silentLogger,
      downloadTimeoutMs: 5_000,
    })

    await manager.ensure('codex', '2.0.0')
    // 等慢引擎临时压缩包落盘后，再安装快引擎（其完成后的 gc 会扫描所有引擎目录）。
    await waitFor(
      async () => ((await listEngineDir(root, 'codex')).some(name => name.endsWith('.tgz')) ? true : undefined),
      3_000,
      'slow tmp tgz',
    )
    await manager.ensure('claude', '1.0.0')
    await waitFor(
      async () => (manager.statusOf('claude').status === 'ready' ? true : undefined),
      3_000,
      'fast engine ready',
    )
    expect((await listEngineDir(root, 'codex')).some(name => name.endsWith('.tgz'))).toBe(true)

    releaseSlow()
    await manager.waitForIdle()
    expect(manager.statusOf('codex')).toMatchObject({ status: 'ready', activeVersion: '2.0.0' })
    expect(manager.statusOf('claude')).toMatchObject({ status: 'ready', activeVersion: '1.0.0' })
    expect(await listEngineDir(root, 'codex')).toEqual(['2.0.0'])
  })

  it('支持动态 lockEntry 安装不同版本并持久化 .active-target.json 与 .starhive-meta.json', async () => {
    const customTgz = await makeEngineTgz('package/bin/custom-claude')
    const server = await serve(customTgz)
    const root = await tempDir()
    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      lock: {},
      allowTestUrls: true,
      logger: silentLogger,
      downloadTimeoutMs: 5_000,
    })

    await manager.ensure('claude', '2.5.0', {
      version: '2.5.0',
      tarballUrl: server.url,
      integrity: integrityOf(customTgz),
      bin: 'package/bin/custom-claude',
      unpackedSize: 4096,
    })
    await manager.waitForIdle()
    expect(manager.statusOf('claude')).toMatchObject({ status: 'ready', activeVersion: '2.5.0' })
    expect(manager.installed('claude')).toEqual({
      version: '2.5.0',
      binPath: join(root, 'engines', 'claude', '2.5.0', 'package', 'bin', 'custom-claude'),
    })

    // 重建 manager 模拟重启：scan() 保留 .active-target.json 对应的动态版本与可执行路径
    const restarted = createEngineManager({
      root,
      platform: 'linux-x64',
      lock: {},
      allowTestUrls: true,
      logger: silentLogger,
    })
    await restarted.scan()
    expect(restarted.statusOf('claude')).toMatchObject({ status: 'ready', activeVersion: '2.5.0' })
    expect(restarted.installed('claude')?.binPath).toContain('custom-claude')
    await restarted.gc()
    expect(await listEngineDir(root, 'claude')).toContain('2.5.0')
  })

  it('setAuthStatuses 合并各引擎登录态并在变化时触发 onChange', async () => {
    const root = await tempDir()
    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      lock: {},
      allowTestUrls: true,
      logger: silentLogger,
    })
    const seen: unknown[] = []
    manager.onChange(map => seen.push(map))

    manager.setAuthStatuses({
      claude: { loggedIn: true, account: 'dev@example.com', source: 'host-credentials' },
      agy: { loggedIn: false },
    })
    expect(manager.statusOf('claude').auth).toEqual({
      loggedIn: true,
      account: 'dev@example.com',
      source: 'host-credentials',
    })
    expect(manager.statusOf('agy').auth).toEqual({ loggedIn: false })
    expect(seen).toHaveLength(1)

    // 幂等重复写入不触发冗余通知
    manager.setAuthStatuses({
      claude: { loggedIn: true, account: 'dev@example.com', source: 'host-credentials' },
    })
    expect(seen).toHaveLength(1)
  })
})
