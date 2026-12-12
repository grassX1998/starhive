import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { ChatStreamEvent } from '@starhive/protocol'

import { silentLogger } from '../../log.js'
import {
  acquireHostLock,
  hostLockPath,
  isHostLockAlive,
  readHostLock,
  removeHostLock,
} from '../host/snapshotAndLog.js'
import {
  appendChatEvent,
  chatPaths,
  ensureChatDir,
  readChatLog,
  readChatMeta,
  writeChatMeta,
  type ChatMeta,
} from '../log.js'
import {
  recoverAfterHostDeathInternal,
  type HostRuntimeDeliveryDeps,
} from '../managerParts/hostRuntimeDelivery.js'
import { createChatRuntime } from '../managerParts/replay.js'
import { acquireMetaFileLock } from './meta-store.js'
import {
  acquireInplaceLease,
  listActiveInplaceHolders,
  withLeaseFileLock,
} from './workspaceLease.js'

const CHAT_ID = 'feed01234567'

function makeMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: CHAT_ID,
    engine: 'claude',
    cwd: '/tmp',
    mode: 'bypassPermissions',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [{ instance: 'inst0001', startedAt: '2026-12-09T00:00:00.000Z' }],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

async function newRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'starhive-chat-safety-'))
}

describe('Batch 2: readChatLog 只读安全、跨进程文件锁与 host 恢复竞态', () => {
  it('尾部半行并发读取：默认 readChatLog 不修改磁盘且不抹除后续补全写入；repair: true 原子修复', async () => {
    const root = await newRoot()
    try {
      const paths = await ensureChatDir(root, CHAT_ID)
      const msg1: ChatStreamEvent = {
        type: 'message',
        message: { role: 'user', text: 'first', at: '2026-12-09T00:00:01.000Z' },
      }
      await appendChatEvent(root, CHAT_ID, 1, msg1)
      const validPrefix = await readFile(paths.eventsPath, 'utf8')
      const msg2Line = `${JSON.stringify({
        seq: 2,
        event: {
          type: 'message',
          message: { role: 'assistant', text: 'second', at: '2026-12-09T00:00:02.000Z' },
        },
      })}\n`
      const halfLine = msg2Line.slice(0, 24)
      const remainingHalf = msg2Line.slice(24)

      // 模拟 agent-host 正在写入半行（尚未完整落盘）。
      await writeFile(paths.eventsPath, validPrefix + halfLine, { mode: 0o600 })

      // Broker 只读路径并发调用 readChatLog（默认 repair: false）。
      const readOnly = await readChatLog(root, CHAT_ID)
      expect(readOnly.truncated).toBe(true)
      expect(readOnly.lastSeq).toBe(1)
      expect(readOnly.events).toHaveLength(1)
      expect(await readFile(paths.eventsPath, 'utf8')).toBe(validPrefix + halfLine)
      const dirFilesAfterReadOnly = await readdir(paths.dir)
      expect(dirFilesAfterReadOnly.some(name => name.includes('.corrupt-'))).toBe(false)
      expect(dirFilesAfterReadOnly.some(name => name.includes('.repair-'))).toBe(false)

      // 模拟 agent-host 将半行剩余字节写完：因为只读路径未覆写，seq=2 完整可读。
      await writeFile(paths.eventsPath, validPrefix + halfLine + remainingHalf, { mode: 0o600 })
      const afterComplete = await readChatLog(root, CHAT_ID)
      expect(afterComplete.truncated).toBe(false)
      expect(afterComplete.lastSeq).toBe(2)
      expect(afterComplete.events).toHaveLength(2)

      // 模拟崩溃残留真实坏尾：仅当传 repair: true 时执行备份 + 原子替换，不留临时文件。
      await writeFile(paths.eventsPath, `${validPrefix}${msg2Line}{"seq":3,"event":{"type":"te`, {
        mode: 0o600,
      })
      const repaired = await readChatLog(root, CHAT_ID, { repair: true })
      expect(repaired.truncated).toBe(true)
      expect(repaired.lastSeq).toBe(2)
      expect(await readFile(paths.eventsPath, 'utf8')).toBe(validPrefix + msg2Line)
      const dirFilesAfterRepair = await readdir(paths.dir)
      expect(dirFilesAfterRepair.some(name => name.startsWith('events.jsonl.corrupt-'))).toBe(true)
      expect(dirFilesAfterRepair.some(name => name.includes('.repair-'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('双并发陈旧 meta 锁竞争：原子 rename 隔离回收且不会误删新持有者锁，释放校验 ownerToken', async () => {
    const root = await newRoot()
    try {
      const paths = await ensureChatDir(root, CHAT_ID)
      const lockPath = `${paths.metaPath}.lock`
      // 写入一个已死亡 PID 的陈旧锁文件。
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 999_999_999, ownerToken: 'dead:old-token', createdAt: 1 }),
        { mode: 0o600 },
      )

      let activeHolders = 0
      let maxConcurrent = 0
      let lockFileMissingInsideCriticalSection = false

      const contender = async () => {
        const release = await acquireMetaFileLock(lockPath, { staleMs: 5_000, timeoutMs: 5_000 })
        try {
          activeHolders += 1
          maxConcurrent = Math.max(maxConcurrent, activeHolders)
          const rawBefore = await readFile(lockPath, 'utf8').catch(() => null)
          if (rawBefore === null) lockFileMissingInsideCriticalSection = true
          await new Promise(resolve => setTimeout(resolve, 25))
          const rawAfter = await readFile(lockPath, 'utf8').catch(() => null)
          if (rawAfter === null || rawAfter !== rawBefore) {
            lockFileMissingInsideCriticalSection = true
          }
        } finally {
          activeHolders -= 1
          await release()
        }
      }

      await Promise.all([contender(), contender(), contender()])
      expect(maxConcurrent).toBe(1)
      expect(lockFileMissingInsideCriticalSection).toBe(false)
      const dirFiles = await readdir(paths.dir)
      expect(dirFiles.some(name => name.includes('.stale-'))).toBe(false)

      // 验证释放锁校验 ownerToken：若锁文件已被新持有者替换，旧释放回调绝不误删新锁。
      const releaseA = await acquireMetaFileLock(lockPath, { staleMs: 5_000, timeoutMs: 5_000 })
      const foreignLockPayload = JSON.stringify({
        pid: process.pid,
        ownerToken: 'foreign-owner-token',
        createdAt: Date.now(),
      })
      await writeFile(lockPath, foreignLockPayload, { mode: 0o600 })
      await releaseA()
      expect(await readFile(lockPath, 'utf8')).toBe(foreignLockPayload)
      expect((await stat(lockPath)).isFile()).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('host.lock 原子抢占互斥，且 removeHostLock 校验 instance 归属后才删除', async () => {
    const root = await newRoot()
    try {
      await ensureChatDir(root, CHAT_ID)
      const results = await Promise.allSettled([
        acquireHostLock(root, CHAT_ID, 'instaaaa', 10_000, true),
        acquireHostLock(root, CHAT_ID, 'instbbbb', 10_000, true),
      ])
      const fulfilled = results.filter(r => r.status === 'fulfilled')
      const rejected = results.filter(r => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)

      const winner = await readHostLock(root, CHAT_ID)
      expect(winner).not.toBeNull()
      const loserInstance = winner!.instance === 'instaaaa' ? 'instbbbb' : 'instaaaa'

      // 传入不匹配的 instance：绝不能删除当前持有者的 host.lock。
      await removeHostLock(root, CHAT_ID, silentLogger, loserInstance)
      expect((await readHostLock(root, CHAT_ID))?.instance).toBe(winner!.instance)

      // 传入匹配的 instance：成功删除。
      await removeHostLock(root, CHAT_ID, silentLogger, winner!.instance)
      expect(await readHostLock(root, CHAT_ID)).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('agent-host 存活但 IPC 断开时，recoverAfterHostDeathInternal 不会并发写入冲突 seq', async () => {
    const root = await newRoot()
    try {
      const meta = makeMeta()
      await writeChatMeta(root, meta)
      await appendChatEvent(root, CHAT_ID, 1, {
        type: 'tool_call',
        id: 'tool-1',
        name: 'bash',
        status: 'running',
        summary: 'ls',
      })

      const emitted: Array<{ chatId: string; seq: number; event: ChatStreamEvent }> = []
      const makeDeps = (alive: boolean): HostRuntimeDeliveryDeps => ({
        options: {
          root,
          home: root,
          runtimeProvider: {
            resolve: vi.fn(async () => ({
              unavailable: { reason: 'no-config' as const, message: 'unused' },
            })),
          },
          launcher: {
            ensure: vi.fn(async () => undefined),
            stop: vi.fn(async () => undefined),
            isAlive: vi.fn(async () => alive),
          },
          sink: {
            sendEvent: vi.fn(() => true),
            onChatsChanged: vi.fn(),
          },
        },
        logger: silentLogger,
        now: () => new Date('2026-12-09T00:05:00.000Z'),
        sendHostMessage: () => false,
        emit: (chatId, seq, event) => emitted.push({ chatId, seq, event }),
      })

      // 场景 1：launcher.isAlive 返回 true（IPC 断开但进程存活）-> 跳过恢复。
      const runtime = createChatRuntime(CHAT_ID)
      await recoverAfterHostDeathInternal(makeDeps(true), runtime)
      expect((await readChatLog(root, CHAT_ID)).lastSeq).toBe(1)
      expect(emitted).toHaveLength(0)
      expect((await readChatMeta(root, CHAT_ID))?.hostInstances[0]?.endedAt).toBeUndefined()

      // 场景 2：launcher.isAlive 返回 false，但磁盘 host.lock 属于另一个存活进程（ppid）-> 跳过恢复。
      await writeFile(
        hostLockPath(root, CHAT_ID),
        `${JSON.stringify({
          pid: process.ppid,
          instance: 'inst0001',
          startedAt: new Date().toISOString(),
        })}\n`,
        { mode: 0o600 },
      )
      expect(await isHostLockAlive(root, CHAT_ID)).toBe(true)
      await recoverAfterHostDeathInternal(makeDeps(false), runtime)
      expect((await readChatLog(root, CHAT_ID)).lastSeq).toBe(1)
      expect(emitted).toHaveLength(0)

      // 场景 3：launcher.isAlive 返回 false 且 host.lock 属于已死亡 PID -> 正常执行恢复。
      await writeFile(
        hostLockPath(root, CHAT_ID),
        `${JSON.stringify({
          pid: 999_999_999,
          instance: 'inst0001',
          startedAt: new Date().toISOString(),
        })}\n`,
        { mode: 0o600 },
      )
      expect(await isHostLockAlive(root, CHAT_ID)).toBe(false)
      await recoverAfterHostDeathInternal(makeDeps(false), runtime)
      const afterRecovery = await readChatLog(root, CHAT_ID)
      expect(afterRecovery.lastSeq).toBe(2)
      expect(afterRecovery.events[1]?.event.type).toBe('tool_call')
      expect(emitted).toHaveLength(1)
      expect((await readChatMeta(root, CHAT_ID))?.hostInstances[0]?.endedAt).toBeDefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('workspaceLease: listActiveInplaceHolders 与 acquireInplaceLease 并发交错不丢失新租约，锁超时不删活锁', async () => {
    const root = await newRoot()
    try {
      const projectPath = join(root, 'proj')
      const deadId = 'dead00000001'
      const liveId = 'live00000002'

      // 预置一个已归档的过期租约持有者，以及一个待申请的合法 task
      await writeChatMeta(root, makeMeta({ chatId: deadId, kind: 'task', archived: true }))
      await writeChatMeta(root, makeMeta({ chatId: liveId, kind: 'task', title: 'live task' }))
      // 先以未归档状态写入 lease，再标记为 archived 模拟历史残留
      await writeChatMeta(root, makeMeta({ chatId: deadId, kind: 'task', archived: false }))
      const firstLease = await acquireInplaceLease(root, projectPath, deadId)
      expect(firstLease.acquired).toBe(true)
      await writeChatMeta(root, makeMeta({ chatId: deadId, kind: 'task', archived: true }))

      // 并发交错执行 listActiveInplaceHolders（触发过期清理）与 acquireInplaceLease（写入新租约）
      const [, acquireRes] = await Promise.all([
        listActiveInplaceHolders(root, projectPath),
        acquireInplaceLease(root, projectPath, liveId),
      ])
      expect(acquireRes.acquired).toBe(true)

      const holdersAfter = await listActiveInplaceHolders(root, projectPath)
      expect(holdersAfter.map(h => h.chatId)).toEqual([liveId])

      // withLeaseFileLock 超时返回明确错误，且禁止强制 unlink 仍存活 PID 持有的锁（即便 mtime 已过 staleMs）
      const targetPath = join(root, 'state', 'workspace-locks', 'timeout-check.json')
      const lockPath = `${targetPath}.lock`
      const alivePayload = JSON.stringify({
        pid: process.ppid,
        ownerToken: 'alive-other',
        createdAt: 1,
      })
      await withLeaseFileLock(targetPath, async () => undefined)
      await writeFile(lockPath, alivePayload, { mode: 0o600 })
      const oldDate = new Date(Date.now() - 60_000)
      await utimes(lockPath, oldDate, oldDate)

      await expect(
        withLeaseFileLock(targetPath, async () => 'should-not-run', {
          timeoutMs: 80,
          staleMs: 10,
        }),
      ).rejects.toThrow(/timed out acquiring workspace lease lock/)
      expect(await readFile(lockPath, 'utf8')).toBe(alivePayload)

      // 已死亡 PID 的陈旧锁可被正常回收
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 999_999_999, ownerToken: 'dead-holder', createdAt: 1 }),
        { mode: 0o600 },
      )
      await expect(
        withLeaseFileLock(targetPath, async () => 'reclaimed', { timeoutMs: 500, staleMs: 10 }),
      ).resolves.toBe('reclaimed')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
