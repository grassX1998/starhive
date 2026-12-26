import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { EngineLockEntry } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { EngineError, createEngineManager, isExecutable } from './installer.js'

const temps: string[] = []
const servers: Server[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-engine-'))
  temps.push(dir)
  return dir
}

async function makeTarball(
  files: Record<string, { content: string; mode?: number }>,
): Promise<{ tgz: Buffer; integrity: string; unpackedSize: number }> {
  const staging = await tempDir()
  let unpackedSize = 0
  for (const [rel, spec] of Object.entries(files)) {
    const full = join(staging, rel)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, spec.content, { mode: spec.mode ?? 0o644 })
    if (spec.mode !== undefined) await chmod(full, spec.mode)
    unpackedSize += Buffer.byteLength(spec.content)
  }
  const archivePath = join(await tempDir(), 'pkg.tgz')
  execFileSync('tar', ['-czf', archivePath, '-C', staging, ...Object.keys(files).map(p => p.split('/')[0]!)])
  const tgz = await readFile(archivePath)
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`
  return { tgz, integrity, unpackedSize: Math.max(unpackedSize, 1024) }
}

async function serveTarballs(
  routes: Record<string, Buffer>,
): Promise<{ baseUrl: string; hits: Record<string, number> }> {
  const hits: Record<string, number> = {}
  const server = createServer((req, res) => {
    const key = req.url ?? '/'
    hits[key] = (hits[key] ?? 0) + 1
    const body = routes[key]
    if (body === undefined) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': String(body.byteLength),
    })
    res.end(body)
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('unexpected server address')
  return { baseUrl: `http://127.0.0.1:${addr.port}`, hits }
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('createEngineManager（四引擎统一 Broker 托管安装）', () => {
  it('流式下载、校验 sha512、严格解包并维护托管 bin 符号链接（含 claude 与 agy）', async () => {
    const root = await tempDir()
    const claudePkg = await makeTarball({
      'package/claude': { content: '#!/bin/sh\necho claude 2.1.332\n', mode: 0o755 },
    })
    const agyPkg = await makeTarball({
      antigravity: { content: '#!/bin/sh\necho agy 1.5.18\n', mode: 0o755 },
    })
    const { baseUrl, hits } = await serveTarballs({
      '/claude-2.1.332.tgz': claudePkg.tgz,
      '/agy-1.5.18.tgz': agyPkg.tgz,
    })

    const lock = {
      claude: {
        'linux-x64': {
          version: '2.1.332',
          tarballUrl: `${baseUrl}/claude-2.1.332.tgz`,
          integrity: claudePkg.integrity,
          bin: 'package/claude',
          unpackedSize: claudePkg.unpackedSize,
        },
      },
      agy: {
        'linux-x64': {
          version: '1.5.18',
          tarballUrl: `${baseUrl}/agy-1.5.18.tgz`,
          integrity: agyPkg.integrity,
          bin: 'antigravity',
          unpackedSize: agyPkg.unpackedSize,
        },
      },
    }

    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      lock,
      allowTestUrls: true,
      logger: silentLogger,
    })

    expect(manager.status().claude).toEqual({ status: 'missing' })
    expect(manager.status().agy).toEqual({ status: 'missing' })

    // 并发同目标 ensure 自动合并，只下载一次
    await Promise.all([
      manager.ensure('claude', '2.1.332'),
      manager.ensure('claude', '2.1.332'),
      manager.ensure('agy', '1.5.18'),
    ])
    await manager.waitForIdle()

    expect(hits['/claude-2.1.332.tgz']).toBe(1)
    expect(hits['/agy-1.5.18.tgz']).toBe(1)
    expect(manager.statusOf('claude')).toEqual({ status: 'ready', activeVersion: '2.1.332' })
    expect(manager.statusOf('agy')).toEqual({ status: 'ready', activeVersion: '1.5.18' })

    const claudeInstalled = manager.installed('claude')
    const agyInstalled = manager.installed('agy')
    expect(claudeInstalled?.version).toBe('2.1.332')
    expect(agyInstalled?.version).toBe('1.5.18')
    expect(await readlink(join(manager.managedBinDir(), 'claude'))).toBe(claudeInstalled?.binPath)
    expect(await readlink(join(manager.managedBinDir(), 'agy'))).toBe(agyInstalled?.binPath)

    // 重启后通过 scan() 恢复已安装版本，不再重复下载
    const reloaded = createEngineManager({
      root,
      platform: 'linux-x64',
      lock,
      allowTestUrls: true,
      logger: silentLogger,
    })
    await reloaded.scan()
    expect(reloaded.statusOf('claude')).toEqual({ status: 'ready', activeVersion: '2.1.332' })
    expect(reloaded.statusOf('agy')).toEqual({ status: 'ready', activeVersion: '1.5.18' })
    await reloaded.ensure('agy', '1.5.18')
    await reloaded.waitForIdle()
    expect(hits['/agy-1.5.18.tgz']).toBe(1)
  })

  it('热更新安装动态 lockEntry 时通过 retain 保护旧版本，失败时保留旧 activeVersion', async () => {
    const root = await tempDir()
    const v1 = await makeTarball({
      'package/bin/opencode': { content: '#!/bin/sh\necho 2.4.2\n', mode: 0o755 },
    })
    const v2 = await makeTarball({
      'package/bin/opencode': { content: '#!/bin/sh\necho 2.5.0\n', mode: 0o755 },
    })
    const { baseUrl } = await serveTarballs({
      '/opencode-2.4.2.tgz': v1.tgz,
      '/opencode-2.5.0.tgz': v2.tgz,
    })

    const lock = {
      opencode: {
        'linux-x64': {
          version: '2.4.2',
          tarballUrl: `${baseUrl}/opencode-2.4.2.tgz`,
          integrity: v1.integrity,
          bin: 'package/bin/opencode',
          unpackedSize: v1.unpackedSize,
        },
      },
    }

    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      lock,
      allowTestUrls: true,
      logger: silentLogger,
    })

    await manager.ensure('opencode', '2.4.2')
    await manager.waitForIdle()
    manager.retain('opencode', '2.4.2')

    // 坏摘要升级失败：保留旧 activeVersion
    const badEntry: EngineLockEntry = {
      version: '2.5.0',
      tarballUrl: `${baseUrl}/opencode-2.5.0.tgz`,
      integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
      bin: 'package/bin/opencode',
      unpackedSize: v2.unpackedSize,
    }
    await manager.ensure('opencode', '2.5.0', badEntry)
    await manager.waitForIdle()
    expect(manager.statusOf('opencode')).toMatchObject({
      status: 'failed',
      activeVersion: '2.4.2',
      targetVersion: '2.5.0',
    })
    expect(manager.installed('opencode')?.version).toBe('2.4.2')

    // 正确摘要升级成功，且旧版本受 retain 保护暂不被 gc 删除
    const goodEntry: EngineLockEntry = {
      ...badEntry,
      integrity: v2.integrity,
    }
    await manager.ensure('opencode', '2.5.0', goodEntry)
    await manager.waitForIdle()
    expect(manager.statusOf('opencode')).toEqual({ status: 'ready', activeVersion: '2.5.0' })
    expect(manager.installed('opencode')?.version).toBe('2.5.0')
    expect((await stat(join(root, 'engines', 'opencode', '2.4.2'))).isDirectory()).toBe(true)

    // 释放 retain 并重跑 gc 后，非锁定旧版本可被清理（2.4.2 在 lock 中保留，验证 2.5.0 仍存在）
    manager.release('opencode', '2.4.2')
    await manager.gc()
    expect((await stat(join(root, 'engines', 'opencode', '2.5.0'))).isDirectory()).toBe(true)
  })

  it('严格校验非测试模式下的 URL 白名单、版本号与 bin 路径，并合并登录态', async () => {
    const root = await tempDir()
    const manager = createEngineManager({ root, platform: 'linux-x64', logger: silentLogger })

    await expect(manager.ensure('claude', '9.9.9')).rejects.toThrow(EngineError)
    await expect(
      manager.ensure('agy', '1.5.18', {
        version: '1.5.18',
        tarballUrl: 'https://registry.npmjs.org/@evil/agy/-/agy-1.5.18.tgz',
        integrity: `sha512-${Buffer.alloc(64, 2).toString('base64')}`,
        bin: 'antigravity',
        unpackedSize: 1024,
      }),
    ).rejects.toThrow(EngineError)

    manager.setAuthStatuses({
      agy: { loggedIn: true, account: 'Google 订阅', source: 'host-oauth' },
    })
    expect(manager.statusOf('agy')).toEqual({
      status: 'missing',
      auth: { loggedIn: true, account: 'Google 订阅', source: 'host-oauth' },
    })
  })

  it('isExecutable 正确检测可执行文件位', async () => {
    const root = await tempDir()
    const bin = join(root, 'tool')
    await writeFile(bin, '#!/bin/sh\necho ok\n', { mode: 0o644 })
    expect(await isExecutable(bin)).toBe(false)
    await chmod(bin, 0o755)
    expect(await isExecutable(bin)).toBe(true)
    expect(await isExecutable(join(root, 'missing'))).toBe(false)
  })

  it('win32-x64 支持直下 .exe 单文件、校验 sha512、写入 agy.cmd 包装并在重启 scan 后恢复', async () => {
    const root = await tempDir()
    const exeBytes = Buffer.from('MZ-fake-antigravity-win32-exe-binary')
    const integrity = `sha512-${createHash('sha512').update(exeBytes).digest('base64')}`
    const { baseUrl, hits } = await serveTarballs({
      '/cli_windows_x64.exe': exeBytes,
    })

    const lock = {
      agy: {
        'win32-x64': {
          version: '1.5.18',
          tarballUrl: `${baseUrl}/cli_windows_x64.exe`,
          integrity,
          bin: 'antigravity.exe',
          unpackedSize: exeBytes.byteLength,
        },
      },
    }

    const manager = createEngineManager({
      root,
      platform: 'win32-x64',
      lock,
      allowTestUrls: true,
      logger: silentLogger,
    })

    await manager.ensure('agy', '1.5.18')
    await manager.waitForIdle()

    expect(hits['/cli_windows_x64.exe']).toBe(1)
    expect(manager.statusOf('agy')).toEqual({ status: 'ready', activeVersion: '1.5.18' })
    const installed = manager.installed('agy')
    expect(installed?.binPath).toBe(join(root, 'engines', 'agy', '1.5.18', 'antigravity.exe'))
    expect(await readFile(installed!.binPath)).toEqual(exeBytes)
    const cmdShim = await readFile(join(manager.managedBinDir(), 'agy.cmd'), 'utf8')
    expect(cmdShim).toContain(installed!.binPath)

    // 重启后 scan() 无需 POSIX +x 位即可识别 .exe 并恢复 ready
    const reloaded = createEngineManager({
      root,
      platform: 'win32-x64',
      lock,
      allowTestUrls: true,
      logger: silentLogger,
    })
    await reloaded.scan()
    expect(reloaded.statusOf('agy')).toEqual({ status: 'ready', activeVersion: '1.5.18' })
    expect(reloaded.installed('agy')?.binPath).toBe(installed!.binPath)
  })

  it('托管优先于系统探活：不覆盖已托管或在途安装，scan 不误清系统态，托管安装后晋升并锁定', async () => {
    const root = await tempDir()
    const claudePkg = await makeTarball({
      'package/claude': { content: '#!/bin/sh\necho claude 2.1.332\n', mode: 0o755 },
    })

    let releaseDownload!: () => void
    const downloadGate = new Promise<void>(resolve => {
      releaseDownload = resolve
    })
    let downloadEntered!: () => void
    const enteredDownload = new Promise<void>(resolve => {
      downloadEntered = resolve
    })
    const server = createServer((req, res) => {
      if (req.url !== '/claude-2.1.332.tgz') {
        res.writeHead(404)
        res.end()
        return
      }
      downloadEntered()
      void downloadGate.then(() => {
        res.writeHead(200, {
          'content-type': 'application/gzip',
          'content-length': String(claudePkg.tgz.byteLength),
        })
        res.end(claudePkg.tgz)
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('unexpected server address')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const lock = {
      claude: {
        'linux-x64': {
          version: '2.1.332',
          tarballUrl: `${baseUrl}/claude-2.1.332.tgz`,
          integrity: claudePkg.integrity,
          bin: 'package/claude',
          unpackedSize: claudePkg.unpackedSize,
        },
      },
    }

    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      lock,
      allowTestUrls: true,
      logger: silentLogger,
    })

    // 1. 系统探活先写入 dsh 与兜底 claude，随后 scan() 不得误清系统态
    manager.setSystemStatus('dsh', { status: 'ready', activeVersion: '0.3.0-rc.3' }, '/usr/local/bin/dsh')
    manager.setSystemStatus('claude', { status: 'ready', activeVersion: '1.0.0' }, '/usr/bin/claude')
    await manager.scan()
    expect(manager.statusOf('dsh')).toEqual({ status: 'ready', activeVersion: '0.3.0-rc.3' })
    expect(manager.installed('dsh')).toEqual({ version: '0.3.0-rc.3', binPath: '/usr/local/bin/dsh' })
    expect(manager.installed('claude')).toEqual({ version: '1.0.0', binPath: '/usr/bin/claude' })

    // 2. 系统引擎卸载后可正确回退为 missing
    manager.setSystemStatus('dsh', { status: 'missing' })
    expect(manager.statusOf('dsh')).toEqual({ status: 'missing' })
    expect(manager.installed('dsh')).toBeNull()

    // 3. 托管安装进行中（installing）时忽略系统探活覆写
    await manager.ensure('claude', '2.1.332')
    await enteredDownload
    manager.setSystemStatus('claude', { status: 'missing' })
    expect(manager.statusOf('claude').status).toBe('installing')

    // 4. 托管安装完成后自动晋升为 managed，后续系统探活（missing / 旧版）均被忽略且不触发 onChange
    releaseDownload()
    await manager.waitForIdle()
    const managedBin = manager.installed('claude')
    expect(managedBin?.version).toBe('2.1.332')

    let changeCount = 0
    manager.onChange(() => {
      changeCount += 1
    })
    manager.setSystemStatus('claude', { status: 'missing' })
    manager.setSystemStatus('claude', { status: 'ready', activeVersion: '1.0.0' }, '/usr/bin/claude')
    expect(changeCount).toBe(0)
    expect(manager.statusOf('claude')).toEqual({ status: 'ready', activeVersion: '2.1.332' })
    expect(manager.installed('claude')).toEqual(managedBin)
  })

  it('支持 sha256- SRI 校验与非 .exe POSIX 单文件原生二进制（chmod 0o755）', async () => {
    const root = await tempDir()
    const payload = Buffer.from('#!/bin/sh\necho "omo 5.1.193"\n', 'utf8')
    const sha256Sri = `sha256-${createHash('sha256').update(payload).digest('base64')}`

    const { baseUrl } = await serveTarballs({
      '/omo-linux-x64': payload,
    })

    const lock = {
      omo: {
        'linux-x64': {
          version: '5.1.193',
          tarballUrl: `${baseUrl}/omo-linux-x64`,
          integrity: sha256Sri,
          bin: 'omo',
          unpackedSize: payload.byteLength,
        },
      },
    }

    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      lock,
      allowTestUrls: true,
      logger: silentLogger,
    })

    await manager.ensure('omo', '5.1.193')
    await manager.waitForIdle()
    expect(manager.statusOf('omo')).toEqual({ status: 'ready', activeVersion: '5.1.193' })
    const installed = manager.installed('omo')
    expect(installed?.version).toBe('5.1.193')
    expect(installed?.binPath.endsWith('/omo')).toBe(true)
    expect(await isExecutable(installed!.binPath)).toBe(true)
  })

  it('支持 dsh 隔离前缀 npm-package 托管安装、原子软链与 retain/release 零中断热切换', async () => {
    const root = await tempDir()
    const validIntegrity = `sha512-${createHash('sha512').update('dsh-pkg').digest('base64')}`
    const installCalls: Array<{ packageName: string; version: string; stagingDir: string }> = []

    const manager = createEngineManager({
      root,
      platform: 'linux-x64',
      logger: silentLogger,
      npmInstallImpl: async req => {
        installCalls.push({
          packageName: req.packageName,
          version: req.version,
          stagingDir: req.stagingDir,
        })
        const binFile = join(req.stagingDir, 'node_modules', '.bin', 'dsh')
        await mkdir(dirname(binFile), { recursive: true })
        await writeFile(binFile, `#!/bin/sh\necho "dsh ${req.version}"\n`, { mode: 0o755 })
        await chmod(binFile, 0o755)
      },
    })

    const v1Entry: EngineLockEntry = {
      version: '0.3.0-rc.4',
      tarballUrl: 'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.3.0-rc.4.tgz',
      integrity: validIntegrity,
      bin: 'node_modules/.bin/dsh',
      unpackedSize: 1024,
      installKind: 'npm-package',
      npmPackage: '@deepseek-ai/dsh',
    }
    const v2Entry: EngineLockEntry = {
      ...v1Entry,
      version: '0.4.0-alpha.1',
      tarballUrl: 'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.4.0-alpha.1.tgz',
    }

    await manager.ensure('dsh', '0.3.0-rc.4', v1Entry)
    await manager.waitForIdle()
    expect(manager.statusOf('dsh')).toEqual({ status: 'ready', activeVersion: '0.3.0-rc.4' })
    const v1Bin = manager.installed('dsh')!.binPath
    expect(await readlink(join(manager.managedBinDir(), 'dsh'))).toBe(v1Bin)
    expect(installCalls[0]?.stagingDir).toContain('.staging-0.3.0-rc.4-')

    // 模拟活跃 Task 持有旧版本，热升级到新版本后旧版本目录不被 GC 删除
    manager.retain('dsh', '0.3.0-rc.4')
    await manager.ensure('dsh', '0.4.0-alpha.1', v2Entry)
    await manager.waitForIdle()
    expect(manager.statusOf('dsh')).toEqual({ status: 'ready', activeVersion: '0.4.0-alpha.1' })
    const v2Bin = manager.installed('dsh')!.binPath
    expect(await readlink(join(manager.managedBinDir(), 'dsh'))).toBe(v2Bin)
    expect((await stat(v1Bin)).isFile()).toBe(true)

    // 释放旧版本引用后 GC 回收旧版本目录
    manager.release('dsh', '0.3.0-rc.4')
    await manager.gc()
    await expect(stat(v1Bin)).rejects.toThrow()
    expect((await stat(v2Bin)).isFile()).toBe(true)
  })
})
