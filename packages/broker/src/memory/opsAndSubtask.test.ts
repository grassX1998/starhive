import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MEMORY_INDEX_MAX_BYTES } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { composeAgyInstructions } from '../chat/adapters/agy/helpers.js'
import { resolveTaskAppendPrompt } from '../chat/adapters/shared/prompt.js'
import type { ChatMeta } from '../chat/log.js'
import { createTaskRuntimePatchResolver } from '../rpc/taskRuntimePatch.js'
import {
  HierarchicalMemoryStore,
  clearMemoryScopeForOps,
  deleteMemoryTopicForOps,
  inspectMemoryScopes,
  listTrashedTopics,
  readMemoryTopicForOps,
} from './index.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-mem-ops-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('memory ops helpers (inspect / read / delete / clear)', () => {
  it('inspects global, project and bot scopes, reads topic without mutating hits, deletes to trash and clears scope', () => {
    const root = makeTempRoot()
    const store = new HierarchicalMemoryStore(root, { now: () => new Date('2026-12-15T10:00:00Z') })
    const projectPath = '/workspace/starhive'

    store.writeCoreRules({ kind: 'global' }, ['回复统一使用中文'])
    store.upsertTopic({ kind: 'global' }, {
      slug: 'ui-verify',
      title: 'UI Playwright 验证',
      summary: 'UI 改动必须在隔离环境跑 Playwright',
      origin: 'explicit',
      body: '- 严禁仅凭单测判定 UI 完成',
    })
    store.upsertTopic({ kind: 'project', projectPath }, {
      slug: 'architecture',
      title: '架构分层',
      summary: '严格 6 包 DAG 与单文件 650 行上限',
      origin: 'inferred',
      body: '- protocol -> broker/web-server/web',
    })
    store.appendInboxNote({ kind: 'project', projectPath }, {
      content: '新发现：pnpm verify 需包含 eval:skills',
      explicit: true,
    })
    store.upsertTopic({ kind: 'bot', botId: 'bot-ops' }, {
      slug: 'deploy-checklist',
      title: '发布检查单',
      summary: '先灰度再全量',
      origin: 'explicit',
      body: '- 核对版本号与健康检查',
    })

    const inspected = inspectMemoryScopes({
      store,
      managedProjects: [projectPath],
      activeBotIds: ['bot-ops'],
    })
    expect(inspected.scopes.map(s => s.target.kind)).toEqual(['global', 'project', 'bot'])
    expect(inspected.totalTopics).toBe(3)
    expect(inspected.totalBytes).toBeGreaterThan(0)

    // 运维只读查看不得递增 hits（避免误续命衰减评分）
    const detail = readMemoryTopicForOps(store, { kind: 'global' }, 'ui-verify')
    expect(detail.topic?.body).toContain('严禁仅凭单测判定 UI 完成')
    expect(detail.hits).toBe(0)
    expect(store.readStats({ kind: 'global' })['ui-verify']?.hits ?? 0).toBe(0)

    // 删除单条 topic 应移入 .trash/ 并重建索引
    const deleted = deleteMemoryTopicForOps(store, { kind: 'global' }, 'ui-verify')
    expect(deleted.deleted).toBe(true)
    expect(store.listTopics({ kind: 'global' })).toHaveLength(0)
    expect(listTrashedTopics(root, { kind: 'global' }).some(t => t.slug === 'ui-verify')).toBe(true)

    // 重置项目作用域应移出所有 topic、清空 inbox 与索引
    const cleared = clearMemoryScopeForOps(store, { kind: 'project', projectPath })
    expect(cleared.clearedTopics).toBe(1)
    expect(cleared.clearedInboxFiles).toBe(1)
    expect(store.listTopics({ kind: 'project', projectPath })).toHaveLength(0)
    expect(store.readInboxEntries({ kind: 'project', projectPath })).toHaveLength(0)
    expect(store.readIndex({ kind: 'project', projectPath })).toBe('')
  })
})

describe('Task / Subtask project INDEX.md read-only injection', () => {
  it('injects clamped project INDEX.md for task/subtask sessions while skipping plain sessions', async () => {
    const root = makeTempRoot()
    const store = new HierarchicalMemoryStore(root, { now: () => new Date('2026-12-15T10:00:00Z') })
    const projectPath = '/workspace/starhive'
    store.upsertTopic({ kind: 'project', projectPath }, {
      slug: 'build-rules',
      title: '构建规范',
      summary: '提交前必须运行 pnpm verify',
      origin: 'explicit',
      body: '- 零循环依赖',
    })

    const resolver = createTaskRuntimePatchResolver({
      scm: null,
      taskBridge: null,
      readProjectMemoryIndex: p => store.readIndex({ kind: 'project', projectPath: p }),
    })

    const subtaskMeta: ChatMeta = {
      chatId: 'chat-sub-1',
      engine: 'claude',
      cwd: '/tmp/wt-sub-1',
      projectPath,
      mode: 'default',
      kind: 'task',
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      taskIntent: 'explore',
      workspace: { mode: 'inplace', rootPath: projectPath, vcsKind: 'git-remote', readonly: true },
      parentTask: {
        linkId: 'link-1',
        parent: { nodeId: 'dev-1', chatId: 'chat-parent-1', projectPath },
        ancestors: [{ nodeId: 'dev-1', chatId: 'chat-parent-1', projectPath }],
        depth: 1,
        relation: 'subtask',
        goal: 'inspect architecture',
        idempotencyKey: 'idem-1',
        createdAt: '2026-12-15T10:00:00Z',
      },
      createdAt: '2026-12-15T10:00:00Z',
      updatedAt: '2026-12-15T10:00:00Z',
    }
    const patch1 = await resolver(subtaskMeta)
    const patch2 = await resolver(subtaskMeta)
    expect(patch1?.taskProjectMemoryIndex).toBeTruthy()
    expect(patch1?.taskProjectMemoryIndex).toBe(patch2?.taskProjectMemoryIndex)
    expect(Buffer.byteLength(patch1!.taskProjectMemoryIndex!, 'utf8')).toBeLessThanOrEqual(
      MEMORY_INDEX_MAX_BYTES.project,
    )

    const appended = resolveTaskAppendPrompt({
      env: patch1!.env,
      taskProjectMemoryIndex: patch1!.taskProjectMemoryIndex,
    })
    expect(appended).toContain('## 项目长期记忆索引（只读参考）')
    expect(appended).toContain('build-rules')

    const agyPrompt = composeAgyInstructions(
      undefined,
      undefined,
      patch1!.env,
      undefined,
      patch1!.taskProjectMemoryIndex,
    )
    expect(agyPrompt).toContain('## 项目长期记忆索引（只读参考）')

    // 超长索引严格按 UTF-8 1024 字节截断
    const hugeResolver = createTaskRuntimePatchResolver({
      scm: null,
      taskBridge: null,
      readProjectMemoryIndex: () => '中'.repeat(600),
    })
    const hugePatch = await hugeResolver(subtaskMeta)
    expect(Buffer.byteLength(hugePatch!.taskProjectMemoryIndex!, 'utf8')).toBeLessThanOrEqual(
      MEMORY_INDEX_MAX_BYTES.project,
    )

    // 普通非 Task 会话不注入
    const plainMeta: ChatMeta = {
      chatId: 'chat-plain',
      engine: 'claude',
      cwd: projectPath,
      mode: 'default',
      kind: 'session',
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      createdAt: '2026-12-15T10:00:00Z',
      updatedAt: '2026-12-15T10:00:00Z',
    }
    expect(await resolver(plainMeta)).toBeNull()
  })
})
