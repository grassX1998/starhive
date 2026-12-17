import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { EngineStatus } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import {
  betweenSentinels,
  createSystemEngineProbe,
  inferNpmPrefixFromBinPath,
  parseProxyEnv,
  parseVersion,
  type SystemExec,
  type SystemExecResult,
} from './system.js'

const dirs: string[] = []

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const BEGIN = '\n__STARHIVE_PROBE_BEGIN__\n'
const END = '\n__STARHIVE_PROBE_END__\n'

interface Call {
  file: string
  args: readonly string[]
}

/** 注入式 exec：按命令形状回答；记录调用。 */
function fakeExec(handlers: {
  locate?: () => SystemExecResult
  version?: () => SystemExecResult
  env?: () => SystemExecResult
}): { exec: SystemExec; calls: Call[] } {
  const calls: Call[] = []
  const exec: SystemExec = async (file, args) => {
    calls.push({ file, args })
    if (args[0] === '--version') return handlers.version?.() ?? { code: 0, stdout: 'agy 1.5.14\n' }
    if (args[0] === '-lic') return handlers.env?.() ?? { code: 0, stdout: `${BEGIN}${END}` }
    return handlers.locate?.() ?? { code: 0, stdout: `motd\n${BEGIN}/opt/agy/bin/agy${END}` }
  }
  return { exec, calls }
}

describe('系统引擎探测（A1）', () => {
  it('登录 shell 解析路径并以 --version 取版本 → ready', async () => {
    const { exec, calls } = fakeExec({})
    const changes: Array<[string, EngineStatus]> = []
    const probe = createSystemEngineProbe({
      env: { SHELL: '/bin/bash', HOME: '/home/u' },
      exec,
      onStatus: (engine, status) => changes.push([engine, status]),
    })
    expect(probe.current('agy')).toEqual({ status: { status: 'missing' } })

    const result = await probe.probe('agy')
    expect(result).toEqual({ status: { status: 'ready', activeVersion: '1.5.14' }, binPath: '/opt/agy/bin/agy' })
    expect(calls[0]?.file).toBe('/bin/bash')
    expect(calls[0]?.args[0]).toBe('-lc')
    expect(calls[0]?.args[1]).toContain('command -v agy')
    expect(calls[1]).toEqual({ file: '/opt/agy/bin/agy', args: ['--version'] })
    expect(changes).toEqual([['agy', { status: 'ready', activeVersion: '1.5.14' }]])

    // 状态不变不重复上报。
    await probe.probe('agy')
    expect(changes).toHaveLength(1)
  })

  it('未找到 → missing；--version 失败或 shell 超时 → missing 并写 error', async () => {
    const notFound = createSystemEngineProbe({
      env: { SHELL: '/bin/sh' },
      exec: fakeExec({ locate: () => ({ code: 0, stdout: `${BEGIN}${END}` }) }).exec,
    })
    expect(await notFound.probe('agy')).toEqual({ status: { status: 'missing' } })

    const badVersion = createSystemEngineProbe({
      env: {},
      exec: fakeExec({ version: () => ({ code: 1, stdout: 'boom' }) }).exec,
    })
    const bad = await badVersion.probe('agy')
    expect(bad.status.status).toBe('missing')
    expect(bad.status.error).toContain('--version')

    const unparseable = createSystemEngineProbe({
      env: {},
      exec: fakeExec({ version: () => ({ code: 0, stdout: 'unknown format\n' }) }).exec,
    })
    const unparsed = await unparseable.probe('opencode')
    expect(unparsed.status.status).toBe('missing')
    expect(unparsed.status.error).toContain('无法从输出解析版本')
    expect(unparsed.status.error).toContain('unknown format')

    const timeout = createSystemEngineProbe({
      env: {},
      exec: fakeExec({ locate: () => ({ code: null, stdout: '', error: '超时（5000ms）' }) }).exec,
    })
    const timedOut = await timeout.probe('agy')
    expect(timedOut.status.status).toBe('missing')
    expect(timedOut.status.error).toContain('超时')
  })

  it('并发探测合并为一次；状态变化（ready → missing）再上报', async () => {
    let present = true
    const { exec, calls } = fakeExec({
      locate: () => ({ code: 0, stdout: present ? `${BEGIN}/bin/agy${END}` : `${BEGIN}${END}` }),
    })
    const changes: EngineStatus[] = []
    const probe = createSystemEngineProbe({ env: {}, exec, onStatus: (_engine, status) => changes.push(status) })
    await Promise.all([probe.probe('agy'), probe.probe('agy'), probe.probe('agy')])
    expect(calls.filter(call => call.args[0] === '-lc')).toHaveLength(1)
    present = false
    await probe.probe('agy')
    expect(changes).toEqual([{ status: 'ready', activeVersion: '1.5.14' }, { status: 'missing' }])
  })

  it('代理变量：交互登录 shell 的哨兵间 env -0，只抽取 http/https/all/no_proxy 大小写，进程级缓存', async () => {
    const block = [
      'PATH=/usr/bin',
      'https_proxy=http://p:1',
      'HTTP_PROXY=http://p:2',
      'NO_PROXY=localhost,\n127.0.0.1',
      'SECRET_TOKEN=nope',
      'all_proxy=',
      '',
    ].join('\0')
    const { exec, calls } = fakeExec({ env: () => ({ code: 0, stdout: `junk\n${BEGIN}${block}${END}` }) })
    const probe = createSystemEngineProbe({ env: { SHELL: '/bin/bash' }, exec })
    const proxy = await probe.proxyEnv()
    expect(proxy).toEqual({
      https_proxy: 'http://p:1',
      HTTP_PROXY: 'http://p:2',
      NO_PROXY: 'localhost,\n127.0.0.1',
    })
    await probe.proxyEnv()
    const envCalls = calls.filter(call => call.args[0] === '-lic')
    expect(envCalls).toHaveLength(1)
    expect(envCalls[0]?.args[1]).toContain('env -0')

    // 返回副本：调用方修改不影响缓存。
    proxy.https_proxy = 'changed'
    expect((await probe.proxyEnv()).https_proxy).toBe('http://p:1')
  })

  it('代理抽取失败（超时 / 缺哨兵）视为无代理', async () => {
    const timedOut = createSystemEngineProbe({
      env: {},
      exec: fakeExec({ env: () => ({ code: null, stdout: '', error: '超时' }) }).exec,
    })
    expect(await timedOut.proxyEnv()).toEqual({})
    const broken = createSystemEngineProbe({
      env: {},
      exec: fakeExec({ env: () => ({ code: 0, stdout: 'https_proxy=x' }) }).exec,
    })
    expect(await broken.proxyEnv()).toEqual({})
  })

  it('解析辅助：版本、哨兵、env -0 与 npm 前缀推断', () => {
    expect(parseVersion('1.5.14\n')).toBe('1.5.14')
    expect(parseVersion('opencode v2.2.5\n')).toBe('2.2.5')
    expect(parseVersion('opencode v2.2.1\n')).toBe('2.2.1')
    expect(parseVersion('V0.162.1')).toBe('0.162.1')
    expect(parseVersion('V1.2.3')).toBe('1.2.3')
    expect(parseVersion('codex-cli 0.162.1\n')).toBe('0.162.1')
    expect(parseVersion('2.1.326 (Claude Code)\n')).toBe('2.1.326')
    expect(parseVersion('agy version 2.0.0-beta.1 (abc)')).toBe('2.0.0-beta.1')
    expect(parseVersion('foo1.2.3')).toBeUndefined()
    expect(parseVersion('no version')).toBeUndefined()
    expect(betweenSentinels(`a${BEGIN}x\ny${END}b`)).toBe('x\ny')
    expect(betweenSentinels('nothing')).toBeNull()
    expect(parseProxyEnv('no_proxy=a\0ALL_PROXY=socks5://h:1\0x=1\0')).toEqual({
      no_proxy: 'a',
      ALL_PROXY: 'socks5://h:1',
    })
    expect(inferNpmPrefixFromBinPath('/home/u/.local/lib/node_modules/@openai/codex/bin/codex.js')).toBe(
      '/home/u/.local',
    )
    expect(inferNpmPrefixFromBinPath('/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js')).toBe(
      '/opt/homebrew',
    )
    expect(inferNpmPrefixFromBinPath('/opt/agy/bin/agy')).toBeUndefined()
  })

  it('真实登录 shell：临时 HOME/PATH 中的假 agy 被找到并取到版本，rc 杂项输出不干扰代理抽取', async () => {
    const bin = await newDir('starhive-agy-bin-')
    const home = await newDir('starhive-agy-home-')
    await writeFile(join(bin, 'agy'), '#!/bin/sh\necho 9.8.7\n', { mode: 0o755 })
    // 同 Debian/Ubuntu 默认 .profile：登录 shell 经它再读 .bashrc（代理变量通常写在这里）。
    await writeFile(join(home, '.profile'), 'echo profile-noise\n. "$HOME/.bashrc"\n')
    await writeFile(join(home, '.bashrc'), 'export https_proxy=http://rc-proxy:3\necho rc-noise\n')
    const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: '/bin/bash' }
    const probe = createSystemEngineProbe({ env })
    expect(await probe.probe('agy')).toEqual({
      status: { status: 'ready', activeVersion: '9.8.7' },
      binPath: join(bin, 'agy'),
    })
    expect(await probe.proxyEnv()).toMatchObject({ https_proxy: 'http://rc-proxy:3' })
  })

  it('start 立即探测、stop 停止周期重探', async () => {
    const { exec, calls } = fakeExec({})
    const probe = createSystemEngineProbe({ env: {}, exec, intervalMs: 20 })
    probe.start()
    probe.start()
    await new Promise(resolve => setTimeout(resolve, 70))
    probe.stop()
    const count = calls.filter(call => call.args[0] === '-lc').length
    expect(count).toBeGreaterThanOrEqual(2)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(calls.filter(call => call.args[0] === '-lc').length).toBe(count)
  })

  it('update：带代理执行 agy update、去重并阻止在途探测覆盖，成功后刷新版本与登录态', async () => {
    let version = '1.5.14'
    let updateCount = 0
    let updatedCount = 0
    let updateEntered!: () => void
    const enteredUpdate = new Promise<void>(resolve => {
      updateEntered = resolve
    })
    let releaseUpdate!: () => void
    const gate = new Promise<void>(resolve => {
      releaseUpdate = resolve
    })
    const seenEnvs: NodeJS.ProcessEnv[] = []
    const changes: EngineStatus[] = []
    const block = ['https_proxy=http://127.0.0.1:7890', ''].join('\0')
    const exec: SystemExec = async (file, args, options) => {
      if (args[0] === '--version') return { code: 0, stdout: `agy ${version}\n` }
      if (args[0] === '-lic') return { code: 0, stdout: `${BEGIN}${block}${END}` }
      if (args[0] === '-lc') return { code: 0, stdout: `${BEGIN}/opt/agy/bin/agy${END}` }
      if (args[0] === 'update') {
        updateCount += 1
        seenEnvs.push(options.env)
        expect(file).toBe('/opt/agy/bin/agy')
        expect(options.captureStderr).toBe(true)
        updateEntered()
        await gate
        version = '1.6.0'
        return { code: 0, stdout: 'Updated to 1.6.0\n' }
      }
      return { code: 1, stdout: '' }
    }
    const probe = createSystemEngineProbe({
      env: { SHELL: '/bin/bash', PATH: '/usr/bin' },
      exec,
      onStatus: (_engine, status) => changes.push(status),
      onUpdated: () => {
        updatedCount += 1
      },
    })
    await probe.probe('agy')
    expect(await probe.update('agy')).toBe('accepted')
    await enteredUpdate
    // 并发重入不重复触发，期间 probe 不覆盖 installing
    expect(await probe.update('agy')).toBe('accepted')
    expect(probe.current('agy').status).toEqual({
      status: 'installing',
      activeVersion: '1.5.14',
      progress: 0,
    })
    expect((await probe.probe('agy')).status).toEqual({
      status: 'installing',
      activeVersion: '1.5.14',
      progress: 0,
    })

    releaseUpdate()
    await probe.waitForUpdate()

    expect(updateCount).toBe(1)
    expect(updatedCount).toBe(1)
    expect(seenEnvs[0]?.https_proxy).toBe('http://127.0.0.1:7890')
    expect(probe.current('agy')).toEqual({
      status: { status: 'ready', activeVersion: '1.6.0' },
      binPath: '/opt/agy/bin/agy',
    })
    expect(changes).toEqual([
      { status: 'ready', activeVersion: '1.5.14' },
      { status: 'installing', activeVersion: '1.5.14', progress: 0 },
      { status: 'ready', activeVersion: '1.6.0' },
    ])
  })

  it('update：失败保留旧版本并脱敏错误；未安装时拒绝', async () => {
    const missingProbe = createSystemEngineProbe({
      env: {},
      exec: fakeExec({ locate: () => ({ code: 0, stdout: `${BEGIN}${END}` }) }).exec,
    })
    await expect(missingProbe.update('agy')).rejects.toThrow(/未在设备上检测到 agy/)

    const exec: SystemExec = async (_file, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'agy 1.5.14\n' }
      if (args[0] === '-lic') return { code: 0, stdout: `${BEGIN}${END}` }
      if (args[0] === '-lc') return { code: 0, stdout: `${BEGIN}/opt/agy/bin/agy${END}` }
      if (args[0] === 'update') {
        return {
          code: 1,
          stdout: '',
          stderr: '\u001b[31mnetwork failed\u001b[0m\nBearer secret_tok_12345',
        }
      }
      return { code: 1, stdout: '' }
    }
    const probe = createSystemEngineProbe({ env: {}, exec })
    await probe.probe('agy')
    expect(await probe.update('agy')).toBe('accepted')
    await probe.waitForUpdate()

    const status = probe.current('agy').status
    expect(status.status).toBe('failed')
    expect(status.activeVersion).toBe('1.5.14')
    expect(status.error).toContain('network failed')
    expect(status.error).not.toContain('secret_tok_12345')
    expect(status.error).toContain('Bearer ***')
  })

  it('统一支持全部四个系统引擎探测与各自原生自更新命令（claude / codex / opencode / agy）', async () => {
    const updateCalls: Array<{ file: string; args: readonly string[] }> = []
    const versions: Record<string, string> = {
      claude: '2.1.300',
      codex: '0.162.0',
      opencode: '2.2.0',
      agy: '1.5.16',
    }
    const exec: SystemExec = async (file, args) => {
      if (args[0] === '-lc') {
        const script = args[1] ?? ''
        for (const name of ['claude', 'codex', 'opencode', 'agy']) {
          if (script.includes(`command -v ${name}`)) {
            return { code: 0, stdout: `${BEGIN}/usr/local/bin/${name}${END}` }
          }
        }
        return { code: 1, stdout: `${BEGIN}${END}` }
      }
      if (args[0] === '-lic') return { code: 0, stdout: `${BEGIN}${END}` }
      if (args[0] === '--version') {
        const name = file.split('/').pop() ?? ''
        const formatted = name === 'opencode' ? `v${versions[name]}` : versions[name]
        return { code: 0, stdout: `${name} ${formatted}\n` }
      }
      updateCalls.push({ file, args })
      const name = file.split('/').pop() ?? ''
      if (name === 'claude') versions.claude = '2.1.330'
      if (name === 'codex') versions.codex = '0.162.1'
      if (name === 'opencode') versions.opencode = '2.2.1'
      if (name === 'agy') versions.agy = '1.5.17'
      return { code: 0, stdout: 'updated' }
    }

    const probe = createSystemEngineProbe({ env: {}, exec })
    await Promise.all([
      probe.probe('claude'),
      probe.probe('codex'),
      probe.probe('opencode'),
      probe.probe('agy'),
    ])
    expect(probe.current('claude').status.activeVersion).toBe('2.1.300')
    expect(probe.current('codex').status.activeVersion).toBe('0.162.0')
    expect(probe.current('opencode').status.activeVersion).toBe('2.2.0')
    expect(probe.current('agy').status.activeVersion).toBe('1.5.16')

    await Promise.all([
      probe.update('claude'),
      probe.update('codex'),
      probe.update('opencode'),
      probe.update('agy'),
    ])
    await probe.waitForUpdate()

    expect(updateCalls).toEqual(
      expect.arrayContaining([
        { file: '/usr/local/bin/claude', args: ['update'] },
        { file: '/usr/local/bin/codex', args: ['update'] },
        { file: '/usr/local/bin/opencode', args: ['upgrade'] },
        { file: '/usr/local/bin/agy', args: ['update'] },
      ]),
    )
    expect(probe.current('claude').status.activeVersion).toBe('2.1.330')
    expect(probe.current('codex').status.activeVersion).toBe('0.162.1')
    expect(probe.current('opencode').status.activeVersion).toBe('2.2.1')
    expect(probe.current('agy').status.activeVersion).toBe('1.5.17')
  })

  it('非交互 -lc 未命中时回退交互登录 shell PATH（如 ~/.zshrc / ~/.bashrc），并正确解析带 v 前缀版本', async () => {
    const binDir = await newDir('starhive-zshrc-bin-')
    const agyBin = join(binDir, 'agy')
    await writeFile(agyBin, '#!/bin/sh\necho agy v1.6.2\n', { mode: 0o755 })
    const seenVersionEnvs: NodeJS.ProcessEnv[] = []
    const exec: SystemExec = async (file, args, options) => {
      if (args[0] === '-lc') return { code: 1, stdout: `${BEGIN}${END}` }
      if (args[0] === '-lic') {
        return { code: 0, stdout: `${BEGIN}PATH=${binDir}:/usr/bin\0${END}` }
      }
      if (args[0] === '--version') {
        seenVersionEnvs.push(options.env)
        expect(file).toBe(agyBin)
        return { code: 0, stdout: 'opencode v2.2.1\n' }
      }
      return { code: 1, stdout: '' }
    }
    const probe = createSystemEngineProbe({ env: { SHELL: '/bin/zsh', PATH: '/usr/bin' }, exec })
    const result = await probe.probe('agy')
    expect(result).toEqual({ status: { status: 'ready', activeVersion: '2.2.1' }, binPath: agyBin })
    expect(seenVersionEnvs[0]?.PATH).toContain(binDir)
  })

  it('用户级 npm 前缀安装（如 ~/.local）自更新时自动注入 npm_config_prefix，EACCES 附带修复建议', async () => {
    const prefix = await newDir('starhive-npm-prefix-')
    const binDir = join(prefix, 'bin')
    const pkgBinDir = join(prefix, 'lib', 'node_modules', '@openai', 'codex', 'bin')
    await mkdir(binDir, { recursive: true })
    await mkdir(pkgBinDir, { recursive: true })
    const realEntry = join(pkgBinDir, 'codex.js')
    await writeFile(realEntry, '#!/usr/bin/env node\n', { mode: 0o755 })
    const binPath = join(binDir, 'codex')
    await symlink('../lib/node_modules/@openai/codex/bin/codex.js', binPath)

    const seenEnvs: NodeJS.ProcessEnv[] = []
    let failWithEacces = false
    const exec: SystemExec = async (_file, args, options) => {
      if (args[0] === '-lc') return { code: 0, stdout: `${BEGIN}${binPath}${END}` }
      if (args[0] === '-lic') return { code: 0, stdout: `${BEGIN}PATH=${binDir}:/usr/bin\0${END}` }
      if (args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.162.1\n' }
      if (args[0] === 'update') {
        seenEnvs.push(options.env)
        if (failWithEacces) {
          return {
            code: 1,
            stdout: '',
            stderr: "npm error Error: EACCES: permission denied, rename '/usr/lib/node_modules/@openai/codex'",
          }
        }
        return { code: 0, stdout: 'updated' }
      }
      return { code: 1, stdout: '' }
    }

    const probe = createSystemEngineProbe({
      env: { SHELL: '/bin/bash', PATH: '/usr/bin', NPM_CONFIG_PREFIX: '/usr' },
      exec,
    })
    await probe.probe('codex')
    await probe.update('codex')
    await probe.waitForUpdate()
    expect(seenEnvs[0]?.npm_config_prefix).toBe(prefix)
    expect(seenEnvs[0]?.NPM_CONFIG_PREFIX).toBeUndefined()
    expect(seenEnvs[0]?.PATH).toContain(binDir)

    failWithEacces = true
    await probe.update('codex')
    await probe.waitForUpdate()
    const failed = probe.current('codex').status
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('权限不足')
    expect(failed.error).toContain('npm config set prefix ~/.local')
    expect(failed.error).toContain('EACCES')
  })

  it('win32 平台通过 where.exe 优先解析 .exe/.cmd 并直接从 env 读取代理，不调用 /bin/sh', async () => {
    const calls: Call[] = []
    const exec: SystemExec = async (file, args) => {
      calls.push({ file, args })
      if (file === 'where.exe' && args[0] === 'agy') {
        return {
          code: 0,
          stdout: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\agy\r\nC:\\Users\\alice\\AppData\\Roaming\\npm\\agy.exe\r\n',
        }
      }
      if (file === 'C:\\Users\\alice\\AppData\\Roaming\\npm\\agy.exe' && args[0] === '--version') {
        return { code: 0, stdout: 'antigravity 1.5.18\r\n' }
      }
      return { code: 1, stdout: '' }
    }

    const probe = createSystemEngineProbe({
      platform: 'win32',
      env: { Path: 'C:\\Users\\alice\\AppData\\Roaming\\npm', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      exec,
    })

    const res = await probe.probe('agy')
    expect(res).toEqual({
      status: { status: 'ready', activeVersion: '1.5.18' },
      binPath: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\agy.exe',
    })
    expect(calls.some(c => c.file.includes('/bin/sh'))).toBe(false)
    expect(await probe.proxyEnv()).toEqual({ HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(calls).toHaveLength(2)

    // where.exe 失败时回退按 PATH/PATHEXT 查找
    const winBin = await newDir('starhive-sys-win-')
    const agyExe = join(winBin, 'agy.exe')
    await writeFile(agyExe, 'MZ', 'utf8')
    const fallbackProbe = createSystemEngineProbe({
      platform: 'win32',
      env: { Path: winBin, PATHEXT: '.EXE;.CMD' },
      exec: async (file, args) => {
        if (file === 'where.exe') return { code: null, stdout: '', error: 'ENOENT' }
        if (file === agyExe && args[0] === '--version') return { code: 0, stdout: 'agy 1.5.27\r\n' }
        return { code: 1, stdout: '' }
      },
    })
    expect(await fallbackProbe.probe('agy')).toEqual({
      status: { status: 'ready', activeVersion: '1.5.27' },
      binPath: agyExe,
    })
  })

  it('支持 dsh 系统引擎探活（Linux 登录 shell 与 Windows where.exe 优先 .cmd，解析 0.3.0-rc.3）', async () => {
    // Linux 登录 shell 命中 ~/.local/bin/dsh
    const linuxChanges: Array<[string, EngineStatus, string | undefined]> = []
    const linuxProbe = createSystemEngineProbe({
      platform: 'linux',
      env: { SHELL: '/bin/bash', HOME: '/home/user' },
      exec: async (file, args) => {
        if (args[0] === '-lc' && (args[1] ?? '').includes('command -v dsh')) {
          return { code: 0, stdout: `${BEGIN}/home/user/.local/bin/dsh${END}` }
        }
        if (file === '/home/user/.local/bin/dsh' && args[0] === '--version') {
          return { code: 0, stdout: 'dsh 0.3.0-rc.3\n' }
        }
        return { code: 1, stdout: '' }
      },
      onStatus: (engine, status, binPath) => linuxChanges.push([engine, status, binPath]),
    })
    expect(await linuxProbe.probe('dsh')).toEqual({
      status: { status: 'ready', activeVersion: '0.3.0-rc.3' },
      binPath: '/home/user/.local/bin/dsh',
    })
    expect(linuxChanges).toEqual([
      ['dsh', { status: 'ready', activeVersion: '0.3.0-rc.3' }, '/home/user/.local/bin/dsh'],
    ])

    // Windows where.exe 同时返回无后缀 POSIX shim 与 dsh.cmd：优先选中 dsh.cmd
    const winCalls: Call[] = []
    const winProbe = createSystemEngineProbe({
      platform: 'win32',
      env: { Path: 'C:\\Users\\alice\\AppData\\Local\\Programs\\nodejs' },
      exec: async (file, args) => {
        winCalls.push({ file, args })
        if (file === 'where.exe' && args[0] === 'dsh') {
          return {
            code: 0,
            stdout:
              'C:\\Users\\alice\\AppData\\Local\\Programs\\nodejs\\dsh\r\n' +
              'C:\\Users\\alice\\AppData\\Local\\Programs\\nodejs\\dsh.cmd\r\n',
          }
        }
        if (file === 'C:\\Users\\alice\\AppData\\Local\\Programs\\nodejs\\dsh.cmd' && args[0] === '--version') {
          return { code: 0, stdout: '0.3.0-rc.3\r\n' }
        }
        return { code: 1, stdout: '' }
      },
    })
    expect(await winProbe.probe('dsh')).toEqual({
      status: { status: 'ready', activeVersion: '0.3.0-rc.3' },
      binPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\nodejs\\dsh.cmd',
    })
    expect(winCalls).toEqual([
      { file: 'where.exe', args: ['dsh'] },
      { file: 'C:\\Users\\alice\\AppData\\Local\\Programs\\nodejs\\dsh.cmd', args: ['--version'] },
    ])
  })

  it('win32 平台未命中时动态刷新注册表 PATH 并透传 extraPathDirs，不缓存失败结果', async () => {
    const root = await newDir('starhive-sys-win-reg-')
    const nodeDir = join(root, 'nodejs')
    const npmBinDir = join(root, 'AppData', 'Roaming', 'npm')
    await mkdir(nodeDir, { recursive: true })
    await mkdir(npmBinDir, { recursive: true })
    const cliCmd = join(npmBinDir, 'agy.cmd')

    let registryDirs: string[] = []
    let readRegistryCalls = 0
    const seenVersionEnvs: NodeJS.ProcessEnv[] = []

    const probe = createSystemEngineProbe({
      platform: 'win32',
      env: { Path: join(root, 'stale-path'), PATHEXT: '.EXE;.CMD' },
      readWindowsRegistryPath: async () => {
        readRegistryCalls += 1
        return registryDirs
      },
      exec: async (file, args, options) => {
        if (file === 'where.exe') return { code: 1, stdout: '' }
        if (file === cliCmd && args[0] === '--version') {
          seenVersionEnvs.push(options.env)
          return { code: 0, stdout: 'agy 2.3.4\r\n' }
        }
        return { code: 1, stdout: '' }
      },
    })

    // 1. 安装前探测失败，不缓存负结果
    expect(await probe.probe('agy')).toEqual({ status: { status: 'missing' } })
    expect(readRegistryCalls).toBe(1)

    // 2. 模拟运行期间新装 Node.js + CLI 并写入 HKCU/HKLM 注册表 PATH
    await writeFile(cliCmd, '@echo off\r\n', 'utf8')
    registryDirs = [nodeDir, npmBinDir]

    // 3. 免重启再次探测即命中，--version 与 current() 均包含刷新后的 PATH 目录
    const ready = await probe.probe('agy')
    expect(readRegistryCalls).toBe(2)
    expect(ready).toEqual({
      status: { status: 'ready', activeVersion: '2.3.4' },
      binPath: cliCmd,
      extraPathDirs: [npmBinDir, nodeDir],
    })
    expect(probe.current('agy').extraPathDirs).toEqual([npmBinDir, nodeDir])
    expect(seenVersionEnvs[0]?.PATH).toContain(npmBinDir)
    expect(seenVersionEnvs[0]?.PATH).toContain(nodeDir)
    expect(seenVersionEnvs[0]?.Path).toBeUndefined()
  })

  it('win32 平台 CLI 在旧 PATH 命中但 --version 缺依赖时，刷新注册表 PATH 重试成功', async () => {
    const cliDir = 'C:\\Users\\demo\\AppData\\Roaming\\npm'
    const nodeDir = 'C:\\Program Files\\nodejs'
    const cliCmd = `${cliDir}\\codex.cmd`
    let versionAttempts = 0

    const probe = createSystemEngineProbe({
      platform: 'win32',
      env: { Path: cliDir, PATHEXT: '.CMD;.EXE' },
      readWindowsRegistryPath: async () => [nodeDir],
      exec: async (file, args, options) => {
        if (file === 'where.exe' && args[0] === 'codex') {
          return { code: 0, stdout: `${cliCmd}\r\n` }
        }
        if (file === cliCmd && args[0] === '--version') {
          versionAttempts += 1
          const pathVal = options.env.PATH ?? options.env.Path ?? ''
          if (!pathVal.includes(nodeDir)) {
            return { code: 9009, stdout: '', error: "'node' is not recognized" }
          }
          return { code: 0, stdout: 'codex-cli 0.200.0\r\n' }
        }
        return { code: 1, stdout: '' }
      },
    })

    const res = await probe.probe('codex')
    expect(versionAttempts).toBe(2)
    expect(res).toEqual({
      status: { status: 'ready', activeVersion: '0.200.0' },
      binPath: cliCmd,
      extraPathDirs: [cliDir, nodeDir],
    })
  })
})
