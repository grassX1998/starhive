import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_AGENT_BLOB_CHUNK_BYTES,
  resolveAgentConfig,
  type AgentConfig,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type EngineUseMap,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildEngineEnv, renderAgy, renderClaude, renderCodex, renderOpencode } from './render.js'
import {
  SkillFetchSessionStore,
  shouldRunScheduledSkillSync,
  type SkillSourcePeerTransport,
} from './skillSyncRemote.js'
import { WorkspaceAgentConfigService, emptyWorkspaceAgentConfig } from './workspaceSync.js'
import { dispatchMeshRequest } from '../rpc/meshHandlers.js'
import { sha256Hex } from '../shared/naming.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'

const ENGINES_ALL: EngineUseMap = {
  claude: { enabled: true },
  codex: { enabled: true },
  opencode: { enabled: true },
  agy: { enabled: true },
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('agentConfig.v6 broker cross-node sync, leader election, secret isolation & 4-engine env', () => {
  it('routes trusted sync via agentConfig.syncSkillSource, untrusted via two-phase fetchSkillSource + chunks, and refuses offline/revoked/legacy targets without local fallback', async () => {
    const rootDir = makeTempDir('starhive-v6-root-')
    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'root-node',
      deviceId: 'dev-root',
      webPassphrase: 'test-passphrase-for-v6',
    })

    const trustedId = generateDeviceIdentity('dev-trusted')
    await rootWs.approveDevice({
      deviceId: trustedId.deviceId,
      signPubKey: trustedId.sign.pubKey,
      boxPubKey: trustedId.box.pubKey,
      role: 'trusted',
      label: 'trusted-node',
    })

    const workerId = generateDeviceIdentity('dev-worker')
    await rootWs.approveDevice({
      deviceId: workerId.deviceId,
      signPubKey: workerId.sign.pubKey,
      boxPubKey: workerId.box.pubKey,
      role: 'untrusted',
      label: 'intranet-worker',
    })

    const legacyId = generateDeviceIdentity('dev-legacy')
    await rootWs.approveDevice({
      deviceId: legacyId.deviceId,
      signPubKey: legacyId.sign.pubKey,
      boxPubKey: legacyId.box.pubKey,
      role: 'untrusted',
      label: 'legacy-node',
    })

    const revokedId = generateDeviceIdentity('dev-revoked')
    await rootWs.approveDevice({
      deviceId: revokedId.deviceId,
      signPubKey: revokedId.sign.pubKey,
      boxPubKey: revokedId.box.pubKey,
      role: 'untrusted',
      label: 'revoked-node',
    })
    await rootWs.revokeDevice('dev-revoked', 'test')

    // untrusted worker 侧实例（用于执行真实两段式只读拉取 + 大 blob 分片）
    const workerDir = makeTempDir('starhive-v6-worker-')
    const workerWs = WorkspaceRuntime.importSnapshot({
      root: workerDir,
      identity: workerId,
      snapshot: rootWs.store.getSnapshot(),
    })
    const largeAttachment = Buffer.alloc(600 * 1024, 0x61) // 600 KiB 触发 fetchSkillBlob 分片
    const largeSha = sha256Hex(largeAttachment)
    const workerSyncImpl = vi.fn().mockResolvedValue({
      commit: 'feedface1234',
      skills: [
        {
          relDir: 'intranet-skill',
          name: 'intranet-skill',
          description: 'fetched via untrusted node',
          body: 'run intranet tool',
          files: [
            {
              path: 'data/large.bin',
              size: largeAttachment.byteLength,
              sha256: largeSha,
              executable: false,
            },
          ],
        },
      ],
      blobs: new Map([[largeSha, largeAttachment]]),
    })
    const workerSvc = new WorkspaceAgentConfigService({
      workspace: workerWs,
      agentConfigManager: null,
      syncSkillRepo: workerSyncImpl,
    })

    const localSyncSpy = vi.fn()
    const onlineSet = new Set<string>(['dev-trusted', 'dev-worker', 'dev-legacy'])
    const v8Set = new Set<string>(['dev-trusted', 'dev-worker'])
    const delegatedSyncSpy = vi.fn().mockResolvedValue({
      sourceId: 'src-trusted',
      ok: true,
      rev: 2,
      updatedAt: '2026-04-01T00:01:00.000Z',
      changed: true,
      commit: '1234abcd',
      syncedByDeviceId: 'dev-trusted',
      added: 1,
      updated: 0,
      removed: 0,
      total: 1,
      skillIds: ['repo-src-trusted-demo'],
    })

    const peerTransport: SkillSourcePeerTransport = {
      isOnline: id => onlineSet.has(id),
      // 模拟 dev-legacy 为 0.36.x（仅含 v6/v7 不含 v8），验证不会被误判为支持 Skill v8
      hasFeature: (id, feature: BrokerFeature) =>
        feature === 'agentConfig.v8'
          ? v8Set.has(id)
          : feature === 'agentConfig.v6' || feature === 'agentConfig.v7',
      listOnlinePeerIds: () => [...onlineSet],
      getHostname: id => id,
      request: async <T extends BrokerReqOp>(
        deviceId: string,
        op: T,
        body: BrokerReqBody<T>,
      ): Promise<BrokerResBody<T>> => {
        if (deviceId === 'dev-trusted' && op === 'agentConfig.syncSkillSource') {
          return (await delegatedSyncSpy(body)) as BrokerResBody<T>
        }
        if (deviceId === 'dev-worker') {
          return (await dispatchMeshRequest(
            { t: 'req', id: 1, op, body } as never,
            {
              negotiated: ['mesh.v1', 'agentConfig.v6', 'agentConfig.v7', 'agentConfig.v8'],
              projects: null,
              localUsage: null,
              peerDeviceId: 'dev-root',
              workspace: workerWs,
              workspaceAgentConfig: workerSvc,
            },
          )) as BrokerResBody<T>
        }
        throw new Error(`unexpected rpc ${deviceId} ${op}`)
      },
    }

    const rootSvc = new WorkspaceAgentConfigService({
      workspace: rootWs,
      agentConfigManager: null,
      syncSkillRepo: localSyncSpy,
      getPeerTransport: () => peerTransport,
    })

    await rootSvc.setSecret('skill-source.src-worker.token', 'TOP-SECRET-PAT')
    const base = emptyWorkspaceAgentConfig()
    const putRes = await rootSvc.put({
      rev: 0,
      config: {
        ...base,
        skillSources: [
          {
            id: 'src-trusted',
            name: 'Trusted Repo',
            url: 'https://git.example.com/team/trusted.git',
            defaultEngines: ENGINES_ALL,
            syncDeviceId: 'dev-trusted',
          },
          {
            id: 'src-worker',
            name: 'Intranet Repo',
            url: 'https://git.example.com/team/intranet.git',
            auth: { type: 'token', secret: { secretId: 'skill-source.src-worker.token' } },
            defaultEngines: ENGINES_ALL,
            syncDeviceId: 'dev-worker',
          },
          {
            id: 'src-legacy',
            name: 'Legacy Target',
            url: 'https://git.example.com/team/legacy.git',
            defaultEngines: ENGINES_ALL,
            syncDeviceId: 'dev-legacy',
          },
          {
            id: 'src-revoked',
            name: 'Revoked Target',
            url: 'https://git.example.com/team/revoked.git',
            defaultEngines: ENGINES_ALL,
            syncDeviceId: 'dev-revoked',
          },
        ],
      },
    })
    expect(putRes.ok).toBe(true)

    // 1. trusted 目标：经 agentConfig.syncSkillSource 转发
    const trustedRes = await rootSvc.syncSkillSource('src-trusted')
    expect(trustedRes.ok).toBe(true)
    expect(trustedRes.syncedByDeviceId).toBe('dev-trusted')
    expect(delegatedSyncSpy).toHaveBeenCalledWith({ sourceId: 'src-trusted' })
    expect(localSyncSpy).not.toHaveBeenCalled()

    // 2. untrusted 目标：两段式只读拉取 + 大附件分块回传 + root 节点写入 BlobStore 并签发配置
    const workerRes = await rootSvc.syncSkillSource('src-worker')
    expect(workerRes.ok).toBe(true)
    expect(workerRes.changed).toBe(true)
    expect(workerRes.syncedByDeviceId).toBe('dev-worker')
    expect(workerSyncImpl).toHaveBeenCalledTimes(1)
    expect(workerSyncImpl.mock.calls[0]?.[0]?.token).toBe('TOP-SECRET-PAT')
    expect(rootWs.store.blobs.get(largeSha)?.equals(largeAttachment)).toBe(true)
    expect(rootSvc.getConfig().skills.some(s => s.name === 'intranet-skill')).toBe(true)
    expect(localSyncSpy).not.toHaveBeenCalled()

    // 3. 目标离线：拒绝同步，严禁回退本地
    onlineSet.delete('dev-worker')
    await expect(rootSvc.syncSkillSource('src-worker')).rejects.toMatchObject({
      code: 'BROKER_DISCONNECTED',
    })
    expect(localSyncSpy).not.toHaveBeenCalled()

    // 4. 目标仅为 0.36.x（有 v6/v7 但未升级 v8）：getDeviceStatuses 标记为 supportsV8=false，且拒绝同步不回退本地
    const statuses = rootSvc.getDeviceStatuses()
    expect(statuses['dev-root']?.supportsV8).toBe(true)
    expect(statuses['dev-trusted']?.supportsV8).toBe(true)
    expect(statuses['dev-legacy']?.supportsV8).toBe(false)
    expect(statuses['dev-legacy']?.supportsV6).toBe(false)
    await expect(rootSvc.syncSkillSource('src-legacy')).rejects.toMatchObject({
      code: 'UNSUPPORTED_BY_DEVICE',
    })
    expect(localSyncSpy).not.toHaveBeenCalled()

    // 5. 目标已吊销：返回 CONFLICT，严禁回退本地
    await expect(rootSvc.syncSkillSource('src-revoked')).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect(localSyncSpy).not.toHaveBeenCalled()

    // 6. 非管理节点调用 meshHandlers 必须被 UNAUTHORIZED 拦截
    await expect(
      dispatchMeshRequest(
        {
          t: 'req',
          id: 2,
          op: 'agentConfig.fetchSkillSource',
          body: {
            sourceId: 'src-worker',
            url: 'https://git.example.com/team/intranet.git',
          },
        },
        {
          negotiated: ['mesh.v1', 'agentConfig.v6'],
          projects: null,
          localUsage: null,
          peerDeviceId: 'dev-worker',
          workspace: workerWs,
          workspaceAgentConfig: workerSvc,
        },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('deduplicates scheduled skill sync via deterministic leader election', () => {
    const roles: Record<string, 'root' | 'trusted' | 'untrusted'> = {
      'dev-root': 'root',
      'dev-t1': 'trusted',
      'dev-t2': 'trusted',
      'dev-u1': 'untrusted',
    }
    const getRoleOf = (id: string) => roles[id] ?? 'unknown'
    const isRevoked = () => false

    // 1. 指定 trusted 目标：仅该目标执行
    expect(
      shouldRunScheduledSkillSync({
        selfDeviceId: 'dev-root',
        getRoleOf,
        isRevoked,
        onlinePeerIds: ['dev-t1', 'dev-t2'],
        syncDeviceId: 'dev-t1',
      }),
    ).toBe(false)
    expect(
      shouldRunScheduledSkillSync({
        selfDeviceId: 'dev-t1',
        getRoleOf,
        isRevoked,
        onlinePeerIds: ['dev-root', 'dev-t2'],
        syncDeviceId: 'dev-t1',
      }),
    ).toBe(true)

    // 2. 未指定目标或目标为在线 untrusted：优先 root，否则按 deviceId 字典序最小
    expect(
      shouldRunScheduledSkillSync({
        selfDeviceId: 'dev-root',
        getRoleOf,
        isRevoked,
        onlinePeerIds: ['dev-t1', 'dev-u1'],
        syncDeviceId: 'dev-u1',
      }),
    ).toBe(true)
    expect(
      shouldRunScheduledSkillSync({
        selfDeviceId: 'dev-t1',
        getRoleOf,
        isRevoked,
        onlinePeerIds: ['dev-root', 'dev-u1'],
        syncDeviceId: 'dev-u1',
      }),
    ).toBe(false)

    // root 离线时，dev-t1 与 dev-t2 间字典序最小 dev-t1 当选唯一主节点
    expect(
      shouldRunScheduledSkillSync({
        selfDeviceId: 'dev-t1',
        getRoleOf,
        isRevoked,
        onlinePeerIds: ['dev-t2', 'dev-u1'],
        syncDeviceId: 'dev-u1',
      }),
    ).toBe(true)
    expect(
      shouldRunScheduledSkillSync({
        selfDeviceId: 'dev-t2',
        getRoleOf,
        isRevoked,
        onlinePeerIds: ['dev-t1', 'dev-u1'],
        syncDeviceId: 'dev-u1',
      }),
    ).toBe(false)

    // untrusted 目标离线时不触发
    expect(
      shouldRunScheduledSkillSync({
        selfDeviceId: 'dev-root',
        getRoleOf,
        isRevoked,
        onlinePeerIds: ['dev-t1'],
        syncDeviceId: 'dev-u1',
      }),
    ).toBe(false)
  })

  it('injects skill env into all 4 engines, adds Codex shell_environment_policy include_only, and never writes secret plaintext to rendered files', () => {
    const SECRET_VAL = 'SUPER-SECRET-SKILL-TOKEN-999'
    const cfg: AgentConfig = {
      ...emptyWorkspaceAgentConfig(),
      rev: 3,
      updatedAt: '2026-04-01T00:00:00.000Z',
      skills: [
        {
          id: 'sk-1',
          name: 'sk-1',
          description: 'first',
          body: 'use MY_TOOL_TOKEN',
          files: [],
          engines: ENGINES_ALL,
          env: {
            SHARED_KEY: { literal: 'from-first' },
            MY_TOOL_TOKEN: { secret: { secretId: 'skill.sk-1.token' } },
          },
        },
        {
          id: 'sk-2',
          name: 'sk-2',
          description: 'second overrides shared key for claude/codex only',
          body: 'second body',
          files: [],
          engines: {
            claude: { enabled: true },
            codex: { enabled: true },
            opencode: { enabled: false },
            agy: { enabled: false },
          },
          env: {
            SHARED_KEY: { literal: 'from-second' },
            TOOL_EXTRA_ENDPOINT: { literal: 'https://tool.example.com' },
          },
        },
      ],
    }

    const effective = resolveAgentConfig(cfg, 'dev-a')
    const secretMap: Record<string, string> = {
      model: 'MODEL-SECRET',
      'skill.sk-1.token': SECRET_VAL,
    }
    const secrets = (id: string) => secretMap[id]

    // Claude / Codex 拿到 sk-1 + sk-2（确定性按数组顺序覆盖 SHARED_KEY）
    const claudeEnv = buildEngineEnv(effective, 'claude', secrets).env
    expect(claudeEnv.SHARED_KEY).toBe('from-second')
    expect(claudeEnv.MY_TOOL_TOKEN).toBe(SECRET_VAL)
    expect(claudeEnv.TOOL_EXTRA_ENDPOINT).toBe('https://tool.example.com')

    const codexEnv = buildEngineEnv(effective, 'codex', secrets).env
    expect(codexEnv.SHARED_KEY).toBe('from-second')
    expect(codexEnv.MY_TOOL_TOKEN).toBe(SECRET_VAL)

    // OpenCode / Agy 仅启用了 sk-1，因此 SHARED_KEY 仍为 from-first 且不含 TOOL_EXTRA_ENDPOINT
    const opencodeEnv = buildEngineEnv(effective, 'opencode', secrets).env
    expect(opencodeEnv.SHARED_KEY).toBe('from-first')
    expect(opencodeEnv.MY_TOOL_TOKEN).toBe(SECRET_VAL)
    expect(opencodeEnv.TOOL_EXTRA_ENDPOINT).toBeUndefined()

    const agyEnv = buildEngineEnv(effective, 'agy', secrets).env
    expect(agyEnv.SHARED_KEY).toBe('from-first')
    expect(agyEnv.MY_TOOL_TOKEN).toBe(SECRET_VAL)
    expect(agyEnv.TOOL_EXTRA_ENDPOINT).toBeUndefined()

    // Codex config.toml 自动将声明的 Skill env 变量名加入 shell_environment_policy include_only
    const renderedCodex = renderCodex({
      config: effective,
      blobs: new Map(),
      secrets,
      configDir: '/tmp/codex-cfg',
    })
    const toml =
      renderedCodex.files.find(f => f.path === 'config.toml')?.data.toString('utf8') ?? ''
    expect(toml).toContain('[shell_environment_policy]')
    expect(toml).toContain('include_only = [')
    expect(toml).toContain('"MY_TOOL_TOKEN"')
    expect(toml).toContain('"SHARED_KEY"')
    expect(toml).toContain('"TOOL_EXTRA_ENDPOINT"')

    // 安全红线：四引擎全部渲染文件严禁出现任何密钥明文
    for (const rendered of [
      renderClaude({ config: effective, blobs: new Map(), secrets, configDir: '/tmp/c' }),
      renderedCodex,
      renderOpencode({ config: effective, blobs: new Map(), secrets, configDir: '/tmp/o' }),
      renderAgy({ config: effective, blobs: new Map(), secrets, configDir: '/tmp/a' }),
    ]) {
      for (const file of rendered.files) {
        expect(file.data.toString('utf8')).not.toContain(SECRET_VAL)
      }
    }
  })

  it('packs overflow blobs into chunked fetch sessions when exceeding inline budget', () => {
    const store = new SkillFetchSessionStore()
    const big = Buffer.alloc(MAX_AGENT_BLOB_CHUNK_BYTES + 1024, 0x7a)
    const sha = sha256Hex(big)
    const packed = store.packResponse({
      commit: 'deadbeef',
      skills: [],
      blobs: new Map([[sha, big]]),
    })
    expect(packed.fetchId).toBeDefined()
    expect(packed.missingBlobs).toEqual([sha])

    const c1 = store.readChunk({
      fetchId: packed.fetchId!,
      sha256: sha,
      offset: 0,
      length: MAX_AGENT_BLOB_CHUNK_BYTES,
    })
    expect(c1.eof).toBe(false)
    const c2 = store.readChunk({
      fetchId: packed.fetchId!,
      sha256: sha,
      offset: MAX_AGENT_BLOB_CHUNK_BYTES,
      length: MAX_AGENT_BLOB_CHUNK_BYTES,
    })
    expect(c2.eof).toBe(true)
    const reconstructed = Buffer.concat([
      Buffer.from(c1.data, 'base64'),
      Buffer.from(c2.data, 'base64'),
    ])
    expect(reconstructed.equals(big)).toBe(true)
  })

  it('saves 4-node cluster skills-repo targeting 1 untrusted member with auto syncDeviceId on both root and trusted nodes', async () => {
    const rootDir = makeTempDir('starhive-4node-root-')
    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'node-root',
      deviceId: 'dev-root',
      webPassphrase: 'test-passphrase-4node',
    })
    const trustedId = generateDeviceIdentity('dev-trusted')
    const member1Id = generateDeviceIdentity('dev-member-1')
    const member2Id = generateDeviceIdentity('dev-member-2')
    await rootWs.approveDevice({
      deviceId: trustedId.deviceId,
      signPubKey: trustedId.sign.pubKey,
      boxPubKey: trustedId.box.pubKey,
      role: 'trusted',
      label: 'node-trusted',
    })
    await rootWs.approveDevice({
      deviceId: member1Id.deviceId,
      signPubKey: member1Id.sign.pubKey,
      boxPubKey: member1Id.box.pubKey,
      role: 'untrusted',
      label: 'node-member-1',
    })
    await rootWs.approveDevice({
      deviceId: member2Id.deviceId,
      signPubKey: member2Id.sign.pubKey,
      boxPubKey: member2Id.box.pubKey,
      role: 'untrusted',
      label: 'node-member-2',
    })

    const trustedDir = makeTempDir('starhive-4node-trusted-')
    const trustedWs = WorkspaceRuntime.importSnapshot({
      root: trustedDir,
      identity: trustedId,
      snapshot: rootWs.store.getSnapshot(),
    })

    const rootSvc = new WorkspaceAgentConfigService({ workspace: rootWs, agentConfigManager: null })
    const trustedSvc = new WorkspaceAgentConfigService({
      workspace: trustedWs,
      agentConfigManager: null,
    })

    const base = emptyWorkspaceAgentConfig()
    const skillSourcePayload = {
      id: 'skills-repo',
      name: 'skills-repo',
      url: 'git@example.com:team/skills.git',
      subdir: 'skills',
      auth: { type: 'ssh' as const },
      defaultEngines: ENGINES_ALL,
      devices: ['dev-member-1'],
    }
    const rootSave = await rootSvc.put({
      rev: 0,
      config: { ...base, skillSources: [skillSourcePayload] },
    })
    expect(rootSave.ok).toBe(true)
    expect(rootSvc.getConfig().skillSources).toEqual([skillSourcePayload])

    // 同步快照到 trusted 节点后，在 trusted 节点同样可保存单设备专属源
    trustedWs.store.applySnapshotReset(rootWs.store.getSnapshot())
    const exclusivePayload = {
      id: 'skills-repo-2',
      name: 'skills-repo-2',
      url: 'git@example.com:team/device-skills.git',
      subdir: 'skills',
      auth: { type: 'ssh' as const },
      defaultEngines: ENGINES_ALL,
      devices: ['dev-member-1'],
      syncDeviceId: 'dev-member-1',
    }
    const trustedSave = await trustedSvc.put({
      rev: 1,
      config: {
        ...trustedSvc.getConfig(),
        skillSources: [skillSourcePayload, exclusivePayload],
      },
    })
    expect(trustedSave.ok).toBe(true)
    expect(trustedSvc.getConfig().skillSources).toEqual([skillSourcePayload, exclusivePayload])
  })
})
