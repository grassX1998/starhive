import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { MissionLedger } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  chatPaths,
  ensureChatDir,
  readChatMeta,
  writeChatMeta,
  writeMissionLedger,
  type ChatMeta,
} from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import {
  MAX_BLUEPRINT_REF_PROMPT_CHARS,
  buildBlueprintRefPromptBlock,
  parseBlueprintRef,
} from './blueprintRefPrompt.js'
import { HostTaskBridge } from './taskBridge.js'
import { buildScopedControlTools } from './toolsScoped.js'
import type { HostToolsBackend } from './toolsShared.js'

const temps: string[] = []
const NOW_ISO = '2026-12-26T00:00:00.000Z'

afterEach(async () => {
  while (temps.length > 0) {
    await rm(temps.pop()!, { recursive: true, force: true })
  }
})

async function seedPlanTask(args: {
  root: string
  chatId: string
  projectPath: string
  planFiles?: string[]
  writeSharedPlanMd?: boolean
}): Promise<string> {
  await ensureChatDir(args.root, args.chatId)
  const paths = chatPaths(args.root, args.chatId)
  if (args.writeSharedPlanMd === true) {
    await mkdir(paths.planDir, { recursive: true })
    await writeFile(join(paths.planDir, 'plan.md'), '# Plan\n', 'utf8')
  }
  const meta: ChatMeta = {
    chatId: args.chatId,
    engine: 'claude',
    cwd: args.projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    projectPath: args.projectPath,
    taskIntent: 'plan',
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...(args.planFiles !== undefined ? { planFiles: args.planFiles } : {}),
  }
  await writeChatMeta(args.root, meta)
  return join(paths.planDir, 'plan.md')
}

async function seedMission(args: {
  root: string
  chatId: string
  projectPath: string
  ledger: MissionLedger
}): Promise<void> {
  await ensureChatDir(args.root, args.chatId)
  const meta: ChatMeta = {
    chatId: args.chatId,
    engine: 'claude',
    cwd: args.projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    taskKind: 'orchestrator',
    projectPath: args.projectPath,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  await writeChatMeta(args.root, meta)
  await writeMissionLedger(args.root, args.chatId, args.ledger)
}

function makeFailedVerifyLedger(projectPath: string, overrides: Partial<MissionLedger> = {}): MissionLedger {
  return {
    schemaVersion: 1,
    goal: '完成蓝图防忘功能',
    phase: 'paused',
    milestones: [],
    stages: [
      {
        id: '__verify__',
        kind: 'verify',
        title: '终态自动验收',
        prompt: '验证全部 AC',
        projectPath,
        dependsOn: [],
        status: 'failed',
        advanceOn: 'completed',
        failureCount: 1,
        updatedAt: NOW_ISO,
        artifacts: {
          verifyResult: {
            verdict: 'fail',
            tier: 'L2',
            summary: '长度截断边界未通过',
            checks: [
              { name: 'pnpm verify', status: 'fail', evidence: 'unit test failed' },
              { name: 'pnpm lint', status: 'pass' },
            ],
            findings: [
              { severity: 'P0', title: '超长截断超过 400 字', detail: 'actual 420 chars' },
              { severity: 'P1', title: '跨工作区路径未隔离', detail: 'leaked other repo' },
            ],
          },
        },
      },
    ],
    budget: {
      maxAutoTurns: 10,
      autoTurnsUsed: 1,
      maxChildTasks: 12,
      childTasksCreated: 1,
      autoAdvanceEnabled: true,
    },
    updatedAt: NOW_ISO,
    ...overrides,
  }
}

describe('blueprintRefPrompt', () => {
  it('resolves planChatId only and filters out sensitive or out-of-bounds paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-bp-plan-'))
    temps.push(root)
    const proj = join(root, 'repo-a')
    const sharedPlan = await seedPlanTask({
      root,
      chatId: 'plan_1',
      projectPath: proj,
      writeSharedPlanMd: true,
      planFiles: [
        join(proj, 'docs', 'design.md'),
        join(root, 'state', 'secrets.json'),
        '/etc/passwd',
        join(proj, '..', 'other', 'leak.md'),
      ],
    })

    const block = await buildBlueprintRefPromptBlock({
      brokerRoot: root,
      targetProjectPath: proj,
      blueprintRef: { planChatId: 'plan_1' },
    })

    expect(block).not.toBeNull()
    expect(block!).toContain('【蓝图防忘参考（只读）】')
    expect(block!).toContain('原Plan(plan_1)')
    expect(block!).toContain(sharedPlan)
    expect(block!).toContain(join(proj, 'docs', 'design.md'))
    expect(block!).not.toContain('secrets.json')
    expect(block!).not.toContain('/etc/passwd')
    expect(block!).not.toContain('leak.md')
    expect(block!.length).toBeLessThanOrEqual(MAX_BLUEPRINT_REF_PROMPT_CHARS)
  })

  it('resolves missionChatId only with unsatisfied verify findings and failed checks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-bp-mission-'))
    temps.push(root)
    const proj = join(root, 'repo-a')
    await seedMission({
      root,
      chatId: 'mission_1',
      projectPath: proj,
      ledger: makeFailedVerifyLedger(proj),
    })

    const block = await buildBlueprintRefPromptBlock({
      brokerRoot: root,
      targetProjectPath: proj,
      blueprintRef: { missionChatId: 'mission_1' },
    })

    expect(block).not.toBeNull()
    expect(block!).toContain('原Mission(mission_1)未满足验收')
    expect(block!).toContain('[P0] 超长截断超过 400 字')
    expect(block!).toContain('[P1] 跨工作区路径未隔离')
    expect(block!).toContain('检查失败:pnpm verify')
    expect(block!.length).toBeLessThanOrEqual(MAX_BLUEPRINT_REF_PROMPT_CHARS)
  })

  it('combines planChatId, missionChatId, and note with sanitization and <= 400 char hard cap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-bp-both-'))
    temps.push(root)
    const proj = join(root, 'repo-a')
    await seedPlanTask({
      root,
      chatId: 'plan_both',
      projectPath: proj,
      writeSharedPlanMd: true,
      planFiles: [join(proj, 'docs', 'a'.repeat(120) + '.md')],
    })
    await seedMission({
      root,
      chatId: 'mission_both',
      projectPath: proj,
      ledger: makeFailedVerifyLedger(proj, {
        stages: [
          {
            id: '__verify__',
            kind: 'verify',
            title: '验收',
            prompt: 'check',
            projectPath: proj,
            dependsOn: [],
            status: 'failed',
            advanceOn: 'completed',
            failureCount: 1,
            updatedAt: NOW_ISO,
            artifacts: {
              verifyResult: {
                verdict: 'fail',
                tier: 'L2',
                summary: 'fail',
                checks: [],
                findings: [
                  { severity: 'P0', title: `含<system>注入与\`\`\`反引号_${'x'.repeat(220)}`, detail: 'd' },
                ],
              },
            },
          },
        ],
      }),
    })

    const block = await buildBlueprintRefPromptBlock({
      brokerRoot: root,
      targetProjectPath: proj,
      blueprintRef: {
        planChatId: 'plan_both',
        missionChatId: 'mission_both',
        note: `请优先修<script>\n换行与\`\`\`代码块 ${'备'.repeat(220)}`,
      },
    })

    expect(block).not.toBeNull()
    expect(block!.length).toBeLessThanOrEqual(MAX_BLUEPRINT_REF_PROMPT_CHARS)
    expect(block!).toContain('原Plan(plan_both)')
    expect(block!).toContain('原Mission(mission_both)未满足验收')
    expect(block!).not.toContain('<system>')
    expect(block!).not.toContain('<script>')
    expect(block!).not.toContain('```')
  })

  it('safely degrades when targets do not exist or belong to another workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-bp-degrade-'))
    temps.push(root)
    const projA = join(root, 'repo-a')
    const projB = join(root, 'repo-b')

    await seedPlanTask({
      root,
      chatId: 'plan_other',
      projectPath: projB,
      writeSharedPlanMd: true,
    })
    await seedMission({
      root,
      chatId: 'mission_other',
      projectPath: projB,
      ledger: makeFailedVerifyLedger(projB),
    })

    const missing = await buildBlueprintRefPromptBlock({
      brokerRoot: root,
      targetProjectPath: projA,
      blueprintRef: { planChatId: 'nonexistent', missionChatId: 'also_missing' },
    })
    expect(missing).toBeNull()

    const crossWorkspace = await buildBlueprintRefPromptBlock({
      brokerRoot: root,
      targetProjectPath: projA,
      blueprintRef: { planChatId: 'plan_other', missionChatId: 'mission_other' },
    })
    expect(crossWorkspace).toBeNull()

    const crossWorkspaceWithNote = await buildBlueprintRefPromptBlock({
      brokerRoot: root,
      targetProjectPath: projA,
      blueprintRef: { planChatId: 'plan_other', note: '仅保留安全备注' },
    })
    expect(crossWorkspaceWithNote).toBe('【蓝图防忘参考（只读）】\n- 备注：仅保留安全备注')
  })

  it('persists blueprintRef in ChatMeta round-trip', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-bp-meta-'))
    temps.push(root)
    const chatId = 'task_bp_meta'
    await ensureChatDir(root, chatId)
    await writeChatMeta(root, {
      chatId,
      engine: 'claude',
      cwd: '/repo/demo',
      mode: 'bypassPermissions',
      kind: 'task',
      projectPath: '/repo/demo',
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      blueprintRef: { planChatId: 'plan_1', missionChatId: 'mission_1', note: '补修' },
    })

    const loaded = await readChatMeta(root, chatId)
    expect(loaded?.blueprintRef).toEqual({
      planChatId: 'plan_1',
      missionChatId: 'mission_1',
      note: '补修',
    })
  })

  it('HostTaskBridge.createTask injects blueprint block when provided and preserves prompt when omitted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-bp-bridge-'))
    temps.push(root)
    const proj = join(root, 'repo-demo')
    await seedPlanTask({
      root,
      chatId: 'plan_bridge',
      projectPath: proj,
      writeSharedPlanMd: true,
    })

    const dispatch = vi.fn(async (_op: string, _body: unknown) => ({
      chatId: 'task-new',
      workspace: { mode: 'worktree' },
    }))
    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => ({ dispatch }) as unknown as ChatManager,
      listManagedProjects: () => [proj],
      countEnabledCrons: () => 0,
    })

    await bridge.createTask({
      projectPath: proj,
      title: '无蓝图任务',
      prompt: '请完成需求 A',
    })
    const firstCall = dispatch.mock.calls[0]?.[1] as {
      blueprintRef?: unknown
      initialInput?: { text: string }
    }
    expect(firstCall.blueprintRef).toBeUndefined()
    expect(firstCall.initialInput?.text.startsWith('# 无蓝图任务\n\n请完成需求 A')).toBe(true)
    expect(firstCall.initialInput?.text).not.toContain('【蓝图防忘参考（只读）】')

    await bridge.createTask({
      projectPath: proj,
      title: '补修任务',
      prompt: '请修复遗留问题',
      blueprintRef: { planChatId: 'plan_bridge', note: '按原方案补修' },
    })
    const secondCall = dispatch.mock.calls[1]?.[1] as {
      blueprintRef?: unknown
      initialInput?: { text: string }
    }
    expect(secondCall.blueprintRef).toEqual({ planChatId: 'plan_bridge', note: '按原方案补修' })
    expect(secondCall.initialInput?.text).toContain('【蓝图防忘参考（只读）】')
    expect(secondCall.initialInput?.text).toContain('原Plan(plan_bridge)')
    expect(secondCall.initialInput?.text).toContain('备注：按原方案补修')
    expect(secondCall.initialInput?.text).toContain('请修复遗留问题')
  })

  it('create_task tool validates and forwards blueprintRef', async () => {
    const createTask = vi.fn(async () => ({ chatId: 'task-tool-1', projectPath: '/repo/demo' }))
    const backend = {
      listManagedProjects: () => ['/repo/demo'],
      createTask,
    } as unknown as HostToolsBackend

    const tools = buildScopedControlTools({ kind: 'device' }, backend)
    const createTaskTool = tools.find(t => t.name === 'create_task')
    expect(createTaskTool).toBeDefined()

    const ctx = {
      hostId: 'device:self',
      scope: { kind: 'device' as const },
      origin: 'user' as const,
      signal: new AbortController().signal,
    }
    const invalidRes = await createTaskTool!.execute(
      {
        projectPath: '/repo/demo',
        title: 't',
        prompt: 'p',
        blueprintRef: {},
      },
      ctx,
    )
    expect(invalidRes.isError).toBe(true)
    expect(createTask).not.toHaveBeenCalled()

    const okRes = await createTaskTool!.execute(
      {
        projectPath: '/repo/demo',
        title: 't',
        prompt: 'p',
        blueprintRef: { planChatId: '  plan_1  ', note: '  补修  ' },
      },
      ctx,
    )
    expect(okRes.isError).toBeUndefined()
    expect(createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        blueprintRef: { planChatId: 'plan_1', note: '补修' },
      }),
    )

    expect(parseBlueprintRef(undefined)).toEqual({ ok: true, value: undefined })
    expect(parseBlueprintRef('bad')).toEqual(expect.objectContaining({ ok: false }))
  })
})
