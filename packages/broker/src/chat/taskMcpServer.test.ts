import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import {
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
  it('非 Subtask 上下文（未设置或仅空白 STARHIVE_SUBTASK_PARENT）暴露全部 7 个工具', async () => {
    expect(isSubtaskContext({})).toBe(false)
    expect(isSubtaskContext({ STARHIVE_SUBTASK_PARENT: '   ' })).toBe(false)
    expect(visibleTaskMcpTools({}).map(tool => tool.name)).toEqual([
      'list_projects',
      'create_subtask',
      'list_subtasks',
      'get_subtask_detail',
      'send_to_subtask',
      'stop_subtask',
      'archive_subtask',
    ])

    const responses = await sendRpcMessages(
      { STARHIVE_SUBTASK_PARENT: '  ' },
      [{ id: 1, method: 'tools/list', params: {} }],
    )
    const tools = (responses[0]?.result?.tools as Array<{ name: string }>) ?? []
    expect(tools.map(t => t.name)).toEqual([
      'list_projects',
      'create_subtask',
      'list_subtasks',
      'get_subtask_detail',
      'send_to_subtask',
      'stop_subtask',
      'archive_subtask',
    ])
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
    ])

    expect(responses[0]?.result?.tools).toEqual([])
    for (const id of [2, 3, 4]) {
      const res = responses.find(item => item.id === id)
      expect(res?.result?.isError).toBe(true)
      const content = res?.result?.content as Array<{ text: string }> | undefined
      expect(content?.[0]?.text).toContain('Subtask')
      expect(content?.[0]?.text).toContain('禁止调用')
    }
  })
})
