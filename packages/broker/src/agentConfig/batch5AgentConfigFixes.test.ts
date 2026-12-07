import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  hostAgentListResponseSchema,
  isAllowedSkillRepoUrl,
  MAX_HOST_AGENT_MODELS,
  type AgentConfig,
  type EffectiveAgentConfig,
  type SkillRepoSource,
} from '@starhive/protocol'

import { ProposalStore } from '../hostAgent/proposalStore.js'
import { HostRemoteCluster } from '../hostAgent/remoteCluster.js'
import { DEVICE_HOST_ID } from '../hostAgent/storeHelpers.js'
import { replaceDirectorySafely } from '../shared/atomicFs.js'
import { redactUrlCredentials } from '../shared/redact.js'
import { listHostLlmModels, resolveHostLlmRoute } from './hostLlmRoute.js'
import { runModelConnectivityTest } from './modelTest.js'
import { renderEngine, safeSegmentPath } from './render.js'
import { WorkspaceAgentConfigService } from './workspaceSync.js'

const tempDirs: string[] = []
const servers: Array<http.Server | net.Server> = []

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Batch 5 Broker 修复回归测试（P1-8/13/14/15, P2-5/6/7/8/9）', () => {
  it('P1-8: isAllowedSkillRepoUrl 拒绝 URL 内嵌明文凭据并保留 ssh://git@host', () => {
    expect(isAllowedSkillRepoUrl('https://github.com/org/skills.git')).toBe(true)
    expect(isAllowedSkillRepoUrl('ssh://git@github.com/org/skills.git')).toBe(true)
    expect(isAllowedSkillRepoUrl('https://user:token@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('https://ghp_secret@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('https://:@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('ssh://git:secret@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('ssh://git:@github.com/org/skills.git')).toBe(false)
    expect(
      redactUrlCredentials('fatal: unable to access https://alice:ghp_12345@github.com/org/repo.git'),
    ).toBe('fatal: unable to access https://***@github.com/org/repo.git')
  })

  it('P1-14: safeSegmentPath 在 Windows path.win32 下正常工作并阻止盘符与路径穿越', () => {
    const winRoot = 'C:\\Users\\dev\\.starhive\\config\\1\\claude'
    expect(safeSegmentPath(winRoot, 'settings.json', path.win32)).toBe(
      'C:\\Users\\dev\\.starhive\\config\\1\\claude\\settings.json',
    )
    expect(safeSegmentPath(winRoot, 'skills/demo/SKILL.md', path.win32)).toBe(
      'C:\\Users\\dev\\.starhive\\config\\1\\claude\\skills\\demo\\SKILL.md',
    )
    expect(() => safeSegmentPath(winRoot, '../escape.txt', path.win32)).toThrow(/unsafe rendered path/)
    expect(() => safeSegmentPath(winRoot, 'D:evil.txt', path.win32)).toThrow(/unsafe rendered path/)
    expect(() => safeSegmentPath('/srv/config', '/etc/passwd', path.posix)).toThrow(/unsafe rendered path/)
  })

  it('P2-6: claude/codex/opencode 优先使用引擎专属入口且 codex 不拼接 /v1/v1', () => {
    const config: EffectiveAgentConfig = {
      deviceId: 'dev-1',
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: {
        name: 'Default',
        baseUrl: 'https://generic.example.com/v1',
        keySecret: { secretId: 'p1-key' },
        defaultModels: { claude: 'claude-sonnet', codex: 'gpt-5', opencode: 'claude-sonnet' },
      },
      providers: [
        {
          id: 'p1',
          name: 'P1',
          baseUrl: 'https://generic.example.com/v1',
          anthropicBaseUrl: 'https://anthropic.example.com',
          openaiBaseUrl: 'https://openai.example.com/v1/',
          keySecret: { secretId: 'p1-key' },
        },
      ],
      engineAuth: {
        claude: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-sonnet' },
        codex: { mode: 'provider', providerId: 'p1', defaultModel: 'gpt-5' },
        opencode: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-sonnet' },
      },
      instructions: { text: '' },
      skills: [],
      mcp: [],
      agents: [],
      engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
    }
    const ctx = {
      config,
      blobs: new Map<string, Buffer>(),
      secrets: () => 'sk-test',
      configDir: '/tmp/cfg',
    }
    const claudeOut = renderEngine(ctx, 'claude')
    expect(claudeOut.env.ANTHROPIC_BASE_URL).toBe('https://anthropic.example.com')

    const codexOut = renderEngine(ctx, 'codex')
    const codexToml = codexOut.files.find(f => f.path === 'config.toml')?.data.toString('utf8') ?? ''
    expect(codexToml).toContain('base_url = "https://openai.example.com/v1"')
    expect(codexToml).not.toContain('/v1/v1')

    const opencodeOut = renderEngine(ctx, 'opencode')
    const opencodeJson = JSON.parse(
      opencodeOut.files.find(f => f.path === 'opencode.json')?.data.toString('utf8') ?? '{}',
    ) as { providers?: { p1?: { settings?: { baseURL?: string } } } }
    expect(opencodeJson.providers?.p1?.settings?.baseURL).toBe('https://anthropic.example.com')
  })

  it('P2-5: modelTest 支持带查询串 URL、防大响应 OOM、脱敏环境变量代理密码且识别非法代理协议', async () => {
    let seenUrl = ''
    const srv = http.createServer((req, res) => {
      seenUrl = req.url ?? ''
      res.writeHead(500, { 'content-type': 'text/plain' })
      // 返回 512 KiB 响应，校验有界读取不 OOM 且快速截断
      res.end('X'.repeat(512 * 1024))
    })
    servers.push(srv)
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as net.AddressInfo).port

    const cfg: EffectiveAgentConfig = {
      deviceId: 'dev-1',
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: {
        name: 'Local',
        baseUrl: `http://127.0.0.1:${port}/v1/messages?api-version=2025`,
        keySecret: { secretId: 'k1' },
        defaultModels: { claude: 'claude-sonnet' },
      },
      providers: [
        {
          id: 'p1',
          name: 'Local',
          baseUrl: `http://127.0.0.1:${port}/v1/messages?api-version=2025`,
          protocols: ['anthropic-messages'],
          keySecret: { secretId: 'k1' },
        },
      ],
      engineAuth: {
        claude: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-sonnet' },
        codex: { mode: 'subscription' },
        opencode: { mode: 'subscription' },
      },
      instructions: { text: '' },
      skills: [],
      mcp: [],
      agents: [],
      engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
    }

    const res = await runModelConnectivityTest({
      config: cfg,
      secrets: new Map([['k1', 'sk-test']]),
      now: () => Date.now(),
      timeoutMs: 5000,
    })
    expect(res.ok).toBe(false)
    expect(seenUrl).toBe('/v1/messages?api-version=2025')
    expect((res.message ?? '').length).toBeLessThan(1000)

    // 环境变量代理带密码但目标不可达/协议非法时，错误信息绝不泄漏代理密码
    const envLeakRes = await runModelConnectivityTest({
      config: {
        ...cfg,
        providers: [
          {
            id: 'p1',
            name: 'Public',
            baseUrl: 'https://api.example.com',
            protocols: ['anthropic-messages'],
            proxyMode: 'proxy',
            keySecret: { secretId: 'k1' },
          },
        ],
      },
      secrets: new Map([['k1', 'sk-test']]),
      env: { HTTPS_PROXY: 'ftp://proxyUser:EnvSecret999@proxy.invalid:21' },
      now: () => Date.now(),
      timeoutMs: 2000,
    })
    expect(envLeakRes.ok).toBe(false)
    expect(envLeakRes.message).not.toContain('EnvSecret999')
    expect(envLeakRes.message).not.toContain('proxyUser')
  })

  it('P2-7: listHostLlmModels 截断至 512 以通过协议校验，默认路由自动跳过仅支持 openai-responses 的 Provider', () => {
    const manyModels = Array.from({ length: 600 }, (_, i) => ({
      id: `model-${i}`,
      protocols: ['openai-chat' as const],
    }))
    const cfg: EffectiveAgentConfig = {
      deviceId: 'dev-1',
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: {
        name: 'CodexOnly',
        baseUrl: 'https://codex-only.example.com',
        keySecret: { secretId: 'k-codex' },
        defaultModels: { codex: 'gpt-5-codex' },
      },
      providers: [
        {
          id: 'codex-only',
          name: 'CodexOnly',
          baseUrl: 'https://codex-only.example.com',
          protocols: ['openai-responses'],
          models: { codex: [{ id: 'gpt-5-codex', protocols: ['openai-responses'] }] },
          keySecret: { secretId: 'k-codex' },
        },
        {
          id: 'fallback-chat',
          name: 'FallbackChat',
          baseUrl: 'https://chat.example.com',
          protocols: ['openai-chat'],
          models: { opencode: manyModels },
          keySecret: { secretId: 'k-chat' },
        },
      ],
      engineAuth: {
        claude: { mode: 'subscription' },
        codex: { mode: 'provider', providerId: 'codex-only', defaultModel: 'gpt-5-codex' },
        opencode: { mode: 'provider', providerId: 'fallback-chat', defaultModel: 'model-0' },
      },
      instructions: { text: '' },
      skills: [],
      mcp: [],
      agents: [],
      engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
    }
    const secrets = new Map([
      ['k-codex', 'sk-codex'],
      ['k-chat', 'sk-chat'],
    ])
    const listed = listHostLlmModels(cfg, secrets)
    expect(listed.length).toBe(MAX_HOST_AGENT_MODELS)
    expect(hostAgentListResponseSchema.safeParse({ agents: [], models: listed }).success).toBe(true)

    const resolved = resolveHostLlmRoute(cfg, secrets)
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.route.providerId).toBe('fallback-chat')
      expect(resolved.route.model).toBe('model-0')
    }
  })

  it('P2-8: ProposalStore 阻止已进入 approved/dispatched 态的提案被驳回并污染 dismissed，阻止非 approved 态 markDispatched', async () => {
    const root = await makeTempDir('starhive-prop-race-')
    const store = new ProposalStore(root)
    const created = store.create(
      {
        scope: { kind: 'device' },
        title: '清理死代码',
        summary: '摘要',
        context: '上下文',
        proposedPlan: '计划',
        affectedFiles: [],
        severity: 'medium',
        category: 'refactor',
        fingerprint: 'fp-race-1',
      },
      '2026-01-01T00:00:00.000Z',
    )
    expect(created).not.toBeNull()
    const propId = created!.id

    // 预留审批进入 approved 态后，并发驳回必须抛错且不写入 dismissed
    store.reserveForDispatch(DEVICE_HOST_ID, propId, '2026-01-01T00:00:01.000Z')
    expect(() =>
      store.markRejected(DEVICE_HOST_ID, propId, '2026-01-01T00:00:02.000Z', {
        reason: '并发驳回',
        dismissPermanently: true,
      }),
    ).toThrow(/无法驳回/)
    expect(store.isDismissed(DEVICE_HOST_ID, 'fp-race-1')).toBe(false)

    // 正常完成派发后，重复 markDispatched 或 markRejected 均受状态机保护
    const dispatched = store.markDispatched(DEVICE_HOST_ID, propId, 'chat-100', '2026-01-01T00:00:03.000Z')
    expect(dispatched?.status).toBe('dispatched')
    expect(store.markDispatched(DEVICE_HOST_ID, propId, 'chat-200', '2026-01-01T00:00:04.000Z')).toBeNull()
    expect(() => store.markRejected(DEVICE_HOST_ID, propId, '2026-01-01T00:00:05.000Z')).toThrow(/无法驳回/)
  })

  it('P2-9: replaceDirectorySafely 在指针发布回调抛错时自动回滚恢复旧目录', async () => {
    const root = await makeTempDir('starhive-swap-')
    const finalDir = path.join(root, '1')
    const tmpDir = path.join(root, '1.tmp-1')
    const bakDir = path.join(root, '1.bak-1')
    await mkdir(finalDir, { recursive: true })
    await writeFile(path.join(finalDir, 'marker.txt'), 'old-good', 'utf8')
    await mkdir(tmpDir, { recursive: true })
    await writeFile(path.join(tmpDir, 'marker.txt'), 'new-candidate', 'utf8')

    await expect(
      replaceDirectorySafely(tmpDir, finalDir, bakDir, async () => {
        throw new Error('pointer write failed')
      }),
    ).rejects.toThrow('pointer write failed')

    expect(await readFile(path.join(finalDir, 'marker.txt'), 'utf8')).toBe('old-good')
  })

  it('P1-13 & P2-9: applyLocal 失败不污染 lastAppliedHash 且串行化；删除同步中的 Skill 源丢弃过期结果', async () => {
    const cacheRoot = await makeTempDir('starhive-skill-race-')
    const source: SkillRepoSource = {
      id: 'src-1',
      name: 'Demo',
      url: 'https://github.com/org/skills.git',
      defaultEngines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
    }
    let storedConfig: AgentConfig = {
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: {
        name: 'Default',
        baseUrl: 'https://api.anthropic.com',
        keySecret: { secretId: 'model' },
        defaultModels: {},
      },
      instructions: { text: '' },
      skills: [],
      skillSources: [source],
      mcp: [],
      agents: [],
      engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
      deviceOverrides: {},
    }
    const workspace = {
      deviceId: 'dev-root',
      isTrusted: true,
      getRoleOf: () => 'root' as const,
      isRevoked: () => false,
      getConfig: () => storedConfig,
      store: {
        readConfig: () => storedConfig,
        putConfig: (_k: string, val: AgentConfig) => {
          storedConfig = val
          return { delta: {} }
        },
        readSecret: () => undefined,
        getNs2BucketDigests: () => ({ secret: 's0' }),
        blobs: {
          get: () => undefined,
          has: () => false,
          putVerified: () => undefined,
        },
      },
      syncEngine: { broadcastLocalDelta: vi.fn(async () => undefined) },
    }

    let applyAttempt = 0
    let activeApplies = 0
    let maxConcurrentApplies = 0
    const onApplied = vi.fn()
    const manager = {
      apply: vi.fn(async () => {
        applyAttempt += 1
        activeApplies += 1
        maxConcurrentApplies = Math.max(maxConcurrentApplies, activeApplies)
        await new Promise(resolve => setTimeout(resolve, 15))
        activeApplies -= 1
        if (applyAttempt === 1) {
          return { deliveryId: 'd1', rev: 1, ok: false as const, error: { kind: 'network' as const, message: 'blob pending' } }
        }
        return { deliveryId: 'd2', rev: 1, ok: true as const }
      }),
    }

    let releaseSync!: () => void
    const syncGate = new Promise<void>(resolve => {
      releaseSync = resolve
    })
    const service = new WorkspaceAgentConfigService({
      workspace: workspace as never,
      agentConfigManager: manager as never,
      skillRepoCacheRoot: cacheRoot,
      onApplied,
      syncSkillRepo: async () => {
        await syncGate
        throw new Error('git failed: https://u:leakToken@github.com/org/skills.git')
      },
    })

    // 并发触发两次 applyLocal：第一次失败后绝不写入 lastAppliedHash，第二次串行重试成功
    await Promise.all([service.applyLocal(), service.applyLocal()])
    expect(maxConcurrentApplies).toBe(1)
    expect(manager.apply).toHaveBeenCalledTimes(2)
    expect(onApplied).toHaveBeenCalledTimes(1)

    // 启动同步后在途删除该源，随后同步失败：应丢弃过期结果，不回写已删除源的错误
    const syncPromise = service.syncSkillSource('src-1')
    await service.put({
      rev: storedConfig.rev,
      config: {
        ...storedConfig,
        skillSources: [],
      },
    })
    releaseSync()
    const syncRes = await syncPromise
    expect(syncRes.ok).toBe(false)
    expect(syncRes.error).toContain('已变更或已删除')
    expect(storedConfig.skillSources).toEqual([])
  })

  it('P1-15: HostRemoteCluster.delegateToRemoteHost 在 pool.request 挂起时响应 AbortSignal 立即中止', async () => {
    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-a',
      getSelfHostname: () => 'box-a',
      getSelfRole: () => 'trusted',
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => ({
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        generatedAt: '2026-01-01T00:00:00.000Z',
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      }),
      getPeerPool: () =>
        ({
          isOnline: () => true,
          hasFeature: () => true,
          getSummary: () => ({
            deviceId: 'dev-b',
            hostname: 'box-b',
            status: 'online',
            os: 'linux',
            arch: 'x64',
            version: '0.45.0',
            features: ['hostAgent.remote.v1'],
            capabilities: { chat: true, fs: true, git: true, term: true },
          }),
          request: () => new Promise(() => undefined),
        }) as never,
    })

    const ctrl = new AbortController()
    const p = cluster.delegateToRemoteHost('dev-b', { instruction: 'do work' }, ctrl.signal)
    ctrl.abort()
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
  })
})
