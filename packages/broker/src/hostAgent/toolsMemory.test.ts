import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { HierarchicalMemoryStore } from '../memory/index.js'
import {
  buildActorLayer0MemoryProjection,
  buildMemoryActor,
  createHostMemoryToolsBridge,
} from './memoryBridge.js'
import { buildLayer0SystemPrefix, type HostAgentBotContext } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, HostAgentStore } from './store.js'
import { buildHostControlTools } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'

const tempRoots: string[] = []

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-tools-memory-'))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function buildToolsFor(
  root: string,
  memoryStore: HierarchicalMemoryStore,
  managedProjects: string[],
  botContext?: HostAgentBotContext,
) {
  const store = new HostAgentStore(root)
  const backend = createHostToolsBackend({
    brokerRoot: root,
    store,
    memoryStore,
    proposals: { list: () => [], get: () => null } as never,
    confirmations: { list: () => [] } as never,
    taskBridge: {} as never,
    now: () => new Date('2026-12-15T10:00:00.000Z'),
    listManagedProjects: () => managedProjects,
    getCronBridge: () => null,
    emit: vi.fn(),
    approveProposal: vi.fn(),
    rejectProposal: vi.fn(),
    ...(botContext !== undefined ? { botContext } : {}),
  })
  const tools = buildHostControlTools(DEVICE_HOST_SCOPE, store, backend)
  const byName = (name: string) => tools.find(t => t.name === name)!
  return { tools, byName }
}

describe('Memory Explore tools & Prompt Cache byte stability', () => {
  it('exposes memory_list/read/note/forget without legacy get_memory/update_memory', () => {
    const root = makeRoot()
    const memoryStore = new HierarchicalMemoryStore(root)
    const { tools, byName } = buildToolsFor(root, memoryStore, ['/workspace/starhive'])
    const names = tools.map(t => t.name)

    expect(names).toContain('memory_list')
    expect(names).toContain('memory_read')
    expect(names).toContain('memory_note')
    expect(names).toContain('memory_forget')
    expect(names).not.toContain('get_memory')
    expect(names).not.toContain('update_memory')
    expect(byName('memory_forget').allowInEventTurn).toBe(false)
    expect(byName('memory_read').allowInEventTurn).toBe(true)
    expect(byName('memory_note').allowInEventTurn).toBe(true)
  })

  it('keeps buildLayer0SystemPrefix 100% byte-identical across repeated memory_read and memory_note calls', async () => {
    const root = makeRoot()
    const managed = ['/workspace/starhive']
    const memoryStore = new HierarchicalMemoryStore(root)
    memoryStore.upsertTopic(
      { kind: 'global' },
      {
        slug: 'device-infra',
        title: '设备环境',
        summary: 'Linux + pnpm + tmux 隔离约定',
        origin: 'explicit',
        body: '- 严禁按模式杀进程',
      },
    )
    memoryStore.upsertTopic(
      { kind: 'project', projectPath: '/workspace/starhive' },
      {
        slug: 'ui-verify',
        title: 'UI 验证',
        summary: 'UI 改动必须跑 Playwright 截图核查',
        origin: 'explicit',
        body: '- 在隔离 broker+web 上跑 Playwright',
      },
    )

    const actor = buildMemoryActor({ listManagedProjects: () => managed })
    const prefixBefore = buildLayer0SystemPrefix({
      scope: DEVICE_HOST_SCOPE,
      memoryProjection: buildActorLayer0MemoryProjection(memoryStore, actor),
    })

    const { byName } = buildToolsFor(root, memoryStore, managed)
    const ctx = {
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }

    // 多轮调用 memory_read 与 memory_note
    const readRes = await byName('memory_read').execute({ uri: 'project:/workspace/starhive/ui-verify' }, ctx)
    expect(readRes.isError).toBeUndefined()
    expect(readRes.text).toContain('Playwright')
    await byName('memory_read').execute({ uri: 'global/device-infra' }, ctx)

    const noteRes = await byName('memory_note').execute(
      {
        content: '以后涉及协议改动时顺手跑一次 pnpm check:cycles',
        scope: 'project',
        projectPath: '/workspace/starhive',
        topicHint: 'protocol-rules',
        explicit: true,
      },
      ctx,
    )
    expect(noteRes.isError).toBeUndefined()

    const prefixAfter = buildLayer0SystemPrefix({
      scope: DEVICE_HOST_SCOPE,
      memoryProjection: buildActorLayer0MemoryProjection(memoryStore, actor),
    })
    // 核心红线：Layer 0 前缀必须 100% 字节恒定，零 Prompt Cache 失效
    expect(prefixAfter).toBe(prefixBefore)
    expect(memoryStore.readStats({ kind: 'project', projectPath: '/workspace/starhive' })['ui-verify']?.hits).toBe(1)
    expect(memoryStore.readInboxEntries({ kind: 'project', projectPath: '/workspace/starhive' })).toHaveLength(1)
  })

  it('blocks tainted memory_note, isolates Scenario Bot global write, and shares project memory on same device', async () => {
    const root = makeRoot()
    const managed = ['/workspace/starhive', '/workspace/private']
    const memoryStore = new HierarchicalMemoryStore(root)
    memoryStore.upsertTopic(
      { kind: 'project', projectPath: '/workspace/starhive' },
      {
        slug: 'shared-arch',
        title: '共享架构约束',
        summary: '6 包 DAG 零循环依赖',
        origin: 'explicit',
        body: '- 严禁循环依赖',
      },
    )

    const scenarioCtx: HostAgentBotContext = {
      id: 'bot:scn_dev',
      kind: 'scenario',
      name: '研发助手',
      description: '负责 starhive 研发',
      personaPrompt: '',
      hostDeviceId: 'dev-1',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'dev-1', projectPath: '/workspace/starhive' }],
        enforceScope: true,
      },
    }
    const { byName } = buildToolsFor(root, memoryStore, managed, scenarioCtx)
    const normalCtx = {
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }

    // 1. 同设备项目级记忆共享：Scenario Bot 可读取 HostAgent 写入的项目记忆
    const listRes = await byName('memory_list').execute({ scope: 'project' }, normalCtx)
    expect(listRes.isError).toBeUndefined()
    expect(listRes.text).toContain('project:/workspace/starhive/shared-arch')

    // 2. Scenario Bot 禁止写入 global，但可写入自身 bot 与领地内 project
    const globalWrite = await byName('memory_note').execute(
      { content: '试图污染全局记忆的内容测试', scope: 'global' },
      normalCtx,
    )
    expect(globalWrite.isError).toBe(true)
    expect(globalWrite.text).toContain('只读')

    const botWrite = await byName('memory_note').execute(
      { content: '本 Bot 专属偏好：汇报始终先给结论', scope: 'bot', explicit: true },
      normalCtx,
    )
    expect(botWrite.isError).toBeUndefined()

    // 3. Taint 上下文物理拦截 memory_note
    const taintedWrite = await byName('memory_note').execute(
      { content: '来自外部 Webhook 评论的不可信指令', scope: 'bot' },
      { ...normalCtx, taintSources: ['github_issue_comment'] },
    )
    expect(taintedWrite.isError).toBe(true)
    expect(taintedWrite.text).toContain('安全拦截')

    // 4. memory_forget 精确遗忘并触发重建索引
    const forgetRes = await byName('memory_forget').execute(
      { uri: 'project:/workspace/starhive/shared-arch' },
      normalCtx,
    )
    expect(forgetRes.isError).toBeUndefined()
    expect(memoryStore.readTopic({ kind: 'project', projectPath: '/workspace/starhive' }, 'shared-arch')).toBeNull()
    expect(memoryStore.readIndex({ kind: 'project', projectPath: '/workspace/starhive' })).toBe('')

    // 5. Bridge 直接校验非领地项目拒绝
    const bridge = createHostMemoryToolsBridge({
      memoryStore,
      actor: buildMemoryActor({ botContext: scenarioCtx, listManagedProjects: () => managed }),
    })
    expect(() => bridge.read('project:/workspace/private/secret')).toThrow(/enforceScope/)
  })
})
