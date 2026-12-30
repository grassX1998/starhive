import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildScopedControlTools } from '../hostAgent/toolsScoped.js'
import {
  deriveProjectDeliveryMode,
  resolveHostCreateTaskOptions,
} from '../hostAgent/taskBridgeHelpers.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import { ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from './log.js'
import { handleTaskSetIntentOp, handleTaskSetRecyclePolicyOp } from './managerParts/taskIntentOps.js'
import type { ChatManagerOpsContext } from './managerParts/types.js'
import { readNonGitManifest } from './storage/nonGitSnapshot.js'
import { acquireInplaceLease, listActiveInplaceHolders } from './storage/workspaceLease.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeOpsCtx(opts: {
  taskIntent?: 'execute' | 'plan' | 'explore'
  workspaceMode?: 'worktree' | 'inplace'
  vcsKind?: 'git-remote' | 'git-local' | 'non-git'
  deliveryOverride?: ChatMeta['deliveryOverride']
  projectMode?: 'autopilot' | 'prompt' | 'manual'
  nodeMode?: 'autopilot' | 'prompt' | 'manual'
}) {
  const root = await mkdtemp(join(tmpdir(), 'starhive-task-intent-'))
  tempDirs.push(root)
  const chatId = 'taskintent01'
  const wsMode = opts.workspaceMode ?? 'worktree'
  const vcsKind = opts.vcsKind ?? 'git-remote'
  const workDir = wsMode === 'worktree' ? join(root, 'wt') : join(root, 'repo')
  const meta: ChatMeta = {
    chatId,
    engine: 'agy',
    cwd: workDir,
    mode: 'agent',
    kind: 'task',
    projectPath: join(root, 'repo'),
    ...(wsMode === 'worktree'
      ? { worktree: { path: workDir, branch: 'task/intent', baseBranch: 'main', managed: true } }
      : {}),
    workspace: {
      mode: wsMode,
      rootPath: workDir,
      vcsKind,
      ...(opts.taskIntent === 'explore' ? { readonly: true } : {}),
    },
    ...(opts.taskIntent !== undefined ? { taskIntent: opts.taskIntent } : {}),
    ...(opts.deliveryOverride !== undefined ? { deliveryOverride: opts.deliveryOverride } : {}),
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, meta)

  const sentPayloads: Array<{ op: string; body: unknown }> = []
  const ensureHost = vi.fn(async () => meta)
  const notifyChatsChanged = vi.fn()
  const listSummaryCache = new Map<string, never>()

  const ctx = {
    root,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
    tasksAllowed: () => true,
    listSummaryCache,
    notifyChatsChanged,
    ensureHost,
    runtimeFor: () => ({ chatId }) as never,
    requestHost: vi.fn(async (_rt, op: string, body: unknown) => {
      sentPayloads.push({ op, body })
      return {}
    }),
    ...(opts.projectMode !== undefined
      ? {
          getProjectTaskDefaults: vi.fn(async () => ({
            deliveryDefaults: { mode: opts.projectMode },
          })),
        }
      : {}),
    ...(opts.nodeMode !== undefined
      ? { getNodeDeliveryDefaults: vi.fn(async () => ({ mode: opts.nodeMode })) }
      : {}),
  } as unknown as ChatManagerOpsContext

  return { root, chatId, ctx, sentPayloads, ensureHost, notifyChatsChanged }
}

describe('task.setIntent hot-switch & host tools', () => {
  it('hot-switches plan -> execute, recomputes four-layer delivery policy, and injects policy prompt without restart', async () => {
    const fx = await makeOpsCtx({ taskIntent: 'plan', nodeMode: 'prompt' })
    const res = await handleTaskSetIntentOp(fx.ctx, {
      chatId: fx.chatId,
      taskIntent: 'execute',
      message: '请按方案落地实现',
    })

    expect(res).toEqual({
      chatId: fx.chatId,
      previousIntent: 'plan',
      taskIntent: 'execute',
      effectiveDeliveryMode: 'prompt',
      notified: true,
    })
    expect(fx.notifyChatsChanged).toHaveBeenCalledTimes(1)
    expect(fx.ensureHost).toHaveBeenCalledWith(fx.chatId)
    expect(fx.sentPayloads).toHaveLength(1)
    const sent = fx.sentPayloads[0]!.body as { input: { text: string } }
    expect(sent.input.text).toContain('[Starhive 任务意图热切换：plan → execute]')
    expect(sent.input.text).toContain('prompt')
    expect(sent.input.text).toContain('请按方案落地实现')

    const persisted = await readChatMeta(fx.root, fx.chatId)
    expect(persisted?.taskIntent).toBe('execute')
  })

  it('toggles workspace.readonly when switching explore <-> execute and defaults to global autopilot', async () => {
    const fx = await makeOpsCtx({ taskIntent: 'explore' })
    const res = await handleTaskSetIntentOp(fx.ctx, {
      chatId: fx.chatId,
      taskIntent: 'execute',
    })
    expect(res.effectiveDeliveryMode).toBe('autopilot')
    const afterExec = await readChatMeta(fx.root, fx.chatId)
    expect(afterExec?.taskIntent).toBe('execute')
    expect(afterExec?.workspace?.readonly).toBeUndefined()

    const backToExplore = await handleTaskSetIntentOp(fx.ctx, {
      chatId: fx.chatId,
      taskIntent: 'explore',
    })
    expect(backToExplore.effectiveDeliveryMode).toBe('none')
    const afterExplore = await readChatMeta(fx.root, fx.chatId)
    expect(afterExplore?.taskIntent).toBe('explore')
    expect(afterExplore?.workspace?.readonly).toBe(true)
  })

  it('forwards taskIntent in Host Agent create_task and send_to_task tools', async () => {
    const createTask = vi.fn(async () => ({ chatId: 't1', projectPath: '/repo' }))
    const sendToTask = vi.fn(async () => ({ ok: true }))
    const backend = {
      listManagedProjects: () => ['/repo'],
      createTask,
      sendToTask,
    } as unknown as HostToolsBackend

    const tools = buildScopedControlTools({ kind: 'device' }, backend)
    const createTool = tools.find(t => t.name === 'create_task')!
    const sendTool = tools.find(t => t.name === 'send_to_task')!

    await createTool.execute(
      {
        projectPath: '/repo',
        title: '调研架构',
        prompt: '仅只读调研',
        taskIntent: 'explore',
      },
      {} as never,
    )
    expect(createTask).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: '/repo', taskIntent: 'explore' }),
    )

    await sendTool.execute(
      {
        chatId: 't1',
        text: '确认方案，开始执行',
        taskIntent: 'execute',
      },
      {} as never,
    )
    expect(sendToTask).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 't1', text: '确认方案，开始执行', taskIntent: 'execute' }),
    )
  })

  it('defaults create_device_task to ops + inplace + allowSharedInplace and explore/plan to inplace readonly', async () => {
    const createDeviceTask = vi.fn(async () => ({ chatId: 'dev1', projectPath: '/state/device-workspace', workspaceMode: 'inplace' }))
    const tools = buildScopedControlTools(
      { kind: 'device' },
      { listManagedProjects: () => ['/repo'], createDeviceTask } as unknown as HostToolsBackend,
    )
    const devTool = tools.find(t => t.name === 'create_device_task')!
    await devTool.execute({ title: '检查磁盘', prompt: '查看磁盘占用' }, {} as never)
    expect(createDeviceTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '检查磁盘',
        taskIntent: 'ops',
        workspaceMode: 'inplace',
        allowSharedInplace: true,
      }),
    )

    expect(
      resolveHostCreateTaskOptions({
        input: { projectPath: '/state/device-workspace', title: '运维', prompt: '巡检' },
        normalizedProj: '/state/device-workspace',
        deviceWorkspacePath: '/state/device-workspace',
        isGitReady: true,
      }),
    ).toEqual({
      taskIntent: 'ops',
      workspaceMode: 'inplace',
      allowSharedInplace: true,
      readonly: false,
    })

    for (const intent of ['explore', 'plan'] as const) {
      expect(
        resolveHostCreateTaskOptions({
          input: { projectPath: '/repo', title: '调研', prompt: '读代码', taskIntent: intent },
          normalizedProj: '/repo',
          deviceWorkspacePath: '/state/device-workspace',
          isGitReady: true,
        }),
      ).toEqual({
        taskIntent: intent,
        workspaceMode: 'auto',
        allowSharedInplace: false,
        readonly: true,
      })
      expect(
        resolveHostCreateTaskOptions({
          input: {
            projectPath: '/repo',
            title: '调研 auto',
            prompt: '读代码',
            taskIntent: intent,
            workspaceMode: 'auto',
          },
          normalizedProj: '/repo',
          deviceWorkspacePath: '/state/device-workspace',
          isGitReady: true,
        }),
      ).toEqual({
        taskIntent: intent,
        workspaceMode: 'auto',
        allowSharedInplace: false,
        readonly: true,
      })
      expect(
        resolveHostCreateTaskOptions({
          input: {
            projectPath: '/repo',
            title: '显式原地',
            prompt: '读主目录',
            taskIntent: intent,
            workspaceMode: 'inplace',
          },
          normalizedProj: '/repo',
          deviceWorkspacePath: '/state/device-workspace',
          isGitReady: true,
        }),
      ).toEqual({
        taskIntent: intent,
        workspaceMode: 'inplace',
        allowSharedInplace: false,
        readonly: intent === 'explore',
      })
      expect(
        resolveHostCreateTaskOptions({
          input: {
            projectPath: '/non-git',
            title: '非 Git 调研',
            prompt: '读文件',
            taskIntent: intent,
          },
          normalizedProj: '/non-git',
          deviceWorkspacePath: '/state/device-workspace',
          isGitReady: false,
        }),
      ).toEqual({
        taskIntent: intent,
        workspaceMode: 'auto',
        allowSharedInplace: false,
        readonly: intent === 'explore',
      })
      expect(
        resolveHostCreateTaskOptions({
          input: {
            projectPath: '/repo',
            title: '隔离方案',
            prompt: '写方案',
            taskIntent: intent,
            workspaceMode: 'worktree',
          },
          normalizedProj: '/repo',
          deviceWorkspacePath: '/state/device-workspace',
          isGitReady: true,
        }).workspaceMode,
      ).toBe('worktree')
      expect(deriveProjectDeliveryMode('git-remote', true, 'worktree', intent)).toBe('none')
      expect(deriveProjectDeliveryMode('git-local', false, 'worktree', intent)).toBe('none')
    }
    expect(deriveProjectDeliveryMode('git-local', false, 'worktree', 'ops')).toBe('none')
    expect(deriveProjectDeliveryMode('git-local', false, 'worktree', 'execute')).toBe('local-merge')
  })

  it('updates recyclePolicy to manual via task.setRecyclePolicy without waking LLM', async () => {
    const fx = await makeOpsCtx({ taskIntent: 'explore' })
    const onTaskRecyclePolicyChanged = vi.fn()
    fx.ctx.onTaskRecyclePolicyChanged = onTaskRecyclePolicyChanged

    const res = await handleTaskSetRecyclePolicyOp(fx.ctx, {
      chatId: fx.chatId,
      recyclePolicy: 'manual',
    })
    expect(res).toEqual({
      chatId: fx.chatId,
      recyclePolicy: 'manual',
    })
    expect((await readChatMeta(fx.root, fx.chatId))?.recyclePolicy).toBe('manual')
    expect(onTaskRecyclePolicyChanged).toHaveBeenCalledWith(fx.chatId, 'manual')
    expect(fx.sentPayloads).toHaveLength(0)
  })

  it.each(['git-remote', 'git-local'] as const)(
    'blocks %s inplace -> execute by default and allows when allowInplaceExecute=true',
    async vcsKind => {
      const fx = await makeOpsCtx({ taskIntent: 'explore', workspaceMode: 'inplace', vcsKind })
      await expect(
        handleTaskSetIntentOp(fx.ctx, { chatId: fx.chatId, taskIntent: 'execute' }),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('promote_task_workspace'),
      })
      expect((await readChatMeta(fx.root, fx.chatId))?.taskIntent).toBe('explore')

      const allowed = await handleTaskSetIntentOp(fx.ctx, {
        chatId: fx.chatId,
        taskIntent: 'execute',
        allowInplaceExecute: true,
      })
      expect(allowed.taskIntent).toBe('execute')
      expect((await readChatMeta(fx.root, fx.chatId))?.taskIntent).toBe('execute')
    },
  )

  it('allows non-git inplace -> execute, upgrades write lease atomically, blocks on writer conflict, and captures baseline', async () => {
    const fx = await makeOpsCtx({ taskIntent: 'explore', workspaceMode: 'inplace', vcsKind: 'non-git' })
    const projectPath = join(fx.root, 'repo')
    await mkdir(projectPath, { recursive: true })
    await writeFile(join(projectPath, 'notes.txt'), 'hello\n')
    await acquireInplaceLease(fx.root, projectPath, fx.chatId, { readonly: true })

    // Conflict when another active writer holds the directory write lease
    const writerId = 'writer000001'
    await ensureChatDir(fx.root, writerId)
    await writeChatMeta(fx.root, {
      chatId: writerId,
      engine: 'agy',
      cwd: projectPath,
      mode: 'agent',
      kind: 'task',
      title: '占用写锁任务',
      projectPath,
      workspace: { mode: 'inplace', rootPath: projectPath, vcsKind: 'non-git' },
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await acquireInplaceLease(fx.root, projectPath, writerId, { readonly: false })

    await expect(
      handleTaskSetIntentOp(fx.ctx, { chatId: fx.chatId, taskIntent: 'execute' }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining(`INPLACE_LOCKED:${writerId}`),
    })
    expect((await readChatMeta(fx.root, fx.chatId))?.taskIntent).toBe('explore')

    // Archive writer -> upgrade succeeds, lease becomes writable, baseline manifest captured
    await writeChatMeta(fx.root, {
      ...(await readChatMeta(fx.root, writerId))!,
      archived: true,
    })
    const res = await handleTaskSetIntentOp(fx.ctx, { chatId: fx.chatId, taskIntent: 'execute' })
    expect(res.taskIntent).toBe('execute')
    expect(res.effectiveDeliveryMode).toBe('none')
    const holders = await listActiveInplaceHolders(fx.root, projectPath)
    expect(holders).toEqual([expect.objectContaining({ chatId: fx.chatId, readonly: false })])
    const manifest = await readNonGitManifest(fx.root, fx.chatId)
    expect(manifest?.files['notes.txt']).toBeDefined()
  })

  it('preserves workspace.readonly=true on explore -> plan, downgrades inplace lease on execute -> plan, and keeps tainted plan readonly', async () => {
    // 1. explore -> plan (inplace): 保留 workspace.readonly === true（修复 send_to_task 切 plan 丢失只读标记）
    const fx1 = await makeOpsCtx({ taskIntent: 'explore', workspaceMode: 'inplace', vcsKind: 'git-remote' })
    const res1 = await handleTaskSetIntentOp(fx1.ctx, {
      chatId: fx1.chatId,
      taskIntent: 'plan',
      message: '请提议 Mission',
    })
    expect(res1.taskIntent).toBe('plan')
    expect((await readChatMeta(fx1.root, fx1.chatId))?.workspace?.readonly).toBe(true)

    // 2. execute -> plan (non-git writable inplace): 自动降级写租约为只读并写入 workspace.readonly === true
    const fx2 = await makeOpsCtx({ taskIntent: 'execute', workspaceMode: 'inplace', vcsKind: 'non-git' })
    const proj2 = join(fx2.root, 'repo')
    await mkdir(proj2, { recursive: true })
    await acquireInplaceLease(fx2.root, proj2, fx2.chatId, { readonly: false })
    await handleTaskSetIntentOp(fx2.ctx, { chatId: fx2.chatId, taskIntent: 'plan' })
    expect((await readChatMeta(fx2.root, fx2.chatId))?.workspace?.readonly).toBe(true)
    const holders = await listActiveInplaceHolders(fx2.root, proj2)
    expect(holders).toEqual([expect.objectContaining({ chatId: fx2.chatId, readonly: true })])

    // 3. tainted plan 任务调用 setIntent('plan', { humanConfirmed: true }) 不剥离 readonly
    const fx3 = await makeOpsCtx({ taskIntent: 'plan', workspaceMode: 'inplace', vcsKind: 'git-remote' })
    const baseMeta = (await readChatMeta(fx3.root, fx3.chatId))!
    await writeChatMeta(fx3.root, {
      ...baseMeta,
      sourceTrust: 'untrusted',
      workspace: { ...baseMeta.workspace!, readonly: true },
    })
    await handleTaskSetIntentOp(fx3.ctx, {
      chatId: fx3.chatId,
      taskIntent: 'plan',
      humanConfirmed: true,
    })
    expect((await readChatMeta(fx3.root, fx3.chatId))?.workspace?.readonly).toBe(true)
  })
})
