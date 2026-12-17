import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { appendChatEvent, ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { deriveFallbackTitle } from '../chat/storage/snapshot-store.js'
import { HostTaskBridge } from './taskBridge.js'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    await rm(temps.pop()!, { recursive: true, force: true })
  }
})

describe('dsh title propagation and fallback projection', () => {
  it('deriveFallbackTitle strips leading markdown # prefix', () => {
    const title = deriveFallbackTitle([
      {
        role: 'user',
        text: '# 修复 dsh 标题显示\n\n请排查原因',
        at: '2026-01-01T00:00:00.000Z',
      },
    ])
    expect(title).toBe('修复 dsh 标题显示')
  })

  it('HostTaskBridge.createTask forwards title to task.create', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-tb-title-'))
    temps.push(root)
    const dispatch = vi.fn(async () => ({ chatId: 'task-1', workspace: { mode: 'inplace' } }))
    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => ({ dispatch }) as unknown as ChatManager,
      listManagedProjects: () => ['/repo/demo'],
      countEnabledCrons: () => 0,
    })

    await bridge.createTask({
      projectPath: '/repo/demo',
      title: '  排查 DSH 标题  ',
      prompt: '检查链路',
      engine: 'dsh',
    })

    expect(dispatch).toHaveBeenCalledWith(
      'task.create',
      expect.objectContaining({
        title: '排查 DSH 标题',
        engine: 'dsh',
      }),
    )
  })

  it('resolveTaskRef, buildStateBoard, and getTaskDetail fall back consistently when meta.title is unset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-tb-fallback-'))
    temps.push(root)
    const chatId = 'dshfallback1'
    const projectPath = '/repo/demo'
    const now = '2026-01-01T00:00:00.000Z'
    const meta: ChatMeta = {
      chatId,
      engine: 'dsh',
      cwd: projectPath,
      mode: 'bypassPermissions',
      kind: 'task',
      projectPath,
      createdAt: now,
      updatedAt: now,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await ensureChatDir(root, chatId)
    await writeChatMeta(root, meta)
    await appendChatEvent(root, chatId, 1, {
      type: 'message',
      message: {
        role: 'user',
        text: '## 排查 dsh 会话入口\n\n详情如下',
        at: now,
      },
    })

    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [projectPath],
      countEnabledCrons: () => 0,
    })

    const ref = await bridge.resolveTaskRef(chatId)
    const board = await bridge.buildStateBoard({ kind: 'device' })
    const detail = await bridge.getTaskDetail(chatId, { kind: 'device' })

    expect(ref?.title).toBe('排查 dsh 会话入口')
    expect(board.activeTasks.find(t => t.chatId === chatId)?.title).toBe('排查 dsh 会话入口')
    expect(detail.title).toBe('排查 dsh 会话入口')
  })
})
