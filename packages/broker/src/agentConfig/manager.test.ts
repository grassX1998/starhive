import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_AGENT_INLINE_CONTENT_BYTES,
  MAX_TEXT_FRAME_BYTES,
  systemSkillsFingerprintData,
  utf8ByteLength,
  type EffectiveAgentConfig,
  type EngineName,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { createEngineManager, type EngineManager } from '../engines/installer.js'
import type { SystemEngineProbe, SystemProbeResult } from '../engines/system.js'
import { silentLogger, type Logger } from '../log.js'
import { createAgentConfigManager, sha256Of, type AgentConfigManager } from './manager.js'
import { AGENT_CONFIG_RENDER_SCHEMA_VERSION } from './render.js'

const temps: string[] = []
const servers: Server[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-agentcfg-'))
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

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function makeConfig(rev: number, overrides: Partial<EffectiveAgentConfig> = {}): EffectiveAgentConfig {
  return {
    rev,
    updatedAt: '2026-11-21T00:00:00.000Z',
    deviceId: 'device-1',
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'https://magpie.example',
        keySecret: { secretId: 'magpie-key' },
      },
    ],
    instructions: { text: 'global instructions' },
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/codex' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
    },
    skills: [],
    mcp: [],
    ...overrides,
  }
}

function readyEngines(
  status: { status: 'ready' | 'missing' | 'installing' | 'failed'; activeVersion?: string; error?: string } = {
    status: 'ready',
    activeVersion: '2.1.330',
  },
): Pick<EngineManager, 'statusOf' | 'installed'> {
  return {
    statusOf: () => ({ ...status }),
    installed: () =>
      status.activeVersion === undefined
        ? null
        : { version: status.activeVersion, binPath: '/usr/bin/true' },
  }
}

function fakeEngines(
  overrides: Partial<
    Record<
      EngineName,
      { status: 'ready' | 'missing' | 'installing' | 'failed'; activeVersion?: string; error?: string }
    >
  >,
): Pick<EngineManager, 'statusOf' | 'installed'> {
  return {
    statusOf: engine => overrides[engine] ?? { status: 'missing' },
    installed: engine => {
      const entry = overrides[engine]
      if (entry === undefined || entry.activeVersion === undefined) return null
      return { version: entry.activeVersion, binPath: `/fake/${engine}/${entry.activeVersion}` }
    },
  }
}

function blobGetterFrom(blobs: Map<string, Buffer>) {
  const calls: { sha256: string; offset: number; length: number }[] = []
  const getter = async (sha256: string, offset: number, length: number) => {
    calls.push({ sha256, offset, length })
    const content = blobs.get(sha256)
    if (content === undefined) {
      throw new Error(`blob not found: ${sha256}`)
    }
    const end = Math.min(offset + length, content.byteLength)
    return {
      data: content.subarray(offset, end).toString('base64'),
      eof: end >= content.byteLength,
      totalSize: content.byteLength,
    }
  }
  return { getter, calls }
}

function makeManager(options: {
  root: string
  home?: string
  engines?: Pick<EngineManager, 'statusOf' | 'installed'>
  system?: Pick<SystemEngineProbe, 'probe' | 'proxyEnv'> & Partial<Pick<SystemEngineProbe, 'current'>>
  pinnedRevs?: () => Promise<Iterable<number>> | Iterable<number>
  blobs?: Map<string, Buffer>
  logger?: Logger
  modelTestFetch?: typeof fetch
}): { manager: AgentConfigManager; calls: { sha256: string; offset: number; length: number }[] } {
  const { getter, calls } = blobGetterFrom(options.blobs ?? new Map())
  const manager = createAgentConfigManager({
    root: options.root,
    ...(options.home !== undefined ? { home: options.home } : {}),
    engines: options.engines ?? readyEngines(),
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.pinnedRevs !== undefined ? { pinnedRevs: options.pinnedRevs } : {}),
    requestBlob: getter,
    logger: options.logger ?? silentLogger,
    ...(options.modelTestFetch !== undefined ? { modelTestFetch: options.modelTestFetch } : {}),
  })
  return { manager, calls }
}

async function readState(root: string, rev: number, path: string): Promise<string> {
  return readFile(join(root, 'state', 'agent-config', String(rev), path), 'utf8')
}

describe('agent config apply', () => {
  it('原子切换 current 指针并渲染三引擎目录；密钥只进内存 env', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    const applied = await manager.apply({
      deliveryId: 'd1',
      config: makeConfig(1),
      secrets: { 'magpie-key': 'SENTINEL-KEY' },
    })
    expect(applied).toEqual({ deliveryId: 'd1', rev: 1, ok: true })
    expect(manager.currentRev()).toBe(1)
    expect(await readFile(join(root, 'state', 'agent-config', 'current'), 'utf8')).toBe('1\n')

    const codexInstr = await readState(root, 1, 'codex/instructions.md')
    expect(codexInstr).toContain('global instructions')
    const codexToml = await readState(root, 1, 'codex/config.toml')
    expect(codexToml).toContain('model_provider = "magpie"')

    for (const directory of ['codex']) {
      const entries = await readdir(join(root, 'state', 'agent-config', '1', directory), {
        recursive: true,
      })
      for (const entry of entries) {
        const text = await readFile(
          join(root, 'state', 'agent-config', '1', directory, entry),
          'utf8',
        ).catch(() => '')
        expect(text).not.toContain('SENTINEL-KEY')
      }
    }

    const runtime = await manager.resolve('codex')
    expect('unavailable' in runtime).toBe(false)
    if (!('unavailable' in runtime)) {
      expect(runtime.configRev).toBe(1)
      expect(runtime.version).toBe('2.1.330')
      expect(runtime.env.MAGPIE_API_KEY).toBe('SENTINEL-KEY')
      expect(runtime.configDir).toBe(join(root, 'state', 'agent-config', '1', 'codex'))
      expect(runtime.model).toBe('group/codex')
    }
  })

  it('EngineRuntime 携带拍平后的 Provider 模型目录', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    const config = makeConfig(1, {
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://magpie.example',
          keySecret: { secretId: 'magpie-key' },
          models: [{ id: 'group/alt', label: 'Alt', contextWindow: 128000 }],
        },
      ],
    })
    await manager.apply({ deliveryId: 'd1', config, secrets: { 'magpie-key': 'K' } })

    const runtime = await manager.resolve('codex')
    expect('unavailable' in runtime).toBe(false)
    if (!('unavailable' in runtime)) {
      expect(runtime.model).toBe('group/codex')
      expect(runtime.models).toEqual([
        { id: 'group/alt', label: 'Alt', contextWindow: 128000 },
      ])
    }
    // 拍平后的 Provider 模型目录同样天然覆盖 dsh。
    const dsh = await manager.resolve('dsh')
    if (!('unavailable' in dsh)) {
      expect(dsh.models).toEqual([{ id: 'group/alt', label: 'Alt', contextWindow: 128000 }])
    }
  })

  it('分块拉取 blob 并校验 sha256；篡改时失败且保留旧配置', async () => {
    const root = await tempDir()
    const bigText = `${'A'.repeat(600 * 1024)}TAIL-MARKER`
    const blobs = new Map([[sha256Of(bigText), Buffer.from(bigText, 'utf8')]])
    const { manager, calls } = makeManager({ root, blobs })
    await manager.apply({ deliveryId: 'd1', config: makeConfig(1), secrets: {} })

    const rev2 = makeConfig(2, {
      instructions: { text: { blob: sha256Of(bigText), size: Buffer.byteLength(bigText) } },
    })
    const applied = await manager.apply({ deliveryId: 'd2', config: rev2, secrets: {} })
    expect(applied).toEqual({ deliveryId: 'd2', rev: 2, ok: true })
    expect(calls.length).toBeGreaterThan(1)
    expect(await readState(root, 2, 'codex/instructions.md')).toContain('TAIL-MARKER')

    // 篡改：same sha 但内容不同 → 校验失败，current 保持在 2。
    const tampered = Buffer.from(bigText, 'utf8')
    tampered[0] = 0x42
    const badBlobs = new Map([[sha256Of(bigText), tampered]])
    const { manager: badManager } = makeManager({ root, blobs: badBlobs })
    const rev3 = makeConfig(3, {
      instructions: { text: { blob: sha256Of(bigText), size: Buffer.byteLength(bigText) } },
    })
    const failed = await badManager.apply({ deliveryId: 'd3', config: rev3, secrets: {} })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error.kind).toBe('network')
      expect(failed.error.message).not.toContain('SENTINEL')
    }
    expect(await readFile(join(root, 'state', 'agent-config', 'current'), 'utf8')).toBe('2\n')
    await expect(readState(root, 3, 'codex/instructions.md')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('失败时保留旧 current，且不留下半成品目录', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    await manager.apply({ deliveryId: 'd1', config: makeConfig(1), secrets: {} })
    const applied = await manager.apply({
      deliveryId: 'd2',
      config: makeConfig(2),
      secrets: { 'unknown-secret': 'x' },
    })
    expect(applied.ok).toBe(false)
    expect(manager.currentRev()).toBe(1)
    const names = await readdir(join(root, 'state', 'agent-config'))
    expect(names.sort()).toEqual(['1', 'current'])
  })

  it('同 rev 只轮换密钥时复用渲染结果', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    await manager.apply({ deliveryId: 'd1', config: makeConfig(1), secrets: { 'magpie-key': 'OLD' } })
    const before = await readState(root, 1, 'codex/instructions.md')
    await manager.apply({ deliveryId: 'd2', config: makeConfig(1), secrets: { 'magpie-key': 'NEW' } })
    expect(await readState(root, 1, 'codex/instructions.md')).toBe(before)
    const runtime = await manager.resolve('codex')
    if (!('unavailable' in runtime)) {
      expect(runtime.env.MAGPIE_API_KEY).toBe('NEW')
    }
  })

  it('重启后从 current/meta.json 恢复配置（缺密钥时报 missing-secret）', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    await manager.apply({ deliveryId: 'd1', config: makeConfig(1), secrets: { 'magpie-key': 'K' } })

    const { manager: restarted } = makeManager({ root })
    const unavailable = await restarted.resolve('codex')
    expect('unavailable' in unavailable).toBe(true)
    if ('unavailable' in unavailable) {
      expect(unavailable.unavailable.reason).toBe('missing-secret')
    }
    expect(restarted.currentRev()).toBe(1)
  })
})

describe('agent runtime provider', () => {
  it('引擎未安装 / 安装中 / 安装失败', async () => {
    const root = await tempDir()
    const { manager: missing } = makeManager({
      root,
      engines: readyEngines({ status: 'missing' }),
    })
    const missingResult = await missing.resolve('codex')
    expect('unavailable' in missingResult && missingResult.unavailable.reason).toBe('not-installed')

    const { manager: installing } = makeManager({
      root,
      engines: readyEngines({ status: 'installing', activeVersion: undefined }),
    })
    const installingResult = await installing.resolve('codex')
    expect('unavailable' in installingResult && installingResult.unavailable.reason).toBe(
      'installing',
    )

    const { manager: failed } = makeManager({
      root,
      engines: readyEngines({ status: 'failed' }),
    })
    const failedResult = await failed.resolve('codex')
    expect('unavailable' in failedResult && failedResult.unavailable.reason).toBe('install-failed')
  })

  it('无配置 / 引擎被停用 / 缺模型密钥', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    const noConfig = await manager.resolve('codex')
    expect('unavailable' in noConfig && noConfig.unavailable.reason).toBe('no-config')

    const disabled = makeConfig(1)
    disabled.engines.codex = { enabled: false, authMode: 'provider', providerId: 'magpie' }
    await manager.apply({ deliveryId: 'd1', config: disabled, secrets: { 'magpie-key': 'K' } })
    const disabledResult = await manager.resolve('codex')
    expect('unavailable' in disabledResult && disabledResult.unavailable.reason).toBe('no-config')

    const root2 = await tempDir()
    const { manager: noSecret } = makeManager({ root: root2 })
    await noSecret.apply({ deliveryId: 'd2', config: makeConfig(1), secrets: {} })
    const missingSecret = await noSecret.resolve('codex')
    expect('unavailable' in missingSecret && missingSecret.unavailable.reason).toBe(
      'missing-secret',
    )
  })
})

function fakeSystem(
  result: SystemProbeResult = {
    status: { status: 'ready', activeVersion: '1.5.14' },
    binPath: '/home/u/.local/bin/agy',
  },
  proxy: Record<string, string> = { https_proxy: 'http://proxy:1' },
): Pick<SystemEngineProbe, 'probe' | 'proxyEnv'> & { probes: number } {
  const fake = {
    probes: 0,
    async probe() {
      fake.probes += 1
      return { ...result, status: { ...result.status } }
    },
    async proxyEnv() {
      return { ...proxy }
    },
  }
  return fake
}

function agyConfig(rev: number, overrides: Partial<EffectiveAgentConfig> = {}): EffectiveAgentConfig {
  return makeConfig(rev, {
    instructions: {
      text: 'global instructions',
    },
    mcp: [
      {
        id: 'mcp-stdio',
        name: 'wolai',
        transport: {
          type: 'stdio',
          command: '/usr/bin/node',
          args: ['server.mjs'],
          env: {
            WOLAI_BASE: { literal: 'https://wolai.example' },
            WOLAI_TOKEN: { secret: { secretId: 'wolai-token' } },
          },
        },
        engines: { codex: { enabled: false }, agy: { enabled: true } },
      },
      {
        id: 'mcp-http',
        name: 'remote',
        transport: {
          type: 'http',
          url: 'https://remote.example/mcp',
          headers: { Authorization: { secret: { secretId: 'remote-token' } } },
        },
        engines: { codex: { enabled: true } },
      },
      {
        id: 'mcp-sse',
        name: 'legacy',
        transport: { type: 'sse', url: 'https://legacy.example/sse' },
        engines: { codex: { enabled: true } },
      },
      {
        id: 'mcp-off',
        name: 'off',
        transport: { type: 'stdio', command: 'off-server' },
        engines: { codex: { enabled: false } },
      },
    ],
    ...overrides,
  })
}

describe('system engine runtime (agy, A5)', () => {
  it('Broker 未托管安装 agy → not-installed；错误状态透传失败原因', async () => {
    const root = await tempDir()
    const { manager } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'missing', error: 'agy 未找到' } }),
      system: fakeSystem(),
    })
    const result = await manager.resolve('agy')
    expect(result).toEqual({ unavailable: { reason: 'not-installed', message: 'agy 未找到' } })

    const { manager: bare } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'missing' } }),
    })
    const bareResult = await bare.resolve('agy')
    expect('unavailable' in bareResult && bareResult.unavailable.reason).toBe('not-installed')
  })

  it('无配置：configRev=0，MCP 与指令为空，带代理变量；从 Broker 托管目录解析 agy，不检查模型服务', async () => {
    const root = await tempDir()
    const system = fakeSystem()
    const { manager } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'ready', activeVersion: '1.5.18' } }),
      system,
    })
    const runtime = await manager.resolve('agy')
    expect(runtime).toEqual({
      engine: 'agy',
      version: '1.5.18',
      binPath: '/fake/agy/1.5.18',
      configDir: '',
      configRev: 0,
      env: { https_proxy: 'http://proxy:1' },
      authMode: 'subscription',
      mcpServers: [],
    })
  })

  it('派生 MCP 转 ACP 形状（SSE、全停用排除）、密钥按值注入、只用全局指令；无模型服务也可用', async () => {
    const root = await tempDir()
    const { manager } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'ready', activeVersion: '1.5.18' } }),
      system: fakeSystem(),
    })
    const config = agyConfig(2, { providers: [] })
    const applied = await manager.apply({
      deliveryId: 'd1',
      config,
      secrets: { 'wolai-token': 'WOLAI-SECRET', 'remote-token': 'REMOTE-SECRET' },
    })
    expect(applied.ok).toBe(true)
    const runtime = await manager.resolve('agy')
    if ('unavailable' in runtime) throw new Error(runtime.unavailable.message)
    expect(runtime.configRev).toBe(2)
    expect(runtime.configDir).toBe(manager.configDirFor(2, 'agy'))
    expect(runtime.model).toBeUndefined()
    expect(runtime.mcpServers).toEqual([
      {
        name: 'wolai',
        command: '/usr/bin/node',
        args: ['server.mjs'],
        env: [
          { name: 'WOLAI_BASE', value: 'https://wolai.example' },
          { name: 'WOLAI_TOKEN', value: 'WOLAI-SECRET' },
        ],
      },
      {
        type: 'http',
        name: 'remote',
        url: 'https://remote.example/mcp',
        headers: [{ name: 'Authorization', value: 'REMOTE-SECRET' }],
      },
    ])
    expect(runtime.instructions).toContain('global instructions')
    expect(runtime.instructions).toContain('starhive-plan')
    expect(runtime.env.https_proxy).toBe('http://proxy:1')
    expect(Object.values(runtime.env)).toEqual(expect.arrayContaining(['WOLAI-SECRET', 'REMOTE-SECRET']))
    // 指令正文写在 rev 目录根，不含密钥；agy/ 与 codex/ 目录内不得生成冗余 AGENTS.md（防双份注入）。
    expect(await readState(root, 2, 'agy-instructions.md')).toContain('global instructions')
    await expect(readState(root, 2, 'agy/AGENTS.md')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readState(root, 2, 'codex/AGENTS.md')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readState(root, 2, 'codex/instructions.md')).toContain('global instructions')
  })

  it('engines.agy.enabled=false → no-config（已被 Agent 配置停用）', async () => {
    const root = await tempDir()
    const { manager } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'ready', activeVersion: '1.5.18' } }),
      system: fakeSystem(),
    })
    const base = agyConfig(1)
    await manager.apply({
      deliveryId: 'd1',
      config: { ...base, engines: { ...base.engines, agy: { enabled: false, authMode: 'subscription' } } },
      secrets: {},
    })
    expect(await manager.resolve('agy')).toEqual({
      unavailable: { reason: 'no-config', message: 'Antigravity 已被 Agent 配置停用' },
    })
  })

  it('已绑定 rev 的对话取该 rev 的 MCP 与指令，不取最新；旧 rev 被保留不 GC', async () => {
    const root = await tempDir()
    const { manager } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'ready', activeVersion: '1.5.18' } }),
      system: fakeSystem(),
    })
    const secrets = { 'wolai-token': 'W', 'remote-token': 'R' }
    await manager.apply({ deliveryId: 'd1', config: agyConfig(1), secrets })
    const first = await manager.resolve('agy', { configRev: 1 })
    expect('unavailable' in first).toBe(false)

    const next = agyConfig(2, { instructions: { text: 'new instructions' }, mcp: [] })
    await manager.apply({ deliveryId: 'd2', config: next, secrets: {} })
    const pinned = await manager.resolve('agy', { configRev: 1 })
    if ('unavailable' in pinned) throw new Error(pinned.unavailable.message)
    expect(pinned.configRev).toBe(1)
    expect(pinned.instructions).toContain('global instructions')
    expect(pinned.mcpServers?.map(server => server.name)).toEqual(['wolai', 'remote'])

    const latest = await manager.resolve('agy')
    if ('unavailable' in latest) throw new Error(latest.unavailable.message)
    expect(latest.configRev).toBe(2)
    expect(latest.instructions).toContain('new instructions')
    expect(latest.mcpServers).toEqual([])

    // 第三次 apply 后 rev 1 仍被保留（GC 不删除），缺失的 rev 回落到当前配置（不拒启）。
    await manager.apply({
      deliveryId: 'd3',
      config: agyConfig(3, { instructions: { text: 'latest v3' }, mcp: [] }),
      secrets: {},
    })
    expect(await readState(root, 1, 'agy-instructions.md')).toContain('global instructions')
    const fallback = await manager.resolve('agy', { configRev: 9 })
    if ('unavailable' in fallback) throw new Error(fallback.unavailable.message)
    expect(fallback.configRev).toBe(3)
    expect(fallback.instructions).toContain('latest v3')
    expect(fallback.mcpServers).toEqual([])
  })

  it('旧 rev 丢失回落：无当前配置回落为空配置；当前配置停用 agy 仍返回 no-config', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root, system: fakeSystem() })
    const emptyFallback = await manager.resolve('agy', { configRev: 5 })
    if ('unavailable' in emptyFallback) throw new Error(emptyFallback.unavailable.message)
    expect(emptyFallback.configRev).toBe(0)
    expect(emptyFallback.mcpServers).toEqual([])
    expect(emptyFallback.instructions).toBeUndefined()

    const disabledBase = agyConfig(6, { mcp: [] })
    await manager.apply({
      deliveryId: 'd1',
      config: {
        ...disabledBase,
        engines: { ...disabledBase.engines, agy: { enabled: false, authMode: 'subscription' } },
      },
      secrets: {},
    })
    expect(await manager.resolve('agy', { configRev: 5 })).toEqual({
      unavailable: { reason: 'no-config', message: 'Antigravity 已被 Agent 配置停用' },
    })
  })

  it.each([
    {
      name: 'rev 109（含 engines.codex/opencode 与 systemEngines.agy，缺 engines.agy/dsh）',
      rev: 109,
      legacyConfig: {
        rev: 109,
        updatedAt: '2026-12-28T00:00:00.000Z',
        deviceId: 'device-1',
        providers: [],
        instructions: { text: 'legacy 109' },
        engines: {
          codex: { enabled: true, authMode: 'provider', providerId: 'magpie' },
          opencode: { enabled: true, authMode: 'provider', providerId: 'magpie' },
        },
        systemEngines: { agy: { enabled: true } },
        skills: [],
        mcp: [],
      },
    },
    {
      name: 'rev 98（含 engines.codex 与 systemEngines.agy.defaultModel，缺 engines.agy）',
      rev: 98,
      legacyConfig: {
        rev: 98,
        updatedAt: '2026-12-20T00:00:00.000Z',
        deviceId: 'device-1',
        providers: [],
        instructions: { text: 'legacy 98' },
        engines: {
          codex: { enabled: true, authMode: 'subscription' },
        },
        systemEngines: { agy: { enabled: true, defaultModel: 'gemini-3-pro' } },
        skills: [],
        mcp: [],
      },
    },
    {
      name: 'rev 16（极早期旧快照，engines 字段缺失）',
      rev: 16,
      legacyConfig: {
        rev: 16,
        updatedAt: '2026-10-01T00:00:00.000Z',
        deviceId: 'device-1',
        providers: [],
        instructions: { text: 'legacy 16' },
        skills: [],
        mcp: [],
      },
    },
  ])(
    '历史 pinned 快照缺少 engines[engine] 时安全回落到 currentRev 并记录 warn：$name',
    async ({ rev, legacyConfig }) => {
      const root = await tempDir()
      const warns: string[] = []
      const warnLogger: Logger = {
        ...silentLogger,
        warn: (message: string) => {
          warns.push(message)
        },
      }
      await mkdir(join(root, 'state', 'agent-config', String(rev)), { recursive: true })
      await writeFile(
        join(root, 'state', 'agent-config', String(rev), 'meta.json'),
        JSON.stringify({ config: legacyConfig }),
      )

      // 1. 尚无 currentConfig 时，agy 安全回落为空配置（不抛 TypeError）并记录 warn
      const { manager: noCurrent } = makeManager({
        root,
        engines: fakeEngines({ agy: { status: 'ready', activeVersion: '1.5.18' } }),
        system: fakeSystem(),
        logger: warnLogger,
      })
      const emptyFallback = await noCurrent.resolve('agy', { configRev: rev })
      if ('unavailable' in emptyFallback) throw new Error(emptyFallback.unavailable.message)
      expect(emptyFallback.configRev).toBe(0)
      expect(warns.some(msg => msg.includes(`invalid cached agent config rev ${rev}`))).toBe(true)
      expect(
        warns.some(
          msg => msg.includes(`pinned agent config rev ${rev}`) && msg.includes('for agy') && msg.includes('empty config'),
        ),
      ).toBe(true)

      // 2. 存在 currentRev=110 时（通过 pinnedRevs 模拟真实活跃会话保活旧 rev 目录），自动回落到 rev 110 并正常解析 agy 与 dsh runtime
      warns.length = 0
      const { manager } = makeManager({
        root,
        engines: fakeEngines({
          agy: { status: 'ready', activeVersion: '1.5.18' },
          dsh: { status: 'ready', activeVersion: '0.2.0' },
        }),
        system: fakeSystem(),
        pinnedRevs: () => [rev],
        logger: warnLogger,
      })
      const applied = await manager.apply({
        deliveryId: 'd110',
        config: agyConfig(110, { instructions: { text: 'current 110 instructions' }, mcp: [] }),
        secrets: { 'magpie-key': 'KEY-110' },
      })
      expect(applied.ok).toBe(true)

      const agyRuntime = await manager.resolve('agy', { configRev: rev })
      if ('unavailable' in agyRuntime) throw new Error(agyRuntime.unavailable.message)
      expect(agyRuntime.configRev).toBe(110)
      expect(agyRuntime.instructions).toContain('current 110 instructions')
      expect(agyRuntime.configDir).toBe(manager.configDirFor(110, 'agy'))
      expect(
        warns.some(
          msg =>
            msg.includes(`pinned agent config rev ${rev}`) &&
            msg.includes('for agy') &&
            msg.includes('current rev 110'),
        ),
      ).toBe(true)

      const dshRuntime = await manager.resolve('dsh', { configRev: rev })
      if ('unavailable' in dshRuntime) throw new Error(dshRuntime.unavailable.message)
      expect(dshRuntime.configRev).toBe(110)
      expect(
        warns.some(
          msg =>
            msg.includes(`pinned agent config rev ${rev}`) &&
            msg.includes('for dsh') &&
            msg.includes('current rev 110'),
        ),
      ).toBe(true)
    },
  )

  it('旧 Schema 历史 rev（缺少 engines.agy）被自动忽略并回落到当前有效 rev', async () => {
    const root = await tempDir()
    const { manager } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'ready', activeVersion: '1.5.18' } }),
      system: fakeSystem(),
    })
    await manager.apply({
      deliveryId: 'd110',
      config: agyConfig(110, { instructions: { text: 'v110 instructions' }, mcp: [] }),
      secrets: {},
    })

    // 模拟升级前存量 rev 109：engines 不含 agy，仅在旧 systemEngines.agy 中存在
    const legacy109Dir = join(root, 'state', 'agent-config', '109')
    await mkdir(legacy109Dir, { recursive: true })
    const legacyConfig = {
      ...makeConfig(109),
      engines: {
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/codex' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
      },
      systemEngines: { agy: { enabled: true } },
    }
    await writeFile(join(legacy109Dir, 'meta.json'), `${JSON.stringify({ config: legacyConfig }, null, 2)}\n`)

    const resolved = await manager.resolve('agy', { configRev: 109 })
    expect('unavailable' in resolved).toBe(false)
    if (!('unavailable' in resolved)) {
      expect(resolved.configRev).toBe(110)
      expect(resolved.configDir).toBe(manager.configDirFor(110, 'agy'))
      expect(resolved.instructions).toContain('v110 instructions')
    }
  })

  it('current 指向旧 Schema 或损坏 meta.json 时 load 安全忽略不抛错', async () => {
    const root = await tempDir()
    const legacy109Dir = join(root, 'state', 'agent-config', '109')
    await mkdir(legacy109Dir, { recursive: true })
    await writeFile(join(root, 'state', 'agent-config', 'current'), '109\n')
    const legacyConfig = {
      ...makeConfig(109),
      engines: {
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/codex' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
      },
      systemEngines: { agy: { enabled: true } },
    }
    await writeFile(join(legacy109Dir, 'meta.json'), `${JSON.stringify({ config: legacyConfig }, null, 2)}\n`)

    const { manager } = makeManager({
      root,
      engines: fakeEngines({
        agy: { status: 'ready', activeVersion: '1.5.18' },
        codex: { status: 'ready', activeVersion: '0.1.0' },
      }),
      system: fakeSystem(),
    })

    const agyRuntime = await manager.resolve('agy')
    expect('unavailable' in agyRuntime).toBe(false)
    if (!('unavailable' in agyRuntime)) {
      expect(agyRuntime.configRev).toBe(0)
      expect(agyRuntime.mcpServers).toEqual([])
    }
    expect(manager.currentRev()).toBeNull()
    expect(manager.currentConfig()).toBeNull()

    const codexRuntime = await manager.resolve('codex')
    expect('unavailable' in codexRuntime && codexRuntime.unavailable.reason).toBe('no-config')
  })

  it('resolve 透传 system probe 刷新到的 extraPathDirs 给引擎子进程启动', async () => {
    const root = await tempDir()
    const extraDirs = ['C:\\Users\\demo\\AppData\\Roaming\\npm', 'C:\\Program Files\\nodejs']
    const { manager } = makeManager({
      root,
      system: {
        ...fakeSystem(),
        current: () => ({
          status: { status: 'ready', activeVersion: '1.5.14' },
          binPath: 'C:\\Users\\demo\\AppData\\Roaming\\npm\\agy.cmd',
          extraPathDirs: extraDirs,
        }),
      },
    })
    const runtime = await manager.resolve('agy')
    if ('unavailable' in runtime) throw new Error(runtime.unavailable.message)
    expect(runtime.extraPathDirs).toEqual(extraDirs)
  })

  it('agy 使用隔离 configDir 供 --add-dir 挂载，不写入 ~/.gemini/config 全局文件', async () => {
    const root = await tempDir()
    const home = await tempDir()
    const cfg = agyConfig(1, { mcp: [] })
    const starhiveJson = join(home, '.gemini', 'config', 'starhive-skills.json')

    const { manager: defaultMgr } = makeManager({ root, home, system: fakeSystem() })
    await defaultMgr.apply({ deliveryId: 'd1', config: cfg, secrets: {} })
    await expect(readFile(starhiveJson, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    const runtime = await defaultMgr.resolve('agy')
    if ('unavailable' in runtime) throw new Error(runtime.unavailable.message)
    expect(runtime.configDir).toBe(join(root, 'state', 'agent-config', '1', 'agy'))
  })

  it('pinnedRevs 跨 broker 重启保活未关闭对话引用的 rev，且读取异常时不误删', async () => {
    const root = await tempDir()
    const { manager: beforeRestart } = makeManager({ root, system: fakeSystem() })
    await beforeRestart.apply({
      deliveryId: 'd1',
      config: agyConfig(2, { instructions: { text: 'rev2 instructions' }, mcp: [] }),
      secrets: {},
    })

    // 模拟 broker 重启：全新的 AgentConfigManager（内存 retained/systemPinned 为空），
    // 通过 pinnedRevs 报告磁盘上未关闭会话仍引用 rev 2。
    let activeRevs: number[] = [2]
    let shouldThrow = false
    const { manager: afterRestart } = makeManager({
      root,
      system: fakeSystem(),
      pinnedRevs: async () => {
        if (shouldThrow) throw new Error('fs hiccup')
        return activeRevs
      },
    })
    await afterRestart.apply({
      deliveryId: 'd2',
      config: agyConfig(6, { instructions: { text: 'rev6 instructions' }, mcp: [] }),
      secrets: {},
    })
    expect(await readState(root, 2, 'agy-instructions.md')).toContain('rev2 instructions')
    const pinned = await afterRestart.resolve('agy', { configRev: 2 })
    if ('unavailable' in pinned) throw new Error(pinned.unavailable.message)
    expect(pinned.configRev).toBe(2)
    expect(pinned.instructions).toContain('rev2 instructions')

    // pinnedRevs 抛错时跳过本次 GC，不误删已有目录（如 rev 6）。
    shouldThrow = true
    await afterRestart.apply({
      deliveryId: 'd3',
      config: agyConfig(7, { instructions: { text: 'rev7 instructions' }, mcp: [] }),
      secrets: {},
    })
    expect(await readState(root, 6, 'agy-instructions.md')).toContain('rev6 instructions')

    // 当未关闭会话不再引用 rev 6，且不再引用 rev 2（新实例），GC 清理无引用的旧目录。
    shouldThrow = false
    activeRevs = []
    const { manager: cleanRestart } = makeManager({
      root,
      system: fakeSystem(),
      pinnedRevs: () => activeRevs,
    })
    await cleanRestart.apply({
      deliveryId: 'd4',
      config: agyConfig(8, { instructions: { text: 'rev8 instructions' }, mcp: [] }),
      secrets: {},
    })
    const remaining = (await readdir(join(root, 'state', 'agent-config'))).filter(name =>
      /^\d+$/.test(name),
    )
    expect(remaining).toEqual(['8'])
  })
})

describe('agent config scan', () => {
  async function writeFixtureHome(home: string): Promise<string> {
    const codex = join(home, '.codex')
    await mkdir(join(codex, 'skills', '.system', 'builtin'), { recursive: true })
    await mkdir(join(codex, 'skills', 'commit-zh', 'scripts'), { recursive: true })
    await mkdir(join(codex, 'agents'), { recursive: true })

    const bigBody = `${'B'.repeat(MAX_AGENT_INLINE_CONTENT_BYTES + 1024)}END-MARKER`

    await writeFile(join(codex, 'AGENTS.md'), 'Codex global instructions\n')
    await writeFile(
      join(codex, 'config.toml'),
      [
        'model = "group/codex"',
        'model_provider = "magpie"',
        '',
        '[model_providers.magpie]',
        'name = "magpie"',
        'base_url = "https://magpie.example/v1"',
        'env_key = "MAGPIE_API_KEY"',
        '',
        '[mcp_servers.stub]',
        'command = "node"',
        'args = ["stub.mjs"]',
        'env_vars = ["STUB_TOKEN"]',
        '',
        '[mcp_servers.remote]',
        'url = "https://remote.example/mcp"',
        'bearer_token_env_var = "REMOTE_TOKEN"',
        '',
      ].join('\n'),
    )
    await writeFile(
      join(codex, 'skills', '.system', 'builtin', 'SKILL.md'),
      '---\nname: builtin\ndescription: builtin\n---\n\nhidden\n',
    )
    await writeFile(
      join(codex, 'agents', 'reviewer.toml'),
      'name = "reviewer"\ndescription = "Codex reviewer"\ndeveloper_instructions = "Review."\n',
    )

    await writeFile(
      join(codex, 'skills', 'commit-zh', 'SKILL.md'),
      `---\nname: commit-zh\ndescription: Commit in Chinese\n---\n\n${bigBody}`,
    )
    await writeFile(join(codex, 'skills', 'commit-zh', 'scripts', 'run.sh'), '#!/bin/sh\necho committed\n', {
      mode: 0o755,
    })
    return bigBody
  }

  it('只读扫描本机配置：密钥只标 needsSecret、插件跳过、大正文进 blob、帧在预算内', async () => {
    const root = await tempDir()
    const home = await tempDir()
    const bigBody = await writeFixtureHome(home)
    const { manager } = makeManager({ root, home })

    const scan = await manager.scan()
    const serialized = JSON.stringify(scan)
    expect(serialized).not.toContain('SENTINEL-MCP-TOKEN')
    expect(serialized).not.toContain('SENTINEL-HEADER')
    expect(utf8ByteLength(JSON.stringify({ t: 'res', id: 0, ok: true, body: scan }))).toBeLessThan(
      MAX_TEXT_FRAME_BYTES,
    )

    expect(scan.model).toMatchObject({
      baseUrl: 'https://magpie.example/v1',
    })
    expect(scan.plugins).toEqual([])
    expect(scan.agents.map(item => item.name).sort()).toEqual(['reviewer'])

    const codexSkill = scan.skills.find(skill => skill.name === 'commit-zh')
    expect(codexSkill).toBeDefined()
    expect(typeof codexSkill!.body).toBe('object')
    const bodyRef = codexSkill!.body as { blob: string; size: number }
    expect(bodyRef.size).toBeGreaterThan(MAX_AGENT_INLINE_CONTENT_BYTES)

    // 分块拉回大正文，末尾 marker 必须原样返回。
    const chunks: string[] = []
    let offset = 0
    for (;;) {
      const chunk = await manager.scanBlobGet({
        scanId: scan.scanId,
        sha256: bodyRef.blob,
        offset,
        length: 512 * 1024,
      })
      chunks.push(chunk.data)
      offset += Buffer.from(chunk.data, 'base64').byteLength
      if (chunk.eof) break
    }
    const body = Buffer.concat(chunks.map(chunk => Buffer.from(chunk, 'base64'))).toString('utf8')
    expect(body).toBe(`\n${bigBody}`)
    expect(sha256(body)).toBe(bodyRef.blob)

    const file = codexSkill!.files.find(item => item.path === 'scripts/run.sh')
    expect(file).toBeDefined()
    expect(file!.executable).toBe(true)
    const fileChunk = await manager.scanBlobGet({
      scanId: scan.scanId,
      sha256: file!.sha256,
      offset: 0,
      length: 4096,
    })
    expect(Buffer.from(fileChunk.data, 'base64').toString('utf8')).toBe(
      '#!/bin/sh\necho committed\n',
    )

    // 内置 .system skill 必须跳过。
    expect(scan.skills.some(skill => skill.name === 'builtin')).toBe(false)

    // 密钥字段只标 needsSecret。
    const remote = scan.mcp.find(server => server.name === 'remote')
    if (remote?.transport.type === 'http') {
      expect(remote.transport.headers?.find(item => item.key === 'Authorization')?.value).toEqual({
        needsSecret: true,
      })
    }
    const stub = scan.mcp.find(server => server.name === 'stub')
    if (stub?.transport.type === 'stdio') {
      expect(stub.transport.env?.find(item => item.key === 'STUB_TOKEN')?.value).toEqual({
        needsSecret: true,
      })
    }

    await expect(
      manager.scanBlobGet({ scanId: 'scan-missing', sha256: bodyRef.blob, offset: 0, length: 1 }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('agent config model test', () => {
  async function serveModel(handler: (path: string, body: string, headers: Record<string, string | string[] | undefined>) => { status: number; body: string }): Promise<string> {
    let capturedPath = ''
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => {
        body += chunk
      })
      request.on('end', () => {
        capturedPath = request.url ?? ''
        const result = handler(capturedPath, body, request.headers)
        response.writeHead(result.status, { 'content-type': 'application/json' })
        response.end(result.body)
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('成功时返回 ok 与延迟；鉴权失败映射 auth', async () => {
    let seenPath = ''
    let seenBody = ''
    let seenKey = ''
    const base = await serveModel((path, body, headers) => {
      seenPath = path
      seenBody = body
      seenKey = String(headers['x-api-key'] ?? '')
      return { status: 200, body: '{"id":"msg_1"}' }
    })
    const root = await tempDir()
    const config = makeConfig(1, {
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: base,
          keySecret: { secretId: 'magpie-key' },
          protocols: ['anthropic-messages'],
        },
      ],
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
      },
    })
    const { manager } = makeManager({ root })
    await manager.apply({ deliveryId: 'd1', config, secrets: { 'magpie-key': 'SENTINEL-KEY' } })
    const result = await manager.modelTest()
    expect(result.ok).toBe(true)
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    expect(seenPath).toBe('/v1/messages')
    expect(seenKey).toBe('SENTINEL-KEY')
    expect(JSON.parse(seenBody)).toMatchObject({ model: 'group/main', max_tokens: 1 })
    expect(JSON.stringify(result)).not.toContain('SENTINEL-KEY')
  })

  it('401 映射 auth，且错误信息不含密钥', async () => {
    const base = await serveModel(() => ({ status: 401, body: '{"error":"invalid api key"}' }))
    const root = await tempDir()
    const config = makeConfig(1, {
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: base,
          keySecret: { secretId: 'magpie-key' },
          protocols: ['anthropic-messages'],
        },
      ],
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
      },
    })
    const { manager } = makeManager({ root })
    await manager.apply({ deliveryId: 'd1', config, secrets: { 'magpie-key': 'SENTINEL-KEY' } })
    const result = await manager.modelTest()
    expect(result.ok).toBe(false)
    expect(result.kind).toBe('auth')
    expect(JSON.stringify(result)).not.toContain('SENTINEL-KEY')
  })

  it('支持多 Provider 指定 providerId 测速与官方订阅软链本机凭据', async () => {
    const seenAuths: string[] = []
    const base = await serveModel((_path, _body, headers) => {
      seenAuths.push(String(headers['x-api-key'] ?? ''))
      return { status: 200, body: '{"id":"msg_alt"}' }
    })
    const root = await tempDir()
    const home = await tempDir()
    await mkdir(join(home, '.codex'), { recursive: true })
    await writeFile(join(home, '.codex', 'auth.json'), '{"tokens":{"access_token":"tok"}}')

    const config = makeConfig(2, {
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://unused.example',
          keySecret: { secretId: 'magpie-key' },
        },
        {
          id: 'alt',
          name: 'alt',
          baseUrl: base,
          keySecret: { secretId: 'alt-key' },
          protocols: ['anthropic-messages'],
          models: [{ id: 'alt-sonnet' }],
        },
      ],
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'subscription' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'alt', defaultModel: 'alt-sonnet' },
      },
    })
    const manager = createAgentConfigManager({
      root,
      home,
      engines: readyEngines(),
      requestBlob: blobGetterFrom(new Map()).getter,
      logger: silentLogger,
    })
    await manager.apply({
      deliveryId: 'd-multi',
      config,
      secrets: { 'magpie-key': 'KEY-1', 'alt-key': 'KEY-ALT' },
    })

    const altTest = await manager.modelTest('alt')
    expect(altTest.ok).toBe(true)
    expect(seenAuths).toEqual(['KEY-ALT'])

    const codexRuntime = await manager.resolve('codex')
    expect('unavailable' in codexRuntime).toBe(false)
    if (!('unavailable' in codexRuntime)) {
      expect(codexRuntime.authMode).toBe('subscription')
      const authContent = await readFile(join(codexRuntime.configDir, 'auth.json'), 'utf8')
      expect(authContent).toContain('access_token')
    }
  })

  it('托管引擎 resolve 尊重 pin.configRev，并在旧 rev 缺失时平滑回落到当前 rev', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    const rev1 = makeConfig(1, {
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/rev1' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
      },
    })
    const rev2 = makeConfig(2, {
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/rev2' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
      },
    })
    await manager.apply({ deliveryId: 'd1', config: rev1, secrets: { 'magpie-key': 'KEY' } })
    manager.retainRev(1)
    await manager.apply({ deliveryId: 'd2', config: rev2, secrets: { 'magpie-key': 'KEY' } })

    const pinned = await manager.resolve('codex', { configRev: 1 })
    expect('unavailable' in pinned).toBe(false)
    if (!('unavailable' in pinned)) {
      expect(pinned.configRev).toBe(1)
      expect(pinned.model).toBe('group/rev1')
      expect(pinned.configDir).toBe(manager.configDirFor(1, 'codex'))
    }

    const fallback = await manager.resolve('codex', { configRev: 999 })
    expect('unavailable' in fallback).toBe(false)
    if (!('unavailable' in fallback)) {
      expect(fallback.configRev).toBe(2)
      expect(fallback.model).toBe('group/rev2')
    }
  })

  it('resolveRuntime 遇 not-installed 时按需触发 system.probe 并使 dsh 在 provider 模式下立即可用', async () => {
    const root = await tempDir()
    const engines = createEngineManager({ root, platform: 'linux-x64', logger: silentLogger })
    let probeCalls = 0
    const system: Pick<SystemEngineProbe, 'probe' | 'proxyEnv'> = {
      async probe(engine) {
        probeCalls += 1
        if (engine === 'dsh') {
          const result: SystemProbeResult = {
            status: { status: 'ready', activeVersion: '0.3.0-rc.3' },
            binPath: '/home/user/.local/bin/dsh',
          }
          engines.setSystemStatus('dsh', result.status, result.binPath)
          return result
        }
        return { status: { status: 'missing' } }
      },
      async proxyEnv() {
        return {}
      },
    }
    const { manager } = makeManager({ root, engines, system })
    const config = makeConfig(1, {
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/codex' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'deepseek-chat' },
      },
    })
    await manager.apply({ deliveryId: 'd-dsh', config, secrets: { 'magpie-key': 'KEY-DSH' } })

    expect(engines.installed('dsh')).toBeNull()
    const runtime = await manager.resolve('dsh')
    expect(probeCalls).toBe(1)
    expect('unavailable' in runtime).toBe(false)
    if (!('unavailable' in runtime)) {
      expect(runtime.engine).toBe('dsh')
      expect(runtime.version).toBe('0.3.0-rc.3')
      expect(runtime.binPath).toBe('/home/user/.local/bin/dsh')
      expect(runtime.authMode).toBe('provider')
      expect(runtime.configDir).toBe(manager.configDirFor(1, 'dsh'))
      expect(runtime.mcpServers?.some(server => server.name === 'starhive-tasks')).toBe(true)
      expect(await readFile(join(runtime.configDir, 'starhive.patch.yml'), 'utf8')).toContain('magpie')
    }
  })

  it('渲染 schema 版本变更使同 rev 旧 .fingerprint 失效并自动重渲染，二次应用命中新缓存', async () => {
    const root = await tempDir()
    const blobContent = Buffer.from('# extra instructions\n', 'utf8')
    const blobSha = sha256(blobContent)
    const blobs = new Map([[blobSha, blobContent]])
    const config = makeConfig(76, {
      instructions: { text: { blob: blobSha, size: blobContent.byteLength } },
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/codex' },
        dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'deepseek-chat' },
      },
    })

    const revDir = join(root, 'state', 'agent-config', '76')
    await mkdir(join(revDir, 'dsh'), { recursive: true })
    await writeFile(join(root, 'state', 'agent-config', 'current'), '76\n')
    await writeFile(join(revDir, 'meta.json'), `${JSON.stringify({ config }, null, 2)}\n`)
    // 模拟升级前按旧载荷（无 renderSchemaVersion）写入的 .fingerprint 与旧对象格式 dsh patch
    const legacyFingerprint = sha256(
      Buffer.from(JSON.stringify({ config, systemSkills: systemSkillsFingerprintData() }), 'utf8'),
    )
    await writeFile(join(revDir, '.fingerprint'), `${legacyFingerprint}\n`)
    await writeFile(join(revDir, 'dsh', 'starhive.patch.yml'), 'providers:\n  magpie:\n    base_url: https://magpie.example\n')

    const { getter, calls } = blobGetterFrom(blobs)
    const manager = createAgentConfigManager({
      root,
      engines: readyEngines(),
      requestBlob: getter,
      logger: silentLogger,
    })

    const first = await manager.apply({
      deliveryId: 'd-upgrade-1',
      config,
      secrets: { 'magpie-key': 'KEY-DSH' },
    })
    expect(first.ok).toBe(true)
    expect(calls.length).toBeGreaterThan(0)

    const renderedPatch = await readFile(join(revDir, 'dsh', 'starhive.patch.yml'), 'utf8')
    expect(renderedPatch).toContain('- id: llm-pi-ai')
    const expectedNewFingerprint = sha256(
      Buffer.from(
        JSON.stringify({
          renderSchemaVersion: AGENT_CONFIG_RENDER_SCHEMA_VERSION,
          config,
          systemSkills: systemSkillsFingerprintData(),
        }),
        'utf8',
      ),
    )
    expect((await readFile(join(revDir, '.fingerprint'), 'utf8')).trim()).toBe(expectedNewFingerprint)

    const callsAfterFirst = calls.length
    const second = await manager.apply({
      deliveryId: 'd-upgrade-2',
      config,
      secrets: { 'magpie-key': 'KEY-DSH' },
    })
    expect(second.ok).toBe(true)
    expect(calls.length).toBe(callsAfterFirst)
  })
})
