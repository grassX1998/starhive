import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { FlowTrustTier } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { appendChatEvent, readChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { materializeFindingToPlanTask } from '../flow/findingDispatch.js'
import type { ParsedScoutFinding } from '../flow/findingProtocol.js'
import { TaskConfirmationStore } from '../hostAgent/confirmationStore.js'
import { forwardChatEventToDeviceHost } from '../hostAgent/managerHelpers.js'
import type { HostAgentStore } from '../hostAgent/store.js'
import type { HostTaskBridge } from '../hostAgent/taskBridge.js'
import type { HostCreateTaskInput } from '../hostAgent/taskBridgeHelpers.js'
import { FindingDedupeStore, scopeKeyForProjectPath } from './findingDedupeStore.js'
import {
  extractTelemetryTriageVerdict,
  reconcileTelemetryTriageOnTaskCompleted,
  type TriageArchiveTaskBridge,
} from './triageVerdict.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-triage-verdict-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const BASE_NOW = '2026-12-17T10:00:00.000Z'
const PROJECT_PATH = '/srv/starhive'

async function seedTriagingPlanTask(
  root: string,
  overrides: {
    chatId?: string
    readonly?: boolean
    trustTier?: FlowTrustTier
    taintSources?: string[]
    triageStage?: 'triaging' | 'escalated' | 'auto_dismissed'
    archived?: boolean
    assistantText?: string
  } = {},
): Promise<string> {
  const chatId = overrides.chatId ?? 'triage-plan-1'
  const meta: ChatMeta = {
    chatId,
    kind: 'task',
    engine: 'claude',
    cwd: PROJECT_PATH,
    projectPath: PROJECT_PATH,
    mode: 'bypassPermissions',
    title: '[遥测聚类] engine_adapter/error_or_crash (agy)',
    taskIntent: 'plan',
    recyclePolicy: 'manual',
    workspace: {
      mode: 'inplace',
      rootPath: PROJECT_PATH,
      vcsKind: 'git-remote',
      readonly: overrides.readonly ?? true,
    },
    ...(overrides.trustTier !== undefined ? { trustTier: overrides.trustTier } : {}),
    ...(overrides.taintSources !== undefined ? { taintSources: overrides.taintSources } : {}),
    ...(overrides.archived !== undefined ? { archived: overrides.archived } : {}),
    findingMeta: {
      fingerprint: 'engine_adapter:error_or_crash:agy',
      category: 'engine_adapter',
      severity: 'high',
      occurrenceCount: 3,
      ...(overrides.triageStage !== undefined ? { triageStage: overrides.triageStage } : { triageStage: 'triaging' }),
    },
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  await writeChatMeta(root, meta)
  if (overrides.assistantText !== undefined) {
    await appendChatEvent(root, chatId, 1, {
      type: 'message',
      message: {
        id: 'm1',
        role: 'assistant',
        text: overrides.assistantText,
        at: BASE_NOW,
      },
    })
  }
  return chatId
}

function makeFinding(overrides: Partial<ParsedScoutFinding> = {}): ParsedScoutFinding {
  return {
    title: '[遥测聚类] engine_adapter/error_or_crash (agy)',
    category: 'engine_adapter',
    severity: 'high',
    fingerprint: 'engine_adapter:error_or_crash:agy',
    summary: '适配器高频异常',
    context: '累计命中 3 次',
    proposedPlan: '请排查根因',
    affectedFiles: [],
    occurrenceCount: 3,
    evidenceRefs: ['chat:c1', 'chat:c2', 'chat:c3'],
    ...overrides,
  }
}

describe('extractTelemetryTriageVerdict', () => {
  it.each([
    [
      '默认 cooldownDays=7',
      '排查完成。\n```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"单测预期错误日志"}\n```',
      { verdict: 'false_positive', confidence: 'high', reason: '单测预期错误日志', cooldownDays: 7 },
    ],
    [
      '自定义天数下限钳位 0 -> 1',
      '```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"偶发网络抖动","cooldownDays":0}\n```',
      { verdict: 'false_positive', confidence: 'high', reason: '偶发网络抖动', cooldownDays: 1 },
    ],
    [
      '自定义天数上限钳位 90 -> 30',
      '```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"长期已知噪声","cooldownDays":90}\n```',
      { verdict: 'false_positive', confidence: 'high', reason: '长期已知噪声', cooldownDays: 30 },
    ],
    [
      '多块取最后一个合法块',
      [
        '初判：\n```json-triage\n{"verdict":"needs_human","confidence":"medium","reason":"初判"}\n```',
        '复核：\n```json-triage\n{"verdict":"real_defect","confidence":"high","reason":"确认为真实空指针","cooldownDays":14}\n```',
        '非法尾部：\n```json-triage\n{not json}\n```',
      ].join('\n'),
      { verdict: 'real_defect', confidence: 'high', reason: '确认为真实空指针', cooldownDays: 14 },
    ],
  ])('解析合法块：%s', (_label, text, expected) => {
    expect(extractTelemetryTriageVerdict(text)).toEqual(expected)
  })

  it.each([
    ['空文本', ''],
    ['无代码块', '这是一段普通诊断文本，没有输出裁决块。'],
    ['非法 JSON', '```json-triage\n{bad json\n```'],
    ['缺少必填字段 reason', '```json-triage\n{"verdict":"false_positive","confidence":"high"}\n```'],
    ['非法 verdict 枚举', '```json-triage\n{"verdict":"ignore","confidence":"high","reason":"x"}\n```'],
    ['cooldownDays 非整数', '```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"x","cooldownDays":3.5}\n```'],
    ['含未知多余字段', '```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"x","extra":true}\n```'],
  ])('非法或缺失输入安全返回 null：%s', (_label, text) => {
    expect(extractTelemetryTriageVerdict(text)).toBeNull()
  })
})

describe('reconcileTelemetryTriageOnTaskCompleted', () => {
  it.each([
    ['默认 7 天冷却', undefined, 7],
    ['自定义 14 天冷却', 14, 14],
    ['超出上限钳位 30 天', 60, 30],
    ['低于下限钳位 1 天', -3, 1],
  ])(
    'T0 只读遥测 Plan Task 输出 false_positive + high → 0-Token 自动归档 + 写入 TTL 冷却（%s）',
    async (_label, rawDays, expectedDays) => {
      const root = makeRoot()
      const confirmations = new TaskConfirmationStore(root)
      const dedupeStore = new FindingDedupeStore(root)
      const payload = {
        verdict: 'false_positive',
        confidence: 'high',
        reason: '确认为预期内的测试错误日志',
        ...(rawDays !== undefined ? { cooldownDays: rawDays } : {}),
      }
      const chatId = await seedTriagingPlanTask(root, {
        assistantText: `已完成只读核查。\n\`\`\`json-triage\n${JSON.stringify(payload)}\n\`\`\``,
      })
      const archiveTask = vi.fn(async () => ({ ok: true, projectPath: PROJECT_PATH }))
      const taskBridge: TriageArchiveTaskBridge = { archiveTask }

      const res = await reconcileTelemetryTriageOnTaskCompleted({
        brokerRoot: root,
        chatId,
        taskBridge,
        confirmations,
        dedupeStore,
        nowIso: BASE_NOW,
      })

      expect(res).toEqual({
        handled: true,
        outcome: 'auto_dismissed',
        suppressControlEvent: true,
        reason: '确认为预期内的测试错误日志',
        cooldownDays: expectedDays,
      })
      expect(archiveTask).toHaveBeenCalledTimes(1)
      expect(confirmations.list()).toEqual([])

      const updatedMeta = await readChatMeta(root, chatId)
      expect(updatedMeta?.findingMeta?.triageStage).toBe('auto_dismissed')
      expect(updatedMeta?.findingMeta?.triageReason).toBe('确认为预期内的测试错误日志')

      const scopeKey = scopeKeyForProjectPath(PROJECT_PATH)
      const cooldowns = dedupeStore.listCooldowns(scopeKey, Date.parse(BASE_NOW))
      expect(cooldowns).toHaveLength(1)
      expect(cooldowns[0]?.fingerprint).toBe('engine_adapter:error_or_crash:agy')
      const expectedUntil = Date.parse(BASE_NOW) + expectedDays * 24 * 60 * 60 * 1000
      expect(Date.parse(cooldowns[0]!.cooldownUntil)).toBe(expectedUntil)
    },
  )

  it.each([
    ['trustTier=T1', { trustTier: 'T1' as const }],
    ['trustTier=T2', { trustTier: 'T2' as const }],
    ['含 taintSources', { taintSources: ['telemetry:untrusted_peer:dev-u'] }],
    ['非 readonly 任务', { readonly: false }],
  ])(
    '安全门禁拦截（%s）：即使输出 false_positive + high 也严禁自动归档，走 Fail-Closed 补挂 plan_approval',
    async (_label, metaOverrides) => {
      const root = makeRoot()
      const confirmations = new TaskConfirmationStore(root)
      const dedupeStore = new FindingDedupeStore(root)
      const chatId = await seedTriagingPlanTask(root, {
        ...metaOverrides,
        assistantText:
          '```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"声称误报"}\n```',
      })
      const archiveTask = vi.fn(async () => ({ ok: true, projectPath: PROJECT_PATH }))

      const res = await reconcileTelemetryTriageOnTaskCompleted({
        brokerRoot: root,
        chatId,
        taskBridge: { archiveTask },
        confirmations,
        dedupeStore,
        nowIso: BASE_NOW,
      })

      expect(res).toMatchObject({
        handled: true,
        outcome: 'escalated',
        suppressControlEvent: false,
      })
      expect(archiveTask).not.toHaveBeenCalled()
      expect(dedupeStore.listCooldowns(undefined, Date.parse(BASE_NOW))).toEqual([])
      expect(confirmations.getByChatId(chatId)).toMatchObject({
        category: 'plan_approval',
        severity: 'high',
        state: 'pending',
      })
      const updatedMeta = await readChatMeta(root, chatId)
      expect(updatedMeta?.findingMeta?.triageStage).toBe('escalated')
    },
  )

  it.each([
    [
      'real_defect + high',
      '```json-triage\n{"verdict":"real_defect","confidence":"high","reason":"确认是真实内存泄漏"}\n```',
    ],
    [
      'needs_human + high',
      '```json-triage\n{"verdict":"needs_human","confidence":"high","reason":"需人工确认业务边界"}\n```',
    ],
    [
      'false_positive + medium',
      '```json-triage\n{"verdict":"false_positive","confidence":"medium","reason":"大概率误报但不够确定"}\n```',
    ],
    ['未输出 json-triage 块', '已阅读代码，但忘记输出结构化块。'],
  ])('Fail-Closed 补挂卡升级分支：%s', async (_label, assistantText) => {
    const root = makeRoot()
    const confirmations = new TaskConfirmationStore(root)
    const dedupeStore = new FindingDedupeStore(root)
    const chatId = await seedTriagingPlanTask(root, { assistantText })
    const archiveTask = vi.fn(async () => ({ ok: true, projectPath: PROJECT_PATH }))

    const res = await reconcileTelemetryTriageOnTaskCompleted({
      brokerRoot: root,
      chatId,
      taskBridge: { archiveTask },
      confirmations,
      dedupeStore,
      nowIso: BASE_NOW,
    })

    expect(res).toMatchObject({
      handled: true,
      outcome: 'escalated',
      suppressControlEvent: false,
    })
    expect(archiveTask).not.toHaveBeenCalled()
    expect(confirmations.getByChatId(chatId)).toMatchObject({
      category: 'plan_approval',
      severity: 'high',
      state: 'pending',
    })
    const updatedMeta = await readChatMeta(root, chatId)
    expect(updatedMeta?.findingMeta?.triageStage).toBe('escalated')
  })

  it('自动归档失败时回退 Fail-Closed 补挂 plan_approval，绝不静默丢单', async () => {
    const root = makeRoot()
    const confirmations = new TaskConfirmationStore(root)
    const dedupeStore = new FindingDedupeStore(root)
    const chatId = await seedTriagingPlanTask(root, {
      assistantText:
        '```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"误报"}\n```',
    })
    const archiveTask = vi.fn(async () => ({ ok: false, reason: 'busy' }))

    const res = await reconcileTelemetryTriageOnTaskCompleted({
      brokerRoot: root,
      chatId,
      taskBridge: { archiveTask },
      confirmations,
      dedupeStore,
      nowIso: BASE_NOW,
    })

    expect(res).toMatchObject({
      handled: true,
      outcome: 'escalated',
      suppressControlEvent: false,
    })
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(dedupeStore.listCooldowns(undefined, Date.parse(BASE_NOW))).toEqual([])
    expect(confirmations.getByChatId(chatId)?.category).toBe('plan_approval')
    expect((await readChatMeta(root, chatId))?.findingMeta?.triageStage).toBe('escalated')
  })

  it('非 triaging 或已归档任务快速返回 { handled: false }', async () => {
    const root = makeRoot()
    const confirmations = new TaskConfirmationStore(root)
    const dedupeStore = new FindingDedupeStore(root)
    const escalatedId = await seedTriagingPlanTask(root, {
      chatId: 'already-escalated',
      triageStage: 'escalated',
    })
    const archivedId = await seedTriagingPlanTask(root, {
      chatId: 'already-archived',
      archived: true,
    })
    const archiveTask = vi.fn(async () => ({ ok: true }))

    for (const id of [escalatedId, archivedId, 'non-existent']) {
      expect(
        await reconcileTelemetryTriageOnTaskCompleted({
          brokerRoot: root,
          chatId: id,
          taskBridge: { archiveTask },
          confirmations,
          dedupeStore,
          nowIso: BASE_NOW,
        }),
      ).toEqual({ handled: false })
    }
    expect(archiveTask).not.toHaveBeenCalled()
  })
})

describe('materializeFindingToPlanTask({ deferConfirmation: true })', () => {
  it('创建与原地复用阶段均不挂 plan_approval，triageStage=triaging 且提示词含 json-triage 协议', async () => {
    const root = makeRoot()
    const confirmations = new TaskConfirmationStore(root)
    const dedupeStore = new FindingDedupeStore(root)
    const createdInputs: HostCreateTaskInput[] = []
    let seq = 0

    const createTask = vi.fn(async (input: HostCreateTaskInput) => {
      createdInputs.push(input)
      const chatId = `deferred-plan-${++seq}`
      await writeChatMeta(root, {
        chatId,
        kind: 'task',
        engine: 'claude',
        cwd: input.projectPath,
        projectPath: input.projectPath,
        mode: 'bypassPermissions',
        title: input.title,
        taskIntent: input.taskIntent ?? 'plan',
        recyclePolicy: input.recyclePolicy ?? 'manual',
        workspace: {
          mode: 'inplace',
          rootPath: input.projectPath,
          vcsKind: 'git-remote',
          readonly: true,
        },
        ...(input.findingMeta !== undefined ? { findingMeta: input.findingMeta } : {}),
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      })
      return { chatId, projectPath: input.projectPath }
    })

    const first = await materializeFindingToPlanTask({
      brokerRoot: root,
      projectPath: PROJECT_PATH,
      finding: makeFinding(),
      dedupeStore,
      createTask,
      confirmations,
      deferConfirmation: true,
      nowIso: BASE_NOW,
    })
    expect(first).toMatchObject({ skipped: false, reused: false, chatId: 'deferred-plan-1' })
    expect(confirmations.list()).toEqual([])
    expect(createdInputs[0]?.findingMeta?.triageStage).toBe('triaging')
    expect(createdInputs[0]?.prompt).toContain('```json-triage')

    // 原地复用仍在 triaging 中的 Plan Task：继续跳过 plan_approval
    const second = await materializeFindingToPlanTask({
      brokerRoot: root,
      projectPath: PROJECT_PATH,
      finding: makeFinding({ evidenceRefs: ['chat:c4'] }),
      dedupeStore,
      createTask,
      confirmations,
      deferConfirmation: true,
      nowIso: BASE_NOW,
    })
    expect(second).toMatchObject({ skipped: false, reused: true, chatId: 'deferred-plan-1' })
    expect(createTask).toHaveBeenCalledTimes(1)
    expect(confirmations.list()).toEqual([])
  })

  it('forwardChatEventToDeviceHost 接入：误报自动归档抑制 task.completed 控制事件，真实缺陷补挂卡并放行事件', async () => {
    const root = makeRoot()
    const confirmations = new TaskConfirmationStore(root)
    const dedupeStore = new FindingDedupeStore(root)
    const fpId = await seedTriagingPlanTask(root, {
      chatId: 'fwd-fp',
      assistantText: '```json-triage\n{"verdict":"false_positive","confidence":"high","reason":"无害误报"}\n```',
    })
    const realId = await seedTriagingPlanTask(root, {
      chatId: 'fwd-real',
      assistantText: '```json-triage\n{"verdict":"real_defect","confidence":"high","reason":"真实缺陷"}\n```',
    })

    const published: string[] = []
    const broadcastDeviceState = vi.fn(async () => undefined)
    const invalidateStateBoardCache = vi.fn()
    const archiveTask = vi.fn(async () => ({ ok: true, projectPath: PROJECT_PATH }))
    const taskBridge = {
      translateChatEvent: vi.fn(async (body: { chatId: string }) => ({
        source: 'task.completed' as const,
        scope: { kind: 'device' as const },
        chatId: body.chatId,
        projectPath: PROJECT_PATH,
        summary: 'done',
      })),
      archiveTask,
      invalidateStateBoardCache,
    } as unknown as HostTaskBridge

    const commonDeps = {
      brokerRoot: root,
      store: {} as HostAgentStore,
      confirmations,
      taskBridge,
      dedupeStore,
      isManagedProject: () => true,
      ensureMeta: () => ({}) as never,
      now: () => new Date(BASE_NOW),
      emit: () => undefined,
      broadcastDeviceState,
      publishControlEvent: (ev: { chatId?: string }) => {
        if (ev.chatId !== undefined) published.push(ev.chatId)
      },
    }

    forwardChatEventToDeviceHost(commonDeps, {
      chatId: fpId,
      seq: 2,
      event: { type: 'turn_state', state: 'idle' },
    })
    forwardChatEventToDeviceHost(commonDeps, {
      chatId: realId,
      seq: 2,
      event: { type: 'turn_state', state: 'idle' },
    })
    await vi.waitFor(
      () => {
        expect(archiveTask).toHaveBeenCalledTimes(1)
        expect(invalidateStateBoardCache).toHaveBeenCalledTimes(2)
        expect(published).toEqual([realId])
        expect(confirmations.getByChatId(realId)?.category).toBe('plan_approval')
      },
      { timeout: 3000, interval: 10 },
    )

    expect(confirmations.getByChatId(fpId)).toBeNull()
    expect(broadcastDeviceState).toHaveBeenCalled()
  })
})
