import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { LinkedSubtaskRef } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { appendChatEvents } from './event-log.js'
import { chatPaths, ensureChatDir, type ChatMeta } from './paths.js'
import {
  patchChatMeta,
  persistHostChatMeta,
  readChatMeta,
  syncBrokerOwnedMeta,
  withChatMetaLock,
  writeChatMeta,
} from './meta-store.js'
import { compactChatLog } from './snapshot-store.js'
import { reconstructChat } from './state-reducer.js'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-meta-store-'))
  dirs.push(dir)
  return dir
}

function makeSubtaskEdge(linkId: string, chatId: string, archived = false): LinkedSubtaskRef {
  return {
    linkId,
    target: { nodeId: 'node-b', chatId, projectPath: '/repo/target' },
    relation: 'subtask',
    goal: `goal-${linkId}`,
    idempotencyKey: `idem-${linkId}`,
    createdAt: '2026-12-03T05:00:00.000Z',
    snapshot: {
      title: `Subtask ${linkId}`,
      branch: `task/${linkId}`,
      baseBranch: 'master',
      ...(archived ? { archived: true, merged: true } : {}),
      updatedAt: '2026-12-03T05:00:00.000Z',
    },
  }
}

function baseMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: 'parent000001',
    engine: 'agy',
    cwd: '/repo/parent',
    mode: 'bypassPermissions',
    kind: 'task',
    projectPath: '/repo/parent',
    worktree: {
      path: '/wt/parent',
      branch: 'task/parent',
      baseBranch: 'master',
      managed: true,
    },
    createdAt: '2026-12-02T08:00:00.000Z',
    updatedAt: '2026-12-02T08:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [{ instance: 'inst-1', startedAt: '2026-12-02T08:00:00.000Z' }],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

describe('meta-store 字段所有权与跨进程锁', () => {
  it('AgentHost 持旧 subtasks/configRev 缓存调用 persistHostChatMeta 时，不覆写 Broker 新增的 subtasks 与托管字段', async () => {
    const root = await makeRoot()
    const oldEdge = makeSubtaskEdge('sub_old0000001', 'childold0001', true)
    const newEdge = makeSubtaskEdge('sub_new0000002', 'childnew0002', false)

    // 1. 磁盘已有旧子任务；AgentHost 启动时加载并缓存该快照
    const initial = baseMeta({
      subtasks: [oldEdge],
      forkFrom: { resumeId: 'fork-src', prevUuid: 'u-1' },
    })
    await writeChatMeta(root, initial)
    const hostCached = (await readChatMeta(root, initial.chatId))!

    // 额外写入一个未来版本未知字段，验证 A4 回滚保护保持完好
    const rawPath = chatPaths(root, initial.chatId).metaPath
    const rawDisk = JSON.parse(await (await import('node:fs/promises')).readFile(rawPath, 'utf8')) as Record<string, unknown>
    rawDisk.futureFeatureFlag = { v: 2 }
    await writeFile(rawPath, `${JSON.stringify(rawDisk)}\n`, 'utf8')

    // 2. Broker 进程在运行期追加第 2 个子任务、绑定运行时版本并更新 worktree 分支
    await patchChatMeta(root, initial.chatId, {
      subtasks: [oldEdge, newEdge],
      configRev: 25,
      engineVersion: '1.5.18',
      authMode: 'subscription',
      worktree: { ...initial.worktree!, branch: 'task/renamed' },
      updatedAt: '2026-12-03T06:00:00.000Z',
    })

    // 3. AgentHost 仅更新 Host 托管字段（mode/resumeId/清 forkFrom/updatedAt），持旧缓存落盘
    hostCached.mode = 'default'
    hostCached.resumeId = 'sess-agy-1'
    delete hostCached.forkFrom
    hostCached.planFiles = ['/plan/a.md']
    hostCached.updatedAt = '2026-12-03T05:59:00.000Z'

    const latest = await persistHostChatMeta(root, hostCached)

    // 磁盘必须同时保留 Broker 写入的新子任务/配置版本 与 Host 写入的新状态
    const onDisk = await readChatMeta(root, initial.chatId)
    expect(onDisk?.subtasks?.map(s => s.linkId)).toEqual(['sub_old0000001', 'sub_new0000002'])
    expect(onDisk?.configRev).toBe(25)
    expect(onDisk?.engineVersion).toBe('1.5.18')
    expect(onDisk?.authMode).toBe('subscription')
    expect(onDisk?.worktree?.branch).toBe('task/renamed')
    expect(onDisk?.mode).toBe('default')
    expect(onDisk?.resumeId).toBe('sess-agy-1')
    expect(onDisk?.forkFrom).toBeUndefined()
    expect(onDisk?.planFiles).toEqual(['/plan/a.md'])
    // updatedAt 不允许倒退
    expect(onDisk?.updatedAt).toBe('2026-12-03T06:00:00.000Z')
    // 未来未知字段保留，且 agy 仍遵循 engineExt 互斥约束
    const finalRaw = JSON.parse(await (await import('node:fs/promises')).readFile(rawPath, 'utf8')) as Record<string, unknown>
    expect(finalRaw.futureFeatureFlag).toEqual({ v: 2 })
    expect(finalRaw.engine).toBeUndefined()
    expect(finalRaw.engineExt).toBe('agy')

    // 4. syncBrokerOwnedMeta 同步最新 Broker 字段到内存，但不覆盖 Host 内存中并发改动的新 mode
    hostCached.mode = 'plan'
    syncBrokerOwnedMeta(hostCached, latest)
    expect(hostCached.mode).toBe('plan')
    expect(hostCached.subtasks?.map(s => s.linkId)).toEqual(['sub_old0000001', 'sub_new0000002'])
    expect(hostCached.configRev).toBe(25)
  })

  it('compactChatLog 持旧 meta 压缩日志时只推进 baseSeq，不覆写磁盘最新 subtasks', async () => {
    const root = await makeRoot()
    const oldEdge = makeSubtaskEdge('sub_old0000001', 'childold0001', true)
    const newEdge = makeSubtaskEdge('sub_new0000002', 'childnew0002', false)
    const staleMeta = baseMeta({ subtasks: [oldEdge] })
    await writeChatMeta(root, staleMeta)
    await appendChatEvents(root, staleMeta.chatId, [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { role: 'user', text: 'hello', at: '2026-12-03T06:00:00.000Z' },
        },
      },
    ])
    // Broker 在压缩前写入了第 2 条 subtask
    await patchChatMeta(root, staleMeta.chatId, {
      subtasks: [oldEdge, newEdge],
      configRev: 12,
      updatedAt: '2026-12-03T06:01:00.000Z',
    })

    const state = reconstructChat(staleMeta, [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { role: 'user', text: 'hello', at: '2026-12-03T06:00:00.000Z' },
        },
      },
    ])
    const compacted = await compactChatLog(root, staleMeta, state)
    expect(compacted.baseSeq).toBe(1)
    expect(compacted.subtasks?.map(s => s.linkId)).toEqual(['sub_old0000001', 'sub_new0000002'])

    const onDisk = await readChatMeta(root, staleMeta.chatId)
    expect(onDisk?.baseSeq).toBe(1)
    expect(onDisk?.subtasks?.map(s => s.linkId)).toEqual(['sub_old0000001', 'sub_new0000002'])
    expect(onDisk?.configRev).toBe(12)
  })

  it('withChatMetaLock 支持同链可重入，并发 patch + persistHostChatMeta 零丢更新且不残留锁文件', async () => {
    const root = await makeRoot()
    const initial = baseMeta()
    await writeChatMeta(root, initial)

    // 同链可重入不死锁
    const nested = await withChatMetaLock(root, initial.chatId, async () => {
      const current = (await readChatMeta(root, initial.chatId))!
      return patchChatMeta(root, current.chatId, {
        configRev: 7,
        updatedAt: '2026-12-03T06:10:00.000Z',
      })
    })
    expect(nested?.configRev).toBe(7)

    // 10 个并发 Broker 侧 subtask 追加 + 10 个并发 Host 侧 persist 交错执行
    const hostStale = { ...initial }
    await Promise.all([
      ...Array.from({ length: 10 }, (_, idx) =>
        withChatMetaLock(root, initial.chatId, async () => {
          const cur = (await readChatMeta(root, initial.chatId))!
          const next = [
            ...(cur.subtasks ?? []),
            makeSubtaskEdge(`sub_c_${idx}`, `child000000${idx}`),
          ]
          await patchChatMeta(root, initial.chatId, {
            subtasks: next,
            updatedAt: new Date(Date.parse('2026-12-03T06:11:00.000Z') + idx * 10).toISOString(),
          })
        }),
      ),
      ...Array.from({ length: 10 }, (_, idx) =>
        persistHostChatMeta(root, {
          ...hostStale,
          resumeId: `resume-${idx}`,
          updatedAt: '2026-12-03T06:10:30.000Z',
        }),
      ),
    ])

    const finalMeta = await readChatMeta(root, initial.chatId)
    expect(finalMeta?.subtasks).toHaveLength(10)
    expect(finalMeta?.resumeId).toMatch(/^resume-\d$/)
    expect(finalMeta?.configRev).toBe(7)

    const entries = await readdir(chatPaths(root, initial.chatId).dir)
    expect(entries.filter(name => name.endsWith('.lock') || name.includes('.tmp-'))).toEqual([])
  })

  it('能够自动回收已退出进程残留的陈旧 meta.json.lock 与超时 mtime 锁文件', async () => {
    const root = await makeRoot()
    const initial = baseMeta()
    await ensureChatDir(root, initial.chatId)
    await writeChatMeta(root, initial)

    const lockPath = `${chatPaths(root, initial.chatId).metaPath}.lock`

    // 1. 死亡 PID 残留锁立即回收
    await writeFile(lockPath, JSON.stringify({ pid: 999_999, createdAt: Date.now() }), 'utf8')
    const afterDeadPid = await patchChatMeta(root, initial.chatId, {
      configRev: 3,
      updatedAt: '2026-12-03T06:20:00.000Z',
    })
    expect(afterDeadPid?.configRev).toBe(3)

    // 2. 空内容但超过 15s 的陈旧锁文件回收
    await writeFile(lockPath, '', 'utf8')
    const oldTime = new Date(Date.now() - 30_000)
    await utimes(lockPath, oldTime, oldTime)
    const afterStaleMtime = await patchChatMeta(root, initial.chatId, {
      configRev: 4,
      updatedAt: '2026-12-03T06:21:00.000Z',
    })
    expect(afterStaleMtime?.configRev).toBe(4)

    // 3. 确认即使目录不存在也会先创建再加锁
    const brandNew = baseMeta({ chatId: 'brandnew0001' })
    await mkdir(join(root, 'state', 'chats'), { recursive: true })
    await writeChatMeta(root, brandNew)
    expect((await readChatMeta(root, brandNew.chatId))?.chatId).toBe('brandnew0001')
  })
})
