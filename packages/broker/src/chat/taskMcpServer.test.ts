import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { createTaskRuntimePatchResolver } from '../rpc/taskRuntimePatch.js'
import { enrichRuntimeWithSubtaskIpc } from './managerParts/subtaskHelpers.js'
import {
  isCronScoutContext,
  isSubtaskContext,
  runTaskMcpServer,
  visibleTaskMcpTools,
} from './taskMcpServer.js'

async function sendRpcMessages(
  env: NodeJS.ProcessEnv,
  messages: readonly Record<string, unknown>[],
): Promise<Array<{ id?: unknown; result?: Record<string, unknown>; error?: Record<string, unknown> }>> {
  const stdin = new PassThrough()
  const outputs: string[] = []
  const done = runTaskMcpServer(env, {
    stdin,
    stdout: {
      write(chunk: string) {
        outputs.push(chunk)
        return true
      },
    },
  })
  for (const msg of messages) {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
  }
  stdin.end()
  await done
  return outputs
    .join('')
    .trim()
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as { id?: unknown; result?: Record<string, unknown>; error?: Record<string, unknown> })
}

describe('taskMcpServer Subtask 工具过滤', () => {
  it('非 Subtask 上下文（未设置或仅空白 STARHIVE_SUBTASK_PARENT）暴露全部 10 个工具', async () => {
    expect(isSubtaskContext({})).toBe(false)
    expect(isSubtaskContext({ STARHIVE_SUBTASK_PARENT: '   ' })).toBe(false)
    const expectedTools = [
      'list_projects',
      'create_subtask',
      'list_subtasks',
      'get_subtask_detail',
      'send_to_subtask',
      'stop_subtask',
      'archive_subtask',
      'schedule_self_wakeup',
      'list_self_wakeups',
      'cancel_self_wakeup',
    ]
    expect(visibleTaskMcpTools({}).map(tool => tool.name)).toEqual(expectedTools)

    const responses = await sendRpcMessages(
      { STARHIVE_SUBTASK_PARENT: '  ' },
      [{ id: 1, method: 'tools/list', params: {} }],
    )
    const tools = (responses[0]?.result?.tools as Array<{ name: string }>) ?? []
    expect(tools.map(t => t.name)).toEqual(expectedTools)
  })

  it('Subtask 上下文（非空 STARHIVE_SUBTASK_PARENT）隐藏全部工具并拒绝 tools/call', async () => {
    const env: NodeJS.ProcessEnv = {
      STARHIVE_SUBTASK_PARENT: '/repo/parent:parentchat01',
      STARHIVE_TASK_IPC: '/nonexistent/subtask-ipc.sock',
      STARHIVE_TASK_TOKEN: 'dummy-token',
    }
    expect(isSubtaskContext(env)).toBe(true)
    expect(visibleTaskMcpTools(env)).toEqual([])

    const responses = await sendRpcMessages(env, [
      { id: 1, method: 'tools/list', params: {} },
      { id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } },
      {
        id: 3,
        method: 'tools/call',
        params: {
          name: 'create_subtask',
          arguments: { projectPath: '/repo/b', title: 't', prompt: 'p' },
        },
      },
      { id: 4, method: 'tools/call', params: { name: 'list_subtasks', arguments: {} } },
      {
        id: 5,
        method: 'tools/call',
        params: {
          name: 'schedule_self_wakeup',
          arguments: { delaySeconds: 60, reason: 'wait', prompt: 'verify' },
        },
      },
    ])

    expect(responses[0]?.result?.tools).toEqual([])
    for (const id of [2, 3, 4, 5]) {
      const res = responses.find(item => item.id === id)
      expect(res?.result?.isError).toBe(true)
      const content = res?.result?.content as Array<{ text: string }> | undefined
      expect(content?.[0]?.text).toContain('Subtask')
      expect(content?.[0]?.text).toContain('禁止调用')
    }
  })

  it('Cron Scout 上下文（STARHIVE_CRON_SCOUT=1）隐藏全部工具、拒绝 tools/call 且 AGY 不挂载 starhive-tasks MCP', async () => {
    const env: NodeJS.ProcessEnv = {
      STARHIVE_CRON_SCOUT: '1',
      STARHIVE_TASK_IPC: '/nonexistent/subtask-ipc.sock',
      STARHIVE_TASK_TOKEN: 'dummy-token',
    }
    expect(isCronScoutContext(env)).toBe(true)
    expect(isCronScoutContext({})).toBe(false)
    expect(visibleTaskMcpTools(env)).toEqual([])

    const responses = await sendRpcMessages(env, [
      { id: 1, method: 'tools/list', params: {} },
      { id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } },
    ])
    expect(responses[0]?.result?.tools).toEqual([])
    expect(responses[1]?.result?.isError).toBe(true)
    const content = responses[1]?.result?.content as Array<{ text: string }> | undefined
    expect(content?.[0]?.text).toContain('Cron Scout')
    expect(content?.[0]?.text).toContain('禁止调用')

    const baseRuntime = {
      engine: 'agy' as const,
      version: '1.0.0',
      binPath: '/usr/bin/agy',
      configDir: '/tmp/agy',
      configRev: 1,
      env: {},
      mcpServers: [{ name: 'user-mcp', command: 'node', args: [], env: [] }],
    }
    const enriched = enrichRuntimeWithSubtaskIpc(
      baseRuntime,
      {
        chatId: 'cron-1',
        engine: 'agy',
        cwd: '/repo',
        mode: 'bypassPermissions',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        configRev: 1,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
        cronScout: true,
      },
      () => ({
        env: { STARHIVE_TASK_IPC: '/tmp/ipc.sock', STARHIVE_TASK_TOKEN: 'tok' },
        acpMcpServer: { name: 'starhive-tasks', command: 'node', args: [], env: [] },
      }),
    )
    expect(enriched.env.STARHIVE_CRON_SCOUT).toBe('1')
    expect(enriched.mcpServers?.map(s => s.name)).toEqual(['user-mcp'])

    const subtaskEnriched = enrichRuntimeWithSubtaskIpc(
      baseRuntime,
      {
        chatId: 'subtask-1',
        engine: 'agy',
        cwd: '/repo',
        mode: 'bypassPermissions',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        configRev: 1,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
        parentTask: {
          linkId: 'link-1',
          parent: { nodeId: 'node-1', projectPath: '/repo/parent', chatId: 'parent-1' },
          ancestors: [{ nodeId: 'node-1', projectPath: '/repo/parent', chatId: 'parent-1' }],
          depth: 1,
          relation: 'subtask',
          goal: 'fix bug',
          idempotencyKey: 'idem-1',
          createdAt: '2026-12-10T00:00:00.000Z',
        },
      },
      () => ({
        env: { STARHIVE_TASK_IPC: '/tmp/ipc.sock', STARHIVE_TASK_TOKEN: 'tok' },
        acpMcpServer: { name: 'starhive-tasks', command: 'node', args: [], env: [] },
      }),
    )
    expect(subtaskEnriched.env.STARHIVE_SUBTASK_PARENT).toBe('/repo/parent:parent-1')
    expect(subtaskEnriched.mcpServers?.map(s => s.name)).toEqual(['user-mcp'])
  })

  it.each(['agy', 'dsh'] as const)(
    'enrichRuntimeWithSubtaskIpc 对 %s 正常会话挂载 starhive-tasks MCP，Cron Scout 会话则过滤',
    engine => {
      const runtime = {
        engine,
        version: '1.0.0',
        binPath: `/usr/bin/${engine}`,
        configDir: `/tmp/${engine}`,
        configRev: 1,
        env: {},
        mcpServers: [{ name: 'user-mcp', command: 'node', args: [], env: [] }],
      }
      const baseMeta = {
        chatId: `${engine}-chat-1`,
        engine,
        cwd: '/repo',
        mode: 'bypassPermissions' as const,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        configRev: 1,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      }
      const provider = () => ({
        env: { STARHIVE_TASK_IPC: '/tmp/ipc.sock', STARHIVE_TASK_TOKEN: 'tok' },
        acpMcpServer: { name: 'starhive-tasks', command: 'node', args: [], env: [] },
      })

      const normal = enrichRuntimeWithSubtaskIpc(runtime, baseMeta, provider)
      expect(normal.mcpServers?.map(s => s.name)).toEqual(['user-mcp', 'starhive-tasks'])

      const scout = enrichRuntimeWithSubtaskIpc(runtime, { ...baseMeta, cronScout: true }, provider)
      expect(scout.mcpServers?.map(s => s.name)).toEqual(['user-mcp'])
    },
  )

  it.each([
    { label: 'plan Scout', cronActionMode: 'plan' as const, expectSkipped: true },
    { label: 'report_only Scout', cronActionMode: 'report_only' as const, expectSkipped: true },
    { label: 'legacy Cron Scout', cronActionMode: undefined, expectSkipped: true },
    { label: 'executable Cron task', cronActionMode: 'task' as const, expectSkipped: false },
  ])(
    'taskRuntimePatch 对 $label 按模式决定是否跳过 STARHIVE_TASK_MODE 注入',
    async ({ cronActionMode, expectSkipped }) => {
      const resolvePatch = createTaskRuntimePatchResolver({ scm: null, taskBridge: null })
      const patch = await resolvePatch({
        chatId: 'cron-task-1',
        kind: 'task',
        engine: 'agy',
        cwd: '/repo',
        projectPath: '/repo',
        mode: 'bypassPermissions',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        configRev: 1,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
        cronScout: true,
        ...(cronActionMode !== undefined ? { cronActionMode } : {}),
        worktree: {
          path: '/repo/.wt/cron-1',
          managed: true,
          branch: 'cron/1',
          baseBranch: 'main',
        },
      })
      if (expectSkipped) {
        expect(patch).toBeNull()
      } else {
        expect(patch?.env.STARHIVE_TASK_MODE).toBe('1')
      }
    },
  )
})
