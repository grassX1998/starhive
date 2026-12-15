import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildScopedControlTools } from '../hostAgent/toolsScoped.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import { ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from './log.js'
import { handleTaskSetIntentOp } from './managerParts/taskIntentOps.js'
import type { ChatManagerOpsContext } from './managerParts/types.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeOpsCtx(opts: {
  taskIntent?: 'execute' | 'plan' | 'explore'
  deliveryOverride?: ChatMeta['deliveryOverride']
  projectMode?: 'autopilot' | 'prompt' | 'manual'
  nodeMode?: 'autopilot' | 'prompt' | 'manual'
}) {
  const root = await mkdtemp(join(tmpdir(), 'starhive-task-intent-'))
  tempDirs.push(root)
  const chatId = 'taskintent01'
  const meta: ChatMeta = {
    chatId,
    engine: 'agy',
    cwd: join(root, 'wt'),
    mode: 'agent',
    kind: 'task',
    projectPath: join(root, 'repo'),
    worktree: { path: join(root, 'wt'), branch: 'task/intent', baseBranch: 'main', managed: true },
    workspace: {
      mode: 'worktree',
      rootPath: join(root, 'wt'),
      vcsKind: 'git-remote',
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
})
