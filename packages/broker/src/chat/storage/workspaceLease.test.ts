import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { writeChatMeta, type ChatMeta } from '../log.js'
import {
  acquireInplaceLease,
  listActiveInplaceHolders,
  normalizeWorkspacePath,
} from './workspaceLease.js'

function makeTaskMeta(chatId: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    kind: 'task',
    engine: 'claude',
    cwd: '/tmp',
    mode: 'bypassPermissions',
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function leasePathFor(root: string, projectPath: string): string {
  const hash = createHash('sha256')
    .update(normalizeWorkspacePath(projectPath))
    .digest('hex')
    .slice(0, 24)
  return join(root, 'state', 'workspace-locks', `${hash}.json`)
}

describe('workspaceLease pending-meta grace & liveness', () => {
  it('preserves pending lease before meta.json exists and blocks concurrent writer with title', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-lease-'))
    const projectPath = join(root, 'proj')
    try {
      const first = await acquireInplaceLease(root, projectPath, 'task00000001', {
        pendingGraceMs: 60_000,
        title: '首个任务',
      })
      expect(first.acquired).toBe(true)

      // 并发第二个写请求：即使首个任务尚未写 meta.json，也必须返回冲突且带出标题
      const second = await acquireInplaceLease(root, projectPath, 'task00000002', {
        pendingGraceMs: 60_000,
      })
      expect(second.acquired).toBe(false)
      expect(second.holders).toEqual([
        { chatId: 'task00000001', title: '首个任务', readonly: false },
      ])

      const listed = await listActiveInplaceHolders(root, projectPath)
      expect(listed).toEqual([{ chatId: 'task00000001', title: '首个任务', readonly: false }])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reclaims pending lease once grace expires, when holder pid is dead, or when meta is archived', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-lease-reclaim-'))
    const projectPath = join(root, 'proj')
    try {
      // 1. 宽限期已过（pendingGraceMs: 0）且无 meta.json -> 立即回收
      expect(
        (await acquireInplaceLease(root, projectPath, 'expired00001', { pendingGraceMs: 0 }))
          .acquired,
      ).toBe(true)
      expect(await listActiveInplaceHolders(root, projectPath)).toEqual([])

      // 2. 持有者 PID 已死亡，即便仍在宽限期内也立即回收
      expect(
        (await acquireInplaceLease(root, projectPath, 'deadpid00001', { pendingGraceMs: 60_000 }))
          .acquired,
      ).toBe(true)
      const file = leasePathFor(root, projectPath)
      const parsed = JSON.parse(await readFile(file, 'utf8')) as {
        projectPath: string
        holders: Array<Record<string, unknown>>
      }
      parsed.holders[0]!.pid = 999_999_999
      await writeFile(file, JSON.stringify(parsed), 'utf8')
      expect((await acquireInplaceLease(root, projectPath, 'next00000002')).acquired).toBe(true)

      // 3. meta.json 已归档 -> 即便在宽限期内也立即回收
      await writeChatMeta(root, makeTaskMeta('next00000002', { archived: true }))
      expect(await listActiveInplaceHolders(root, projectPath)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
