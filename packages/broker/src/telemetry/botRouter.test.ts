import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  createGenesisStarhiveBot,
  type BotDefinition,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { TaskConfirmationStore } from '../hostAgent/confirmationStore.js'
import { HierarchicalMemoryStore } from '../memory/store.js'
import {
  classifyTelemetryDomain,
  readTelemetryOutbox,
  routeTelemetryCluster,
} from './botRouter.js'
import type { TelemetrySignalCluster } from './clusterGate.js'
import { FindingDedupeStore, scopeKeyForProjectPath } from './findingDedupeStore.js'
import { runTelemetryPhase2Cycle } from './phase2Runner.js'
import { appendSessionDigest, emptyTelemetryMetrics } from './sessionDigest.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-telemetry-router-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeScenarioBot(overrides: Partial<BotDefinition> & { id: string; hostDeviceId: string }): BotDefinition {
  return {
    kind: 'scenario',
    name: overrides.id,
    description: '',
    personaPrompt: '',
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makeCluster(overrides: Partial<TelemetrySignalCluster>): TelemetrySignalCluster {
  return {
    fingerprint: 'engine_adapter:error_or_crash:agy',
    category: 'engine_adapter',
    signalKind: 'error_or_crash',
    targetKey: 'agy',
    severity: 'high',
    score: 60,
    occurrenceCount: 2,
    evidenceRefs: ['chat:c1', 'chat:c2'],
    projectPaths: [],
    ownerBotIds: [],
    deviceIds: ['dev-worker'],
    convergedScope: { kind: 'device' },
    details: ['异常/失败累计 3 次'],
    snippets: ['err:boom'],
    ...overrides,
  }
}

describe('Telemetry 0-Token 三级确定性 Bot 路由器与 Phase 2 归属收口', () => {
  it('classifyTelemetryDomain 精确区分 platform_engine / infra_ops / project_domain', () => {
    expect(classifyTelemetryDomain({ category: 'engine_adapter', signalKind: 'error_or_crash' })).toBe('platform_engine')
    expect(classifyTelemetryDomain({ category: 'dcp_memory', signalKind: 'zero_cache_hit' })).toBe('platform_engine')
    expect(classifyTelemetryDomain({ category: 'engine_adapter', signalKind: 'host_restart' })).toBe('infra_ops')
    expect(classifyTelemetryDomain({ category: 'prompt_skill', signalKind: 'high_correction' })).toBe('project_domain')
    expect(classifyTelemetryDomain({ category: 'ux_attention', signalKind: 'error_or_crash' })).toBe('project_domain')
  })

  it('三级路由：原会话活跃 Bot → 订阅对应 telemetryDomain 的 Scenario Bot → 兜底 bot:starhive', () => {
    const starhiveBot = createGenesisStarhiveBot('dev-root')
    const ownerBot = makeScenarioBot({
      id: 'bot:scn_owner',
      hostDeviceId: 'dev-root',
    })
    const platformSubBot = makeScenarioBot({
      id: 'bot:scn_platform',
      hostDeviceId: 'dev-root',
      telemetrySubscriptions: ['platform_engine'],
    })
    const infraSubBot = makeScenarioBot({
      id: 'bot:scn_infra',
      hostDeviceId: 'dev-root',
      telemetrySubscriptions: ['infra_ops'],
    })
    const projectSubBot = makeScenarioBot({
      id: 'bot:scn_project',
      hostDeviceId: 'dev-root',
      telemetrySubscriptions: ['project_domain'],
    })

    // 1. 原会话活跃 Bot 最高优先（即便存在订阅同域的其他 Bot）
    const projectWithOwner = makeCluster({
      category: 'ux_attention',
      signalKind: 'error_or_crash',
      projectPaths: ['/srv/pay-api'],
      convergedScope: { kind: 'project', projectPath: '/srv/pay-api' },
      deviceIds: ['dev-worker'],
      ownerBotIds: ['bot:scn_owner'],
    })
    expect(
      routeTelemetryCluster(projectWithOwner, {
        selfDeviceId: 'dev-root',
        bots: [starhiveBot, projectSubBot, ownerBot],
      }),
    ).toMatchObject({ targetBotId: 'bot:scn_owner', disposition: 'local_host', reason: 'owner_bot_active' })

    // 2. 原会话 Bot 已归档时，回落至订阅对应 telemetryDomain 的活跃 Scenario Bot
    expect(
      routeTelemetryCluster(projectWithOwner, {
        selfDeviceId: 'dev-root',
        bots: [starhiveBot, projectSubBot, { ...ownerBot, archived: true }],
      }),
    ).toMatchObject({ targetBotId: 'bot:scn_project', disposition: 'local_host', reason: 'domain_subscription' })

    // 3. platform_engine / infra_ops 均按订阅直接命中（不再依赖 BotScope 或 tags）
    expect(
      routeTelemetryCluster(makeCluster({ category: 'dcp_memory', signalKind: 'zero_cache_hit' }), {
        selfDeviceId: 'dev-root',
        bots: [starhiveBot, platformSubBot],
      }),
    ).toMatchObject({ targetBotId: 'bot:scn_platform', disposition: 'local_host', reason: 'domain_subscription' })

    expect(
      routeTelemetryCluster(makeCluster({ category: 'engine_adapter', signalKind: 'host_restart', deviceIds: ['dev-worker'] }), {
        selfDeviceId: 'dev-root',
        bots: [starhiveBot, infraSubBot],
      }),
    ).toMatchObject({ targetBotId: 'bot:scn_infra', disposition: 'local_host', reason: 'domain_subscription' })

    // 4. 无订阅匹配时兜底 bot:starhive
    expect(
      routeTelemetryCluster(makeCluster({ category: 'dcp_memory', signalKind: 'zero_cache_hit' }), {
        selfDeviceId: 'dev-root',
        bots: [starhiveBot, { ...platformSubBot, archived: true }],
      }),
    ).toMatchObject({ targetBotId: STARHIVE_BOT_ID, disposition: 'local_host', reason: 'fallback_starhive' })

    // 5. 非本机托管时返回 deferred_outbox
    expect(
      routeTelemetryCluster(projectWithOwner, {
        selfDeviceId: 'dev-worker',
        bots: [starhiveBot, projectSubBot],
      }),
    ).toMatchObject({ targetBotId: 'bot:scn_project', targetHostDeviceId: 'dev-root', disposition: 'deferred_outbox' })
  })

  it('Phase 2 路由收口：本机归属 Scenario Bot 直建 Plan Task 与 Bot Inbox；单次中危仅观测；远端归属入 Outbox 绝不落 Host Bot', async () => {
    const root = makeTempRoot()
    const memoryStore = new HierarchicalMemoryStore(root)
    const starhiveBot = createGenesisStarhiveBot('dev-root')
    const localPlatformBot = makeScenarioBot({
      id: 'bot:scn_platform',
      hostDeviceId: 'dev-root',
      telemetrySubscriptions: ['platform_engine'],
    })
    const remoteInfraBot = makeScenarioBot({
      id: 'bot:scn_infra_remote',
      hostDeviceId: 'dev-ops',
      telemetrySubscriptions: ['infra_ops'],
    })

    // 1. 跨 3 个独立会话的高危平台缺陷（应直达本机 bot:scn_platform 建 Plan Task）
    for (const [idx, id] of ['p1', 'p2', 'p3'].entries()) {
      appendSessionDigest(root, {
        sourceKind: 'chat',
        refId: id,
        evidenceRef: `chat:${id}`,
        engine: 'agy',
        deviceId: 'dev-root',
        projectPath: '/workspace/biz-app',
        updatedAt: `2026-12-17T01:00:0${idx}.000Z`,
        closed: true,
        metrics: { ...emptyTelemetryMetrics(), errorCount: 3 },
        snippets: ['err:adapter crash'],
      })
    }
    // 2. 单会话高危缺陷（取消单会话 high 直通 Tier 2 特权，应仅保留 Tier 1 观测）
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'm1',
      evidenceRef: 'chat:m1',
      engine: 'codex',
      deviceId: 'dev-root',
      updatedAt: '2026-12-17T01:01:00.000Z',
      closed: true,
      metrics: { ...emptyTelemetryMetrics(), errorCount: 3 },
      snippets: ['err:single session high'],
    })
    // 2b. 处于 TTL 冷却期内的跨 3 会话平台缺陷（应被跳过，不建 Plan Task）
    const dedupeStore = new FindingDedupeStore(root)
    dedupeStore.recordCooldown({
      scopeKey: scopeKeyForProjectPath(undefined),
      fingerprint: 'engine_adapter:error_or_crash:opencode',
      category: 'engine_adapter',
      title: '冷却期跳过验证',
      cooldownDays: 7,
      nowIso: '2026-12-17T00:00:00.000Z',
    })
    for (const [idx, id] of ['cd1', 'cd2', 'cd3'].entries()) {
      appendSessionDigest(root, {
        sourceKind: 'chat',
        refId: id,
        evidenceRef: `chat:${id}`,
        engine: 'opencode',
        deviceId: 'dev-root',
        updatedAt: `2026-12-17T01:01:1${idx}.000Z`,
        closed: true,
        metrics: { ...emptyTelemetryMetrics(), errorCount: 3 },
        snippets: ['err:cooled down'],
      })
    }
    // 3. 远端宿主的 infra_ops（应暂存 outbox.jsonl，不建 Task）
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'i1',
      evidenceRef: 'chat:i1',
      engine: 'agy',
      deviceId: 'dev-root',
      updatedAt: '2026-12-17T01:02:00.000Z',
      closed: true,
      metrics: { ...emptyTelemetryMetrics(), hostRestartCount: 2 },
      snippets: [],
    })
    // 4. 无项目路径的纠偏偏好（应写入归属 Bot Dreaming Memory Inbox）
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'pref1',
      evidenceRef: 'chat:pref1',
      deviceId: 'dev-root',
      ownerBotId: 'bot:scn_platform',
      updatedAt: '2026-12-17T01:03:00.000Z',
      closed: true,
      metrics: { ...emptyTelemetryMetrics(), correctionCount: 3, userTurnCount: 4 },
      snippets: ['corr:别自动改 lockfile'],
    })

    const platformConfirmations = new TaskConfirmationStore(root, join(root, 'state', 'bots', 'scn_platform', 'confirmations'))
    const hostCreateCalls: string[] = []
    const platformCreateCalls: Array<{ title: string; triageStage?: string }> = []

    const res = await runTelemetryPhase2Cycle({
      brokerRoot: root,
      memoryStore,
      now: new Date('2026-12-17T02:00:00.000Z'),
      createTask: async input => {
        hostCreateCalls.push(input.title)
        return { chatId: 'host-should-never-run', projectPath: input.projectPath }
      },
      routing: {
        selfDeviceId: 'dev-root',
        listBots: () => [starhiveBot, localPlatformBot, remoteInfraBot],
        resolveLocalBotTarget: botId =>
          botId === localPlatformBot.id
            ? {
                botId,
                confirmations: platformConfirmations,
                createTask: async input => {
                  platformCreateCalls.push({
                    title: input.title,
                    ...(input.findingMeta?.triageStage !== undefined
                      ? { triageStage: input.findingMeta.triageStage }
                      : {}),
                  })
                  return { chatId: `plan-${platformCreateCalls.length}`, projectPath: input.projectPath }
                },
              }
            : null,
      },
    })

    expect(hostCreateCalls).toEqual([])
    expect(platformCreateCalls).toHaveLength(1)
    expect(platformCreateCalls[0]?.triageStage).toBe('triaging')
    expect(res.createdPlanTaskIds).toEqual(['plan-1'])
    expect(res.observedOnlyCount).toBe(1)
    expect(res.skippedDismissedCount).toBe(1)
    expect(res.deferredOutboxCount).toBe(1)
    expect(platformConfirmations.list()).toEqual([])

    const botInbox = memoryStore.readInboxEntries({ kind: 'bot', botId: 'bot:scn_platform' })
    expect(botInbox).toHaveLength(1)
    expect(botInbox[0]?.content).toContain('prompt_skill:high_correction')

    const outbox = readTelemetryOutbox(root, Date.parse('2026-12-17T02:00:00.000Z'))
    expect(outbox).toHaveLength(1)
    expect(outbox[0]).toMatchObject({
      domain: 'infra_ops',
      targetBotId: 'bot:scn_infra_remote',
      targetHostDeviceId: 'dev-ops',
    })
  })
})
