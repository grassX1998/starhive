import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { EffectiveAgentConfig } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { createAgentConfigManager } from '../agentConfig/manager.js'
import { createAgyAdapter } from '../chat/adapters/agy.js'
import { AGY_GEMINI_DIR_ENV, AGY_SCRUBBED_HOST_ENV_KEYS, buildAgyRuntimeEnv } from '../chat/adapters/agy/diagnostics.js'
import { buildAgyLaunchArgs } from '../chat/adapters/agy/helpers.js'
import { createCodexAdapter } from '../chat/adapters/codex.js'
import type { EngineRuntime } from '../chat/contracts.js'
import type { EngineManager } from '../engines/installer.js'
import { createEngineLoginManager, type LoginPtyProcess } from '../engines/login.js'
import { silentLogger } from '../log.js'
import {
  accountAgyGeminiDir,
  accountAgyTokenPath,
  accountCodexAuthPath,
  accountCodexDir,
  accountsRootDir,
  computeAgyIdentityFingerprint,
  computeCodexIdentityFingerprint,
  prepareManagedAccountDirs,
  readAccountMeta,
  writePrivateFileNoFollow,
} from './store.js'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-acc-iso-'))
  temps.push(dir)
  return dir
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

class FakePty implements LoginPtyProcess {
  readonly writes: string[] = []
  killed = false
  private dataListeners: Array<(data: string) => void> = []
  private exitListeners: Array<(ev: { exitCode: number }) => void> = []

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener)
  }

  onExit(listener: (ev: { exitCode: number }) => void): void {
    this.exitListeners.push(listener)
  }

  write(data: string): void {
    this.writes.push(data)
  }

  kill(): void {
    this.killed = true
  }

  emitData(chunk: string): void {
    for (const listener of this.dataListeners) listener(chunk)
  }

  emitExit(exitCode: number): void {
    for (const listener of this.exitListeners) listener({ exitCode })
  }
}

function makeReadyEngines(): Pick<EngineManager, 'statusOf' | 'installed'> {
  return {
    statusOf: () => ({ status: 'ready', activeVersion: '1.5.30' }),
    installed: engine => ({ version: '1.5.30', binPath: `/fake/${engine}/1.5.30` }),
  }
}

function makeEffectiveConfig(
  rev: number,
  overrides: Partial<EffectiveAgentConfig> = {},
): EffectiveAgentConfig {
  return {
    rev,
    updatedAt: '2027-01-02T00:00:00.000Z',
    deviceId: 'dev-1',
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'subscription' },
      dsh: { enabled: true, authMode: 'provider' },
    },
    instructions: { text: 'global rules' },
    skills: [],
    mcp: [],
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('EngineLoginManager account-scoped login (AC-2)', () => {
  it('按 accountId 隔离 agy 与 codex 登录目录并写入脱敏 meta.json', async () => {
    const root = await makeTempDir()
    const home = await makeTempDir()
    const spawned: Array<{ args: string[]; env: Record<string, string>; pty: FakePty }> = []

    const mgr = createEngineLoginManager({
      home,
      root,
      autoKeyDelayMs: 10,
      authPollIntervalMs: 30,
      spawnPty: (_file, args, opts) => {
        const pty = new FakePty()
        spawned.push({ args, env: opts.env, pty })
        return pty
      },
      probeAllAuth: async () => ({
        agy: { loggedIn: false },
        codex: { loggedIn: false },
        dsh: { loggedIn: false },
      }),
    })

    try {
      // 1. agy 按 accountId 登录
      const agyId = 'acc_agylogin01'
      const agySession = await mgr.start('agy', 'google', { accountId: agyId })
      const agySpawn = spawned[0]!
      const expectedGeminiDir = accountAgyGeminiDir(root, agyId)
      expect(agySpawn.args).toContain('--gemini-dir')
      expect(agySpawn.args).toContain(expectedGeminiDir)
      expect(agySpawn.env.ANTIGRAVITY_GEMINI_DIR).toBe(expectedGeminiDir)
      expect(agySpawn.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')

      agySpawn.pty.emitData('https://accounts.google.com/o/oauth2/auth?state=s1\r\n')
      await writePrivateFileNoFollow(
        accountsRootDir(root),
        accountAgyTokenPath(root, agyId),
        JSON.stringify({ id_token_email: 'agy1@example.com', project_id: 'p1', token: { access_token: 'ok' } }),
      )
      const agyPolled = await mgr.poll(agySession.sessionId)
      expect(agyPolled.session.status).toBe('succeeded')
      const agyMeta = await readAccountMeta(root, agyId)
      expect(agyMeta?.accountEmail).toBe('agy1@example.com')
      expect(agyMeta?.identityFingerprint).toBe(computeAgyIdentityFingerprint('agy1@example.com', 'p1'))

      // 2. codex 按 accountId 登录
      const codexId = 'acc_cdxlogin01'
      const codexSession = await mgr.start('codex', 'device', { accountId: codexId })
      const codexSpawn = spawned[1]!
      expect(codexSpawn.env.CODEX_HOME).toBe(accountCodexDir(root, codexId))

      await writePrivateFileNoFollow(
        accountsRootDir(root),
        accountCodexAuthPath(root, codexId),
        JSON.stringify({
          auth_mode: 'chatgpt',
          tokens: {
            account_id: 'acct_cdx_1',
            id_token: makeFakeJwt({ sub: 'sub-1', email: 'cdx1@example.com' }),
            access_token: 'tok',
          },
        }),
      )
      codexSpawn.pty.emitExit(0)
      await new Promise(r => setTimeout(r, 40))
      const codexPolled = await mgr.poll(codexSession.sessionId)
      expect(codexPolled.session.status).toBe('succeeded')
      const codexMeta = await readAccountMeta(root, codexId)
      expect(codexMeta?.accountEmail).toBe('cdx1@example.com')
      expect(codexMeta?.identityFingerprint).toBe(computeCodexIdentityFingerprint('acct_cdx_1', 'sub-1'))

      // 3. 拒绝非法 accountId 与不支持的 dsh
      await expect(mgr.start('agy', 'google', { accountId: '../escape' })).rejects.toThrow(/invalid accountId/)
      await expect(mgr.start('dsh', 'browser', { accountId: 'acc_dshblock01' })).rejects.toThrow(/不支持按账号隔离登录/)
    } finally {
      mgr.stopAll()
    }
  })
})

describe('AgentConfigManager multi-account isolation & legacy fallback (AC-1 / AC-3)', () => {
  it('未建账号时保持 ~/.gemini 与 ~/.codex 隐式回退；多账号并发 resolve 各自隔离互不污染', async () => {
    const root = await makeTempDir()
    const home = await makeTempDir()
    await mkdir(join(home, '.codex'), { recursive: true })
    await writeFile(join(home, '.codex', 'auth.json'), '{"tokens":{"access_token":"host"}}', 'utf8')

    const manager = createAgentConfigManager({
      root,
      home,
      engines: makeReadyEngines(),
      requestBlob: async () => {
        throw new Error('no blobs expected')
      },
      logger: silentLogger,
    })

    // 1. 存量无 accounts 配置：零侵入回退
    await manager.apply({ deliveryId: 'd1', config: makeEffectiveConfig(1), secrets: {} })
    const legacyAgy = await manager.resolve('agy')
    const legacyCodex = await manager.resolve('codex')
    expect('unavailable' in legacyAgy).toBe(false)
    expect('unavailable' in legacyCodex).toBe(false)
    if (!('unavailable' in legacyAgy)) {
      expect(legacyAgy.accountId).toBeUndefined()
      expect(legacyAgy.agyGeminiDir).toBeUndefined()
    }
    if (!('unavailable' in legacyCodex)) {
      expect(legacyCodex.accountId).toBeUndefined()
      expect(legacyCodex.codexHomeDir).toBeUndefined()
    }

    // 2. 配置多账号（2 agy + 2 codex + 1 disabled）并准备托管凭据
    const agy1 = 'acc_agyiso0001'
    const agy2 = 'acc_agyiso0002'
    const cdx1 = 'acc_cdxiso0001'
    const cdx2 = 'acc_cdxiso0002'
    const cdxDisabled = 'acc_cdxoff0003'
    for (const id of [agy1, agy2]) {
      await prepareManagedAccountDirs(root, id, 'agy')
      await writePrivateFileNoFollow(accountsRootDir(root), accountAgyTokenPath(root, id), `{"id_token_email":"${id}@example.com"}`)
    }
    for (const id of [cdx1, cdx2]) {
      await prepareManagedAccountDirs(root, id, 'codex')
      await writePrivateFileNoFollow(accountsRootDir(root), accountCodexAuthPath(root, id), `{"tokens":{"access_token":"${id}"}}`)
    }

    await manager.apply({
      deliveryId: 'd2',
      config: makeEffectiveConfig(2, {
        accounts: [
          { id: agy1, engine: 'agy', label: 'Agy 1', hostDeviceId: 'dev-1', storageKind: 'managed', sharedTo: 'all', enabled: true, createdAt: '2027-01-02T00:00:00.000Z' },
          { id: agy2, engine: 'agy', label: 'Agy 2', hostDeviceId: 'dev-1', storageKind: 'managed', sharedTo: 'all', enabled: true, createdAt: '2027-01-02T00:00:00.000Z' },
          { id: cdx1, engine: 'codex', label: 'Codex 1', hostDeviceId: 'dev-1', storageKind: 'managed', sharedTo: 'all', enabled: true, createdAt: '2027-01-02T00:00:00.000Z' },
          { id: cdx2, engine: 'codex', label: 'Codex 2', hostDeviceId: 'dev-1', storageKind: 'managed', sharedTo: 'all', enabled: true, createdAt: '2027-01-02T00:00:00.000Z' },
          { id: cdxDisabled, engine: 'codex', label: 'Codex Off', hostDeviceId: 'dev-1', storageKind: 'managed', sharedTo: 'all', enabled: false, createdAt: '2027-01-02T00:00:00.000Z' },
        ],
      }),
      secrets: {},
    })

    // 3. 多账号并发 resolve 互不污染
    const [rAgy1, rAgy2, rCdx1, rCdx2, rDisabled] = await Promise.all([
      manager.resolve('agy', { accountId: agy1 }),
      manager.resolve('agy', { accountId: agy2 }),
      manager.resolve('codex', { accountId: cdx1 }),
      manager.resolve('codex', { accountId: cdx2 }),
      manager.resolve('codex', { accountId: cdxDisabled }),
    ])

    expect('unavailable' in rAgy1).toBe(false)
    expect('unavailable' in rAgy2).toBe(false)
    if (!('unavailable' in rAgy1) && !('unavailable' in rAgy2)) {
      expect(rAgy1.agyGeminiDir).toBe(accountAgyGeminiDir(root, agy1))
      expect(rAgy2.agyGeminiDir).toBe(accountAgyGeminiDir(root, agy2))
      expect(rAgy1.agyGeminiDir).not.toBe(rAgy2.agyGeminiDir)
    }

    expect('unavailable' in rCdx1).toBe(false)
    expect('unavailable' in rCdx2).toBe(false)
    if (!('unavailable' in rCdx1) && !('unavailable' in rCdx2)) {
      expect(rCdx1.codexHomeDir).toBe(join(root, 'state', 'agent-config', '2', 'codex-homes', cdx1))
      expect(rCdx2.codexHomeDir).toBe(join(root, 'state', 'agent-config', '2', 'codex-homes', cdx2))
      expect(await readFile(join(rCdx1.codexHomeDir!, 'auth.json'), 'utf8')).toContain(cdx1)
      expect(await readFile(join(rCdx2.codexHomeDir!, 'auth.json'), 'utf8')).toContain(cdx2)
      // config.toml 与 auth.json 均为独立软链（POSIX）
      if (process.platform !== 'win32') {
        expect((await lstat(join(rCdx1.codexHomeDir!, 'config.toml'))).isSymbolicLink()).toBe(true)
        expect(await readlink(join(rCdx1.codexHomeDir!, 'auth.json'))).toBe(accountCodexAuthPath(root, cdx1))
        expect(await readlink(join(rCdx2.codexHomeDir!, 'auth.json'))).toBe(accountCodexAuthPath(root, cdx2))
      }
    }

    expect('unavailable' in rDisabled).toBe(true)
  })
})

describe('agy & codex adapter launch isolation (AC-3)', () => {
  it('buildAgyLaunchArgs 与 buildAgyRuntimeEnv 协同注入 --gemini-dir / ANTIGRAVITY_GEMINI_DIR 并保持 scrub 与 --add-dir', async () => {
    const dir = await makeTempDir()
    const configDir = join(dir, 'cfg')
    const geminiDir = join(dir, 'acc', '.gemini')
    const args = await buildAgyLaunchArgs(configDir, dir, { geminiDir })
    expect(args).toContain('--gemini-dir')
    expect(args[args.indexOf('--gemini-dir') + 1]).toBe(resolve(geminiDir))
    expect(args).toContain('--add-dir')
    expect(args).toContain(resolve(configDir))

    const polluted: NodeJS.ProcessEnv = { HOME: dir }
    for (const key of AGY_SCRUBBED_HOST_ENV_KEYS) polluted[key] = 'polluted'
    const { env } = await buildAgyRuntimeEnv({
      baseEnv: polluted,
      runtimeEnv: {},
      planEnv: {},
      fallbackHome: dir,
      geminiDir,
    })
    expect(env[AGY_GEMINI_DIR_ENV]).toBe(resolve(geminiDir))
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    for (const key of AGY_SCRUBBED_HOST_ENV_KEYS) {
      expect(env[key]).toBeUndefined()
    }
  })

  it('真实启动 fake agy 与 fake codex 子进程验证 agyGeminiDir 与 codexHomeDir 端到端注入且多实例并发互不污染', async () => {
    const dir = await makeTempDir()
    const fakeAgy = join(dir, 'fake-agy.cjs')
    await writeFile(
      fakeAgy,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs")',
        'const rl = require("node:readline").createInterface({ input: process.stdin })',
        'fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ argv: process.argv.slice(2), geminiDir: process.env.ANTIGRAVITY_GEMINI_DIR, forceFile: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE }))',
        'rl.on("line", line => {',
        '  if (!line.trim()) return',
        '  const m = JSON.parse(line)',
        '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake", version: "1.5.30" } } }) + "\\n")',
        '  else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } } }) + "\\n")',
        '})',
      ].join('\n'),
      'utf8',
    )
    await chmod(fakeAgy, 0o755)

    const agyCapture1 = join(dir, 'agy-capture-1.json')
    const agyCapture2 = join(dir, 'agy-capture-2.json')
    const agyGemini1 = join(dir, 'isolated-gemini-1')
    const agyGemini2 = join(dir, 'isolated-gemini-2')
    const agyAdapter1 = createAgyAdapter()
    const agyAdapter2 = createAgyAdapter()
    const ac = new AbortController()
    const makeAgyRuntime = (accountId: string, agyGeminiDir: string, captureFile: string): EngineRuntime => ({
      engine: 'agy',
      version: '1.5.30',
      binPath: fakeAgy,
      configDir: join(dir, 'agy-cfg'),
      configRev: 1,
      env: { CAPTURE_FILE: captureFile },
      authMode: 'subscription',
      accountId,
      agyGeminiDir,
    })
    try {
      await Promise.all([
        agyAdapter1.start({ chatId: 'c1', cwd: dir, mode: 'default', runtime: makeAgyRuntime('acc_agyproc001', agyGemini1, agyCapture1), signal: ac.signal }),
        agyAdapter2.start({ chatId: 'c2', cwd: dir, mode: 'default', runtime: makeAgyRuntime('acc_agyproc002', agyGemini2, agyCapture2), signal: ac.signal }),
      ])
      const cap1 = JSON.parse(await readFile(agyCapture1, 'utf8')) as { argv: string[]; geminiDir: string; forceFile: string }
      const cap2 = JSON.parse(await readFile(agyCapture2, 'utf8')) as { argv: string[]; geminiDir: string; forceFile: string }
      expect(cap1.argv).toContain('--gemini-dir')
      expect(cap1.argv).toContain(resolve(agyGemini1))
      expect(cap1.geminiDir).toBe(resolve(agyGemini1))
      expect(cap1.forceFile).toBe('1')
      expect(cap2.argv).toContain('--gemini-dir')
      expect(cap2.argv).toContain(resolve(agyGemini2))
      expect(cap2.geminiDir).toBe(resolve(agyGemini2))
      expect(cap1.geminiDir).not.toBe(cap2.geminiDir)
    } finally {
      await Promise.all([agyAdapter1.close(), agyAdapter2.close()])
    }

    const fakeCodex = join(dir, 'fake-codex.cjs')
    await writeFile(
      fakeCodex,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs")',
        'const rl = require("node:readline").createInterface({ input: process.stdin })',
        'fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ codexHome: process.env.CODEX_HOME }))',
        'rl.on("line", line => {',
        '  if (!line.trim()) return',
        '  const m = JSON.parse(line)',
        '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: { userAgent: "fake", codexHome: process.env.CODEX_HOME } }) + "\\n")',
        '  else if (m.method === "thread/start") process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: "thr-iso" }, model: "gpt-5" } }) + "\\n")',
        '  else if (m.method === "skills/list") process.stdout.write(JSON.stringify({ id: m.id, result: { data: [] } }) + "\\n")',
        '  else if (m.method === "mcpServerStatus/list") process.stdout.write(JSON.stringify({ id: m.id, result: { data: [] } }) + "\\n")',
        '})',
      ].join('\n'),
      'utf8',
    )
    await chmod(fakeCodex, 0o755)

    const codexCapture1 = join(dir, 'codex-capture-1.json')
    const codexCapture2 = join(dir, 'codex-capture-2.json')
    const codexHome1 = join(dir, 'codex-homes', 'acc_cdxproc001')
    const codexHome2 = join(dir, 'codex-homes', 'acc_cdxproc002')
    const codexConfigDir = join(dir, 'codex-base')
    await Promise.all([
      mkdir(codexHome1, { recursive: true }),
      mkdir(codexHome2, { recursive: true }),
      mkdir(codexConfigDir, { recursive: true }),
    ])
    const codexAdapter1 = createCodexAdapter()
    const codexAdapter2 = createCodexAdapter()
    const makeCodexRuntime = (accountId: string, codexHomeDir: string, captureFile: string): EngineRuntime => ({
      engine: 'codex',
      version: '0.162.1',
      binPath: fakeCodex,
      configDir: codexConfigDir,
      configRev: 1,
      env: { CAPTURE_FILE: captureFile },
      authMode: 'subscription',
      accountId,
      codexHomeDir,
    })
    try {
      await Promise.all([
        codexAdapter1.start({ chatId: 'c3', cwd: dir, mode: 'full-access', runtime: makeCodexRuntime('acc_cdxproc001', codexHome1, codexCapture1), signal: ac.signal }),
        codexAdapter2.start({ chatId: 'c4', cwd: dir, mode: 'full-access', runtime: makeCodexRuntime('acc_cdxproc002', codexHome2, codexCapture2), signal: ac.signal }),
      ])
      const cap1 = JSON.parse(await readFile(codexCapture1, 'utf8')) as { codexHome: string }
      const cap2 = JSON.parse(await readFile(codexCapture2, 'utf8')) as { codexHome: string }
      expect(cap1.codexHome).toBe(codexHome1)
      expect(cap2.codexHome).toBe(codexHome2)
      expect(cap1.codexHome).not.toBe(cap2.codexHome)
    } finally {
      await Promise.all([codexAdapter1.close(), codexAdapter2.close()])
    }
  })
})
