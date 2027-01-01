import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HostAgentStreamEvent } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { safeBotDirName } from '../bot/uiWorkspace.js'
import { HostAgentManager } from './manager.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import {
  BOT_UI_TOOL_MAX_READ_BYTES,
  buildBotUiTools,
  createHostBotUiBridge,
  isBotUiWorkspaceDir,
} from './toolsBotUi.js'
import type { HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition, HostToolExecutionContext, LlmToolDefinition } from './types.js'

const READ_TOOL_NAMES = ['bot_ui_list', 'bot_ui_read', 'bot_ui_history'] as const
const WRITE_TOOL_NAMES = [
  'bot_ui_write_page',
  'bot_ui_manage_tabs',
  'bot_ui_delete_page',
  'bot_ui_write_data',
  'bot_ui_rollback',
  'create_bot_ui_task',
] as const

const tempDirs: string[] = []

function makeTempRoot(prefix = 'starhive-bot-ui-tools-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCtx(overrides: Partial<HostToolExecutionContext> = {}): HostToolExecutionContext {
  return {
    hostId: DEVICE_HOST_ID,
    scope: DEVICE_HOST_SCOPE,
    origin: 'user',
    signal: new AbortController().signal,
    ...overrides,
  }
}

function makeFakeTaskBridge() {
  const createTask = vi.fn(async (input: { projectPath: string; title: string; prompt: string; workspaceMode?: string; recyclePolicy?: string }) => ({
    chatId: 'chat-ui-1',
    projectPath: input.projectPath,
    workspaceMode: input.workspaceMode ?? 'inplace',
  }))
  return {
    bridge: { createTask } as unknown as HostTaskBridge,
    createTask,
  }
}

function makeToolsHarness(botId: string) {
  const root = makeTempRoot()
  const events: HostAgentStreamEvent[] = []
  const fakeTask = makeFakeTaskBridge()
  const botUi = createHostBotUiBridge({
    brokerRoot: root,
    homeDir: root,
    botId,
    selfDeviceId: 'dev-self-1',
    taskBridge: fakeTask.bridge,
    publishBotEvent: ev => events.push(ev),
    now: () => new Date('2026-12-16T12:00:00.000Z'),
  })
  const backend = { botUi } as unknown as HostToolsBackend
  const tools = buildBotUiTools(backend)
  const byName = new Map<string, HostToolDefinition>(tools.map(t => [t.name, t]))
  const tool = (name: string): HostToolDefinition => {
    const found = byName.get(name)
    if (!found) throw new Error(`missing tool ${name}`)
    return found
  }
  return { root, botUi, events, fakeTask, tools, tool }
}

function makeManagerHarness(options: {
  botContext?: { id: string; kind: 'starhive' | 'scenario'; name: string; description: string; personaPrompt: string; hostDeviceId: string }
  hostBotId?: string
}) {
  const root = makeTempRoot('starhive-bot-ui-mgr-')
  const capturedToolSchemas: Array<{ origin: string; tools: readonly LlmToolDefinition[] }> = []
  const emittedEvents: HostAgentStreamEvent[] = []

  const manager = new HostAgentManager({
    brokerRoot: root,
    homeDir: root,
    hostname: 'test-host',
    getChat: () => null,
    listManagedProjects: () => [],
    listLlmModels: () => [],
    resolveLlmRoute: () => ({
      ok: true,
      route: {
        providerId: 'mock',
        providerName: 'Mock Provider',
        model: 'mock-1',
        protocol: 'anthropic-messages',
        endpointUrl: 'http://127.0.0.1:1/v1/messages',
        apiKey: 'test-key',
        contextWindow: 128_000,
      },
    }),
    publishEvent: body => {
      emittedEvents.push(body.event)
      return true
    },
    ...(options.botContext !== undefined ? { botContext: options.botContext } : {}),
    ...(options.hostBotId !== undefined ? { hostBotId: options.hostBotId } : {}),
    streamImpl: async (_route, req) => {
      capturedToolSchemas.push({ origin: req.origin ?? 'unknown', tools: req.tools })
      return {
        text: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
      }
    },
  })

  return { root, manager, capturedToolSchemas, emittedEvents }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('toolsBotUi — 9 tools full lifecycle (starhive & scenario)', () => {
  it.each([
    ['starhive', 'bot:starhive'],
    ['scenario', 'bot:scenario-ops'],
  ])('supports full read/write/manage/data/history/rollback/delete/task lifecycle for %s (%s)', async (_label, botId) => {
    const { root, botUi, events, fakeTask, tool } = makeToolsHarness(botId)
    const ctx = makeCtx()

    // 1. bot_ui_list (empty initially)
    const emptyList = await tool('bot_ui_list').execute({}, ctx)
    expect(emptyList.isError).toBeUndefined()
    expect(JSON.parse(emptyList.text).pages).toEqual([])

    // 2. bot_ui_write_page -> writes files + manifest + Git commit + ui_pages_changed
    const writeV1 = await tool('bot_ui_write_page').execute(
      {
        pageId: 'metrics',
        title: '指标看板',
        icon: '📊',
        order: 1,
        pinned: true,
        badgeDataKey: 'stats.json',
        dataSubscriptions: ['stats.json'],
        files: {
          'index.html': '<!doctype html><html><body><h1>v1</h1></body></html>',
          'app.js': 'console.log("v1")',
        },
        message: 'feat(ui): create metrics v1',
      },
      ctx,
    )
    expect(writeV1.isError).toBeUndefined()
    const v1Data = JSON.parse(writeV1.text)
    expect(v1Data.pageId).toBe('metrics')
    expect(v1Data.commit).toMatch(/^[0-9a-f]{7,40}$/)
    expect(events.at(-1)).toEqual({
      type: 'ui_pages_changed',
      rev: v1Data.commit,
      changedPageIds: ['metrics'],
    })

    // 3. bot_ui_read -> reads ui/pages.json and ui/metrics/index.html
    const readHtml = await tool('bot_ui_read').execute({ path: 'ui/metrics/index.html' }, ctx)
    expect(readHtml.isError).toBeUndefined()
    expect(JSON.parse(readHtml.text).content).toContain('<h1>v1</h1>')

    // 4. bot_ui_write_data -> writes data/stats.json + Git commit + ui_data_changed
    const writeData = await tool('bot_ui_write_data').execute(
      { key: 'data/stats.json', content: JSON.stringify({ count: 7 }) },
      ctx,
    )
    expect(writeData.isError).toBeUndefined()
    expect(JSON.parse(writeData.text).key).toBe('stats.json')
    expect(events.at(-1)).toEqual({
      type: 'ui_data_changed',
      keys: ['stats.json'],
      at: '2026-12-16T12:00:00.000Z',
    })

    // 5. bot_ui_manage_tabs -> updates title/order/pinned
    const manageRes = await tool('bot_ui_manage_tabs').execute(
      { updates: [{ id: 'metrics', title: '实时指标', order: 0, pinned: false }] },
      ctx,
    )
    expect(manageRes.isError).toBeUndefined()
    const managed = JSON.parse(manageRes.text)
    expect(managed.pages[0].title).toBe('实时指标')
    expect(managed.pages[0].pinned).toBe(false)

    // 6. Write v2 then bot_ui_history + bot_ui_rollback back to v1
    const writeV2 = await tool('bot_ui_write_page').execute(
      {
        pageId: 'metrics',
        files: { 'index.html': '<!doctype html><html><body><h1>v2-broken</h1></body></html>' },
      },
      ctx,
    )
    expect(writeV2.isError).toBeUndefined()

    const histRes = await tool('bot_ui_history').execute({}, ctx)
    expect(histRes.isError).toBeUndefined()
    const hist = JSON.parse(histRes.text)
    expect(hist.entries.length).toBeGreaterThanOrEqual(3)
    expect(hist.entries.length).toBeLessThanOrEqual(10)

    const rollbackRes = await tool('bot_ui_rollback').execute({ commit: v1Data.commit }, ctx)
    expect(rollbackRes.isError).toBeUndefined()
    expect(events.at(-1)).toEqual({
      type: 'ui_pages_changed',
      rev: JSON.parse(rollbackRes.text).rev,
    })

    const readAfterRollback = await tool('bot_ui_read').execute({ path: 'ui/metrics/index.html' }, ctx)
    expect(JSON.parse(readAfterRollback.text).content).toContain('<h1>v1</h1>')

    // 7. create_bot_ui_task -> dispatches Coding Agent in <brokerRoot>/bot-workspaces/<safeBotId>
    const taskRes = await tool('create_bot_ui_task').execute(
      { title: '优化指标页', prompt: '补充折线图与筛选器', engine: 'codex' },
      ctx,
    )
    expect(taskRes.isError).toBeUndefined()
    expect(fakeTask.createTask).toHaveBeenCalledTimes(1)
    const expectedWsDir = join(root, 'bot-workspaces', safeBotDirName(botId))
    expect(fakeTask.createTask.mock.calls[0]?.[0]?.projectPath).toBe(expectedWsDir)
    expect(fakeTask.createTask.mock.calls[0]?.[0]?.recyclePolicy).toBe('on_idle_grace')
    expect(isBotUiWorkspaceDir(root, expectedWsDir)).toBe(true)
    expect(botUi.workspaceDir).toBe(expectedWsDir)

    // 8. bot_ui_delete_page -> deletes metrics page
    const delRes = await tool('bot_ui_delete_page').execute({ pageId: 'metrics' }, ctx)
    expect(delRes.isError).toBeUndefined()
    expect(JSON.parse(delRes.text).deleted).toBe(true)
    const afterDelList = await tool('bot_ui_list').execute({}, ctx)
    expect(JSON.parse(afterDelList.text).pages).toEqual([])
  })

  it('preserves and passes through kind and proxyTargets across bot_ui_write_page and bot_ui_manage_tabs', async () => {
    const { tool } = makeToolsHarness('bot:starhive')
    const ctx = makeCtx()

    // 1. bot_ui_write_page 写入携带 kind 与 proxyTargets 的页面
    const created = await tool('bot_ui_write_page').execute(
      {
        pageId: 'proxy-dash',
        title: 'DSH 面板',
        kind: 'proxy-embed',
        proxyTargets: ['dsh-local', 'grafana'],
        order: 2,
        files: { 'index.html': '<!doctype html><html><body>stub</body></html>' },
      },
      ctx,
    )
    expect(created.isError).toBeUndefined()
    expect(JSON.parse(created.text).page).toMatchObject({
      id: 'proxy-dash',
      kind: 'proxy-embed',
      proxyTargets: ['dsh-local', 'grafana'],
    })

    // 2. 再次 bot_ui_write_page 仅更新文件/标题时，不得抹除既有 kind 与 proxyTargets
    const updatedFiles = await tool('bot_ui_write_page').execute(
      {
        pageId: 'proxy-dash',
        title: 'DSH 实时面板',
        files: { 'index.html': '<!doctype html><html><body>v2</body></html>' },
      },
      ctx,
    )
    expect(updatedFiles.isError).toBeUndefined()
    expect(JSON.parse(updatedFiles.text).page).toMatchObject({
      id: 'proxy-dash',
      title: 'DSH 实时面板',
      kind: 'proxy-embed',
      proxyTargets: ['dsh-local', 'grafana'],
    })

    // 3. bot_ui_manage_tabs (pages 模式) 重排/改标题且未显式传 kind/proxyTargets 时保留原值
    const reordered = await tool('bot_ui_manage_tabs').execute(
      {
        pages: [{ id: 'proxy-dash', title: 'DSH 置顶', entry: 'index.html', order: 0, pinned: true }],
      },
      ctx,
    )
    expect(reordered.isError).toBeUndefined()
    expect(JSON.parse(reordered.text).pages[0]).toMatchObject({
      id: 'proxy-dash',
      title: 'DSH 置顶',
      order: 0,
      pinned: true,
      kind: 'proxy-embed',
      proxyTargets: ['dsh-local', 'grafana'],
    })

    // 4. bot_ui_manage_tabs (updates 模式) 支持局部更新与显式清除 proxyTargets/kind
    const patched = await tool('bot_ui_manage_tabs').execute(
      {
        updates: [{ id: 'proxy-dash', title: 'DSH 精简', proxyTargets: ['dsh-local'] }],
      },
      ctx,
    )
    expect(patched.isError).toBeUndefined()
    expect(JSON.parse(patched.text).pages[0]).toMatchObject({
      id: 'proxy-dash',
      title: 'DSH 精简',
      kind: 'proxy-embed',
      proxyTargets: ['dsh-local'],
    })

    const cleared = await tool('bot_ui_manage_tabs').execute(
      {
        updates: [{ id: 'proxy-dash', kind: null, proxyTargets: null }],
      },
      ctx,
    )
    expect(cleared.isError).toBeUndefined()
    const clearedPage = JSON.parse(cleared.text).pages[0] as Record<string, unknown>
    expect(clearedPage.kind).toBeUndefined()
    expect(clearedPage.proxyTargets).toBeUndefined()
  })

  it('enforces validation boundaries: overview forbidden, read 256 KiB, data whitelist & 1 MiB, history max 30', async () => {
    const { botUi, tool } = makeToolsHarness('bot:starhive')
    const ctx = makeCtx()

    // Reserved "overview" forbidden on write/manage/delete
    const writeOverview = await tool('bot_ui_write_page').execute(
      { pageId: 'overview', files: { 'index.html': '<h1>bad</h1>' } },
      ctx,
    )
    expect(writeOverview.isError).toBe(true)
    expect(writeOverview.text).toContain('overview')

    const delOverview = await tool('bot_ui_delete_page').execute({ pageId: 'overview' }, ctx)
    expect(delOverview.isError).toBe(true)
    expect(delOverview.text).toContain('overview')

    const manageOverview = await tool('bot_ui_manage_tabs').execute(
      { pages: [{ id: 'overview', title: 'X', entry: 'index.html', order: 0 }] },
      ctx,
    )
    expect(manageOverview.isError).toBe(true)

    // Data extension whitelist & 1 MiB cap & invalid JSON
    const badExt = await tool('bot_ui_write_data').execute({ key: 'script.js', content: 'alert(1)' }, ctx)
    expect(badExt.isError).toBe(true)

    const badJson = await tool('bot_ui_write_data').execute({ key: 'broken.json', content: '{invalid' }, ctx)
    expect(badJson.isError).toBe(true)

    const hugeData = await tool('bot_ui_write_data').execute(
      { key: 'huge.txt', content: 'a'.repeat(1024 * 1024 + 1) },
      ctx,
    )
    expect(hugeData.isError).toBe(true)

    // bot_ui_read: 256 KiB cap & path traversal blocked
    await tool('bot_ui_write_data').execute({ key: 'ok.txt', content: 'hello' }, ctx)
    writeFileSync(join(botUi.workspaceDir, 'data', 'big.txt'), 'x'.repeat(BOT_UI_TOOL_MAX_READ_BYTES + 1), 'utf8')
    const readBig = await tool('bot_ui_read').execute({ path: 'data/big.txt' }, ctx)
    expect(readBig.isError).toBe(true)
    expect(readBig.text).toContain('256 KiB')

    const readTraversal = await tool('bot_ui_read').execute({ path: '../state/secret.json' }, ctx)
    expect(readTraversal.isError).toBe(true)

    // bot_ui_history clamps limit <= 30
    const histClamped = await tool('bot_ui_history').execute({ limit: 999 }, ctx)
    expect(histClamped.isError).toBeUndefined()
    expect(JSON.parse(histClamped.text).entries.length).toBeLessThanOrEqual(30)
  })
})

describe('toolsBotUi — security gates & Prompt Cache byte-identical schemas', () => {
  it('sets allowInEventTurn=false on all 6 mutation tools and allowInEventTurn=true on all 3 snapshot tools', () => {
    const { tools } = makeToolsHarness('bot:starhive')
    expect(tools).toHaveLength(9)
    for (const name of READ_TOOL_NAMES) {
      const def = tools.find(t => t.name === name)
      expect(def?.resultKind).toBe('snapshot')
      expect(def?.allowInEventTurn).toBe(true)
    }
    for (const name of WRITE_TOOL_NAMES) {
      const def = tools.find(t => t.name === name)
      expect(def?.resultKind).toBe('mutation')
      expect(def?.allowInEventTurn).toBe(false)
    }
  })

  it.each(WRITE_TOOL_NAMES)(
    'rejects write tool %s in origin="event" turn (defense-in-depth)',
    async toolName => {
      const { tool } = makeToolsHarness('bot:starhive')
      const res = await tool(toolName).execute(
        {
          pageId: 'demo',
          files: { 'index.html': '<h1>x</h1>' },
          key: 'a.json',
          content: '{}',
          toLastKnownGood: true,
          title: 't',
          prompt: 'p',
          updates: [{ id: 'demo', title: 'x' }],
        },
        makeCtx({ origin: 'event' }),
      )
      expect(res.isError).toBe(true)
      expect(res.text).toContain('origin="user"')
    },
  )

  it.each(WRITE_TOOL_NAMES)(
    'rejects write tool %s when taintSources.length > 0 even in origin="user" turn',
    async toolName => {
      const { tool } = makeToolsHarness('bot:starhive')
      const res = await tool(toolName).execute(
        {
          pageId: 'demo',
          files: { 'index.html': '<h1>x</h1>' },
          key: 'a.json',
          content: '{}',
          toLastKnownGood: true,
          title: 't',
          prompt: 'p',
          updates: [{ id: 'demo', title: 'x' }],
        },
        makeCtx({ origin: 'user', taintSources: ['github_issue_comment'] }),
      )
      expect(res.isError).toBe(true)
      expect(res.text).toContain('污点')
    },
  )

  it('allows all 3 read tools in event/tainted turns', async () => {
    const { tool } = makeToolsHarness('bot:starhive')
    await tool('bot_ui_write_data').execute({ key: 'a.txt', content: 'ok' }, makeCtx())
    const taintedEventCtx = makeCtx({ origin: 'event', taintSources: ['webhook'] })
    expect((await tool('bot_ui_list').execute({}, taintedEventCtx)).isError).toBeUndefined()
    expect((await tool('bot_ui_read').execute({ path: 'data/a.txt' }, taintedEventCtx)).isError).toBeUndefined()
    expect((await tool('bot_ui_history').execute({}, taintedEventCtx)).isError).toBeUndefined()
  })

  it.each([
    [
      'starhive',
      {
        botContext: {
          id: 'bot:starhive',
          kind: 'starhive' as const,
          name: 'Starhive',
          description: 'genesis',
          personaPrompt: '',
          hostDeviceId: 'dev-1',
        },
      },
    ],
    [
      'scenario',
      {
        botContext: {
          id: 'bot:ops-1',
          kind: 'scenario' as const,
          name: 'Ops Bot',
          description: 'ops',
          personaPrompt: '',
          hostDeviceId: 'dev-1',
        },
      },
    ],
  ])(
    'injects all 9 bot_ui tools for %s HostAgentManager and keeps user/event LLM tool schemas byte-identical',
    async (_label, opts) => {
      const { manager, capturedToolSchemas } = makeManagerHarness(opts)
      try {
        await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, 'hello')
        // Trigger an event turn through publishControlEvent + flushNow
        manager.publishControlEvent({
          scope: DEVICE_HOST_SCOPE,
          source: 'cron.reported',
          summary: 'synthetic scheduled check',
          at: new Date().toISOString(),
        })
        manager.eventBus.flushNow(DEVICE_HOST_ID)
        await vi.waitFor(() => {
          expect(capturedToolSchemas.some(c => c.origin === 'event')).toBe(true)
        })

        const userCapture = capturedToolSchemas.find(c => c.origin === 'user')
        const eventCapture = capturedToolSchemas.find(c => c.origin === 'event')
        expect(userCapture).toBeDefined()
        expect(eventCapture).toBeDefined()

        const userNames = new Set(userCapture!.tools.map(t => t.name))
        for (const name of [...READ_TOOL_NAMES, ...WRITE_TOOL_NAMES]) {
          expect(userNames.has(name)).toBe(true)
        }
        // Prompt Cache invariant: byte-identical JSON serialization between user and event turns
        expect(JSON.stringify(eventCapture!.tools)).toBe(JSON.stringify(userCapture!.tools))
      } finally {
        manager.stop()
      }
    },
  )
})
