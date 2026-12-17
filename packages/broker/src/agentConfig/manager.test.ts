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
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { createEngineManager, type EngineManager } from '../engines/installer.js'
import type { SystemEngineProbe, SystemProbeResult } from '../engines/system.js'
import { silentLogger } from '../log.js'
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
    model: {
      name: 'magpie',
      baseUrl: 'https://magpie.example',
      keySecret: { secretId: 'magpie-key' },
      defaultModels: { claude: 'group/claude', codex: 'group/codex', opencode: 'group/opencode' },
    },
    instructions: { text: 'global instructions' },
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    skills: [],
    mcp: [],
    agents: [],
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
      'claude' | 'codex' | 'opencode' | 'agy' | 'dsh',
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
  syncAgyGlobalSkills?: boolean
  modelTestFetch?: typeof fetch
}): { manager: AgentConfigManager; calls: { sha256: string; offset: number; length: number }[] } {
  const { getter, calls } = blobGetterFrom(options.blobs ?? new Map())
  const manager = createAgentConfigManager({
    root: options.root,
    ...(options.home !== undefined ? { home: options.home } : {}),
    engines: options.engines ?? readyEngines(),
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.pinnedRevs !== undefined ? { pinnedRevs: options.pinnedRevs } : {}),
    ...(options.syncAgyGlobalSkills !== undefined
      ? { syncAgyGlobalSkills: options.syncAgyGlobalSkills }
      : {}),
    requestBlob: getter,
    logger: silentLogger,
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

    const claudeConfig = await readState(root, 1, 'claude/CLAUDE.md')
    expect(claudeConfig).toContain('global instructions')
    const codexToml = await readState(root, 1, 'codex/config.toml')
    expect(codexToml).toContain('model_provider = "magpie"')
    const opencodeJson = await readState(root, 1, 'opencode/opencode.json')
    expect(opencodeJson).toContain('@opencode/ai/providers/anthropic-compatible')

    for (const directory of ['claude', 'codex', 'opencode']) {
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

  it('EngineRuntime 携带 agentConfig.v2 的按引擎模型目录', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    const config = makeConfig(1, {
      model: {
        name: 'magpie',
        baseUrl: 'https://magpie.example',
        keySecret: { secretId: 'magpie-key' },
        defaultModels: { claude: 'group/claude', codex: 'group/codex', opencode: 'group/opencode' },
        models: {
          claude: [{ id: 'group/alt', variants: ['fast'], efforts: ['low'], thinking: true }],
        },
      },
    })
    await manager.apply({ deliveryId: 'd1', config, secrets: { 'magpie-key': 'K' } })

    const runtime = await manager.resolve('claude')
    expect('unavailable' in runtime).toBe(false)
    if (!('unavailable' in runtime)) {
      expect(runtime.model).toBe('group/claude')
      expect(runtime.models).toEqual([
        { id: 'group/alt', variants: ['fast'], efforts: ['low'], thinking: true },
      ])
    }
    // 未配置目录的引擎不带 models。
    const codex = await manager.resolve('codex')
    if (!('unavailable' in codex)) expect(codex.models).toBeUndefined()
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
    expect(await readState(root, 2, 'claude/CLAUDE.md')).toContain('TAIL-MARKER')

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
    await expect(readState(root, 3, 'claude/CLAUDE.md')).rejects.toMatchObject({ code: 'ENOENT' })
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
    expect(names.sort()).toEqual(['1', 'current', 'current-agy-skills'])
  })

  it('同 rev 只轮换密钥时复用渲染结果', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    await manager.apply({ deliveryId: 'd1', config: makeConfig(1), secrets: { 'magpie-key': 'OLD' } })
    const before = await readState(root, 1, 'claude/CLAUDE.md')
    await manager.apply({ deliveryId: 'd2', config: makeConfig(1), secrets: { 'magpie-key': 'NEW' } })
    expect(await readState(root, 1, 'claude/CLAUDE.md')).toBe(before)
    const runtime = await manager.resolve('claude')
    if (!('unavailable' in runtime)) {
      expect(runtime.env.ANTHROPIC_AUTH_TOKEN).toBe('NEW')
    }
  })

  it('重启后从 current/meta.json 恢复配置（缺密钥时报 missing-secret）', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    await manager.apply({ deliveryId: 'd1', config: makeConfig(1), secrets: { 'magpie-key': 'K' } })

    const { manager: restarted } = makeManager({ root })
    const unavailable = await restarted.resolve('claude')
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
    const missingResult = await missing.resolve('claude')
    expect('unavailable' in missingResult && missingResult.unavailable.reason).toBe('not-installed')

    const { manager: installing } = makeManager({
      root,
      engines: readyEngines({ status: 'installing', activeVersion: undefined }),
    })
    const installingResult = await installing.resolve('claude')
    expect('unavailable' in installingResult && installingResult.unavailable.reason).toBe(
      'installing',
    )

    const { manager: failed } = makeManager({
      root,
      engines: readyEngines({ status: 'failed' }),
    })
    const failedResult = await failed.resolve('claude')
    expect('unavailable' in failedResult && failedResult.unavailable.reason).toBe('install-failed')
  })

  it('无配置 / 引擎被停用 / 缺模型密钥', async () => {
    const root = await tempDir()
    const { manager } = makeManager({ root })
    const noConfig = await manager.resolve('claude')
    expect('unavailable' in noConfig && noConfig.unavailable.reason).toBe('no-config')

    const disabled = makeConfig(1)
    disabled.engines.codex = { enabled: false }
    await manager.apply({ deliveryId: 'd1', config: disabled, secrets: { 'magpie-key': 'K' } })
    const disabledResult = await manager.resolve('codex')
    expect('unavailable' in disabledResult && disabledResult.unavailable.reason).toBe('no-config')

    const root2 = await tempDir()
    const { manager: noSecret } = makeManager({ root: root2 })
    await noSecret.apply({ deliveryId: 'd2', config: makeConfig(1), secrets: {} })
    const missingSecret = await noSecret.resolve('claude')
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
      byEngine: { claude: { append: 'claude only' } },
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
        engines: { claude: { enabled: true }, codex: { enabled: false }, opencode: { enabled: false } },
      },
      {
        id: 'mcp-http',
        name: 'remote',
        transport: {
          type: 'http',
          url: 'https://remote.example/mcp',
          headers: { Authorization: { secret: { secretId: 'remote-token' } } },
        },
        engines: { claude: { enabled: false }, codex: { enabled: true }, opencode: { enabled: false } },
      },
      {
        id: 'mcp-sse',
        name: 'legacy',
        transport: { type: 'sse', url: 'https://legacy.example/sse' },
        engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
      },
      {
        id: 'mcp-off',
        name: 'off',
        transport: { type: 'stdio', command: 'off-server' },
        engines: { claude: { enabled: false }, codex: { enabled: false }, opencode: { enabled: false } },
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
    const config = agyConfig(2, { model: null })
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

  it('systemEngines.agy.enabled=false → no-config（已被 Agent 配置停用）', async () => {
    const root = await tempDir()
    const { manager } = makeManager({
      root,
      engines: fakeEngines({ agy: { status: 'ready', activeVersion: '1.5.18' } }),
      system: fakeSystem(),
    })
    await manager.apply({
      deliveryId: 'd1',
      config: agyConfig(1, { systemEngines: { agy: { enabled: false } } }),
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

    await manager.apply({
      deliveryId: 'd1',
      config: agyConfig(6, { systemEngines: { agy: { enabled: false } }, mcp: [] }),
      secrets: {},
    })
    expect(await manager.resolve('agy', { configRev: 5 })).toEqual({
      unavailable: { reason: 'no-config', message: 'Antigravity 已被 Agent 配置停用' },
    })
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

  it('agy 全局 Skills 同步默认关闭且不影响 --add-dir 隔离目录，同 rev 重启可清理旧版残留', async () => {
    const root = await tempDir()
    const home = await tempDir()
    const cfg = agyConfig(1, { mcp: [] })
    const starhiveJson = join(home, '.gemini', 'config', 'starhive-skills.json')
    const userSkillsJson = join(home, '.gemini', 'config', 'skills.json')

    // 1. 默认关闭：不写入 ~/.gemini/config，但 resolve('agy') 仍提供隔离 configDir 供 --add-dir 挂载
    const { manager: defaultMgr } = makeManager({ root, home, system: fakeSystem() })
    await defaultMgr.apply({ deliveryId: 'd1', config: cfg, secrets: {} })
    await expect(readFile(starhiveJson, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    const runtime = await defaultMgr.resolve('agy')
    if ('unavailable' in runtime) throw new Error(runtime.unavailable.message)
    expect(runtime.configDir).toBe(join(root, 'state', 'agent-config', '1', 'agy'))

    // 2. 显式 opt-in 开启后写入全局配置，随后关闭并以同 rev 重启 apply：自动清空残留导出项并剔除 inherits
    const { manager: optInMgr } = makeManager({
      root, home, system: fakeSystem(), syncAgyGlobalSkills: true,
    })
    await optInMgr.apply({ deliveryId: 'd2', config: cfg, secrets: {} })
    expect((JSON.parse(await readFile(starhiveJson, 'utf8')) as { entries: unknown[] }).entries).toHaveLength(1)

    const { manager: afterRestart } = makeManager({
      root, home, system: fakeSystem(), syncAgyGlobalSkills: false,
    })
    await afterRestart.apply({ deliveryId: 'd3', config: cfg, secrets: {} })
    expect(JSON.parse(await readFile(starhiveJson, 'utf8'))).toEqual({ entries: [] })
    expect(JSON.parse(await readFile(userSkillsJson, 'utf8'))).toEqual({})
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
    const claude = join(home, '.claude')
    const codex = join(home, '.codex')
    const opencode = join(home, '.config', 'opencode')
    await mkdir(join(claude, 'skills', 'commit-zh', 'scripts'), { recursive: true })
    await mkdir(join(claude, 'agents'), { recursive: true })
    await mkdir(join(claude, 'plugins', 'bar'), { recursive: true })
    await mkdir(join(codex, 'skills', '.system', 'builtin'), { recursive: true })
    await mkdir(join(codex, 'agents'), { recursive: true })
    await mkdir(join(opencode, 'skills', 'oc-skill'), { recursive: true })
    await mkdir(join(opencode, 'agents'), { recursive: true })

    const bigBody = `${'B'.repeat(MAX_AGENT_INLINE_CONTENT_BYTES + 1024)}END-MARKER`
    await writeFile(
      join(claude, 'skills', 'commit-zh', 'SKILL.md'),
      `---\nname: commit-zh\ndescription: Chinese commits\n---\n\n${bigBody}\n`,
    )
    const script = '#!/bin/sh\necho committed\n'
    await writeFile(join(claude, 'skills', 'commit-zh', 'scripts', 'run.sh'), script, {
      mode: 0o755,
    })
    await writeFile(
      join(claude, 'agents', 'oracle.md'),
      '---\nname: oracle\ndescription: Review agent\ntools: Read, Grep\n---\n\nBe careful.\n',
    )
    await writeFile(join(claude, 'CLAUDE.md'), 'Claude global instructions\n')
    await writeFile(
      join(claude, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://magpie.example',
          ANTHROPIC_AUTH_TOKEN: 'SENTINEL-CLAUDE-TOKEN',
          ANTHROPIC_MODEL: 'group/main',
        },
        hooks: { Stop: [] },
        enabledPlugins: { 'plugin-market@foo': true },
      }),
    )
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          wolai: {
            command: 'node',
            args: ['wolai.mjs'],
            env: { WOLAI_TOKEN: 'SENTINEL-MCP-TOKEN', WOLAI_BASE: 'https://wolai.example' },
          },
          remote: {
            type: 'http',
            url: 'https://remote.example/mcp',
            headers: { Authorization: 'Bearer SENTINEL-HEADER', 'X-Trace': 'trace' },
          },
        },
      }),
    )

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

    await writeFile(join(opencode, 'AGENTS.md'), 'OpenCode global instructions\n')
    await writeFile(
      join(opencode, 'opencode.json'),
      JSON.stringify({
        providers: {
          magpie: {
            package: '@opencode/ai/providers/anthropic-compatible',
            env: ['MAGPIE_KEY'],
            settings: { baseURL: 'https://magpie.example' },
            models: { 'group/opencode': { name: 'group/opencode' } },
          },
        },
        mcp: {
          servers: {
            local: { type: 'local', command: ['node', 'local.mjs'], environment: { TOKEN: '{env:LOCAL_TOKEN}' } },
            remote: { type: 'remote', url: 'https://remote.example/mcp', headers: { Authorization: '{env:REMOTE_TOKEN}' } },
          },
        },
        agent: { 'oc-agent': { description: 'OpenCode agent', mode: 'subagent' } },
        plugin: ['some-plugin'],
      }),
    )
    await writeFile(
      join(opencode, 'skills', 'oc-skill', 'SKILL.md'),
      '---\nname: oc-skill\ndescription: OpenCode skill\n---\n\ndo it\n',
    )
    await writeFile(
      join(opencode, 'agents', 'oc-agent.md'),
      '---\ndescription: OpenCode agent\nmode: subagent\n---\n\nDo the thing.\n',
    )
    return bigBody
  }

  it('只读扫描本机配置：密钥只标 needsSecret、插件跳过、大正文进 blob、帧在预算内', async () => {
    const root = await tempDir()
    const home = await tempDir()
    const bigBody = await writeFixtureHome(home)
    const { manager } = makeManager({ root, home })

    const scan = await manager.scan()
    const serialized = JSON.stringify(scan)
    expect(serialized).not.toContain('SENTINEL-CLAUDE-TOKEN')
    expect(serialized).not.toContain('SENTINEL-MCP-TOKEN')
    expect(serialized).not.toContain('SENTINEL-HEADER')
    expect(utf8ByteLength(JSON.stringify({ t: 'res', id: 0, ok: true, body: scan }))).toBeLessThan(
      MAX_TEXT_FRAME_BYTES,
    )

    expect(scan.model).toMatchObject({
      baseUrl: 'https://magpie.example',
      needsSecret: true,
    })
    expect(scan.plugins.map(item => item.name).sort()).toEqual([
      'bar',
      'plugin-market@foo',
      'some-plugin',
    ])
    expect(scan.hooks.map(item => item.name)).toContain('Stop')
    expect(scan.agents.map(item => item.name).sort()).toEqual(['oc-agent', 'oracle', 'reviewer'])

    const claudeSkill = scan.skills.find(skill => skill.name === 'commit-zh')
    expect(claudeSkill).toBeDefined()
    expect(typeof claudeSkill!.body).toBe('object')
    const bodyRef = claudeSkill!.body as { blob: string; size: number }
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

    const file = claudeSkill!.files.find(item => item.path === 'scripts/run.sh')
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
    const wolai = scan.mcp.find(server => server.name === 'wolai')
    expect(wolai?.transport.type).toBe('stdio')
    if (wolai?.transport.type === 'stdio') {
      const token = wolai.transport.env?.find(item => item.key === 'WOLAI_TOKEN')
      const base = wolai.transport.env?.find(item => item.key === 'WOLAI_BASE')
      expect(token?.value).toEqual({ needsSecret: true })
      expect(base?.value).toEqual({ literal: 'https://wolai.example' })
    }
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
    const ocLocal = scan.mcp.find(server => server.name === 'local')
    if (ocLocal?.transport.type === 'stdio') {
      expect(ocLocal.transport.env?.find(item => item.key === 'TOKEN')?.value).toEqual({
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
    const config = makeConfig(1)
    config.model = {
      name: 'magpie',
      baseUrl: base,
      keySecret: { secretId: 'magpie-key' },
      defaultModels: { claude: 'group/main' },
    }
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
    const config = makeConfig(1)
    config.model = {
      name: 'magpie',
      baseUrl: base,
      keySecret: { secretId: 'magpie-key' },
      defaultModels: { claude: 'group/main' },
    }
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
    await mkdir(join(home, '.claude'), { recursive: true })
    await writeFile(join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"ok":true}}')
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
          models: { claude: [{ id: 'alt-sonnet' }] },
        },
      ],
      engineAuth: {
        claude: { mode: 'subscription', defaultModel: 'claude-sonnet-4-6' },
        codex: { mode: 'subscription' },
        opencode: { mode: 'provider', providerId: 'alt', defaultModel: 'alt-sonnet' },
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

    // Claude / Codex 订阅模式：无需 provider 密钥也可 resolve，并软链本机凭据
    const claudeRuntime = await manager.resolve('claude')
    expect('unavailable' in claudeRuntime).toBe(false)
    if (!('unavailable' in claudeRuntime)) {
      expect(claudeRuntime.authMode).toBe('subscription')
      const credsContent = await readFile(join(claudeRuntime.configDir, '.credentials.json'), 'utf8')
      expect(credsContent).toContain('claudeAiOauth')
    }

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
      model: {
        name: 'magpie',
        baseUrl: 'https://magpie.example',
        keySecret: { secretId: 'magpie-key' },
        defaultModels: { opencode: 'group/rev1' },
      },
    })
    const rev2 = makeConfig(2, {
      model: {
        name: 'magpie',
        baseUrl: 'https://magpie.example',
        keySecret: { secretId: 'magpie-key' },
        defaultModels: { opencode: 'group/rev2' },
      },
    })
    await manager.apply({ deliveryId: 'd1', config: rev1, secrets: { 'magpie-key': 'KEY' } })
    manager.retainRev(1)
    await manager.apply({ deliveryId: 'd2', config: rev2, secrets: { 'magpie-key': 'KEY' } })

    const pinned = await manager.resolve('opencode', { configRev: 1 })
    expect('unavailable' in pinned).toBe(false)
    if (!('unavailable' in pinned)) {
      expect(pinned.configRev).toBe(1)
      expect(pinned.model).toBe('group/rev1')
      expect(pinned.configDir).toBe(manager.configDirFor(1, 'opencode'))
    }

    const fallback = await manager.resolve('opencode', { configRev: 999 })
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
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
        dsh: { enabled: true },
      },
      engineAuth: {
        dsh: { mode: 'provider', defaultModel: 'deepseek-chat' },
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
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
        dsh: { enabled: true },
      },
      engineAuth: {
        dsh: { mode: 'provider', defaultModel: 'deepseek-chat' },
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
