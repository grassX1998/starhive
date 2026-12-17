import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BotIdeaItem, EventTurnAutonomyMode } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BotIdeaStore } from '../bot/ideaStore.js'
import { DEVICE_HOST_SCOPE, HostAgentStore } from './store.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import {
  MAX_EVENT_IDEA_CREATES_PER_BOT_HOUR,
  MAX_EVENT_IDEA_CREATES_PER_TURN,
  createHostIdeasBridge,
  normalizeIdeaTitle,
} from './toolsIdeas.js'
import type { HostEventAutonomyBridge } from './toolsShared.js'
import type { HostToolDefinition, HostToolExecutionContext } from './types.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-tools-ideas-'))
  tempDirs.push(dir)
  return dir
}

function makeCtx(overrides: Partial<HostToolExecutionContext> = {}): HostToolExecutionContext {
  return {
    hostId: 'device:self',
    scope: DEVICE_HOST_SCOPE,
    origin: 'user',
    signal: new AbortController().signal,
    ...overrides,
  }
}

function makeFixture(opts: {
  botId?: string
  botAutonomy?: EventTurnAutonomyMode
  isRemoteDelegatedTurn?: boolean
  nowMs?: () => number
  store?: BotIdeaStore
  onIdeasChanged?: (botId: string, ideas: BotIdeaItem[], updatedAt: number) => void
} = {}) {
  const root = makeTempRoot()
  const nowMs = opts.nowMs ?? (() => 1_700_000_000_000)
  const botId = opts.botId ?? 'bot:alpha'
  const store =
    opts.store ??
    new BotIdeaStore({
      brokerRoot: root,
      now: () => new Date(nowMs()),
      ...(opts.onIdeasChanged !== undefined ? { onIdeasChanged: opts.onIdeasChanged } : {}),
    })
  const hostStore = new HostAgentStore(root)
  const eventAutonomy: HostEventAutonomyBridge = {
    getBotAutonomy: () => opts.botAutonomy ?? 'l0',
    getProjectAutonomy: async () => 'l0',
    resolveTargetNode: () => ({ isLocal: true, role: 'root' }),
    inspectTaskForEventSend: async () => ({ exists: false, isOwnedBySelfBot: false }),
    getHourlyUsedCount: () => 0,
    recordAutoAction: vi.fn(),
  }
  const createTask = vi.fn(async () => ({
    chatId: 'task-created-1',
    deviceId: 'dev-1',
    projectPath: '/repo/demo',
  }))
  const backend = {
    listManagedProjects: () => ['/repo/demo'],
    getStateBoard: vi.fn(),
    getTaskDetail: vi.fn(),
    createTask,
    sendToTask: vi.fn(),
    stopTask: vi.fn(),
    archiveTask: vi.fn(),
    answerDecision: vi.fn(),
    resumeTaskDelivery: vi.fn(),
    setTaskConfirmationState: vi.fn(),
    listCrons: vi.fn(() => ({ jobs: [], recentRuns: [] })),
    compressHistory: vi.fn(() => ({ spans: 1 })),
    eventAutonomy,
    ideas: createHostIdeasBridge({ store, botId, now: nowMs }),
  } as unknown as HostToolsBackend

  const tools = buildHostControlTools(DEVICE_HOST_SCOPE, hostStore, backend, {
    ...(opts.isRemoteDelegatedTurn !== undefined
      ? { isRemoteDelegatedTurn: opts.isRemoteDelegatedTurn }
      : {}),
  })
  const byName = (name: string): HostToolDefinition => {
    const found = tools.find(t => t.name === name)
    if (found === undefined) throw new Error(`missing tool: ${name}`)
    return found
  }
  return { root, store, botId, backend, tools, byName, createTask }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('toolsIdeas — Bot Idea List control tools', () => {
  it('registers 4 compact tools without botId or images parameters and sets strict Origin Gates', () => {
    const { byName } = makeFixture()
    const listTool = byName('list_ideas')
    const createTool = byName('create_idea')
    const updateTool = byName('update_idea')
    const deleteTool = byName('delete_idea')

    for (const tool of [listTool, createTool, updateTool, deleteTool]) {
      const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
      expect(props).not.toHaveProperty('botId')
      expect(props).not.toHaveProperty('images')
    }

    expect(listTool.resultKind).toBe('snapshot')
    expect(listTool.allowInEventTurn).toBe(true)
    expect(createTool.resultKind).toBe('safe_mutation')
    expect(createTool.allowInEventTurn).toBe(true)
    expect(updateTool.resultKind).toBe('mutation')
    expect(updateTool.allowInEventTurn).toBe(false)
    expect(deleteTool.resultKind).toBe('mutation')
    expect(deleteTool.allowInEventTurn).toBe(false)
  })

  it('supports CRUD, filtering, imageCount projection, image preservation, and ideas_changed broadcast', async () => {
    const broadcasts: Array<{ botId: string; count: number }> = []
    const { store, botId, byName } = makeFixture({
      onIdeasChanged: (id, ideas) => broadcasts.push({ botId: id, count: ideas.length }),
    })

    // Seed an idea with images via BotIdeaStore directly
    const seeded = await store.upsert(botId, {
      title: 'Fix dark mode contrast',
      notes: 'Header border too faint',
      priority: 'p0',
      projectPath: '/repo/demo',
      images: [{ path: '~/.cache/starhive/bot-ideas/bot_alpha/shot.png', mimeType: 'image/png' }],
    })

    // Create a second idea via tool
    const createdRes = await byName('create_idea').execute(
      { title: 'Add keyboard shortcuts', priority: 'p2', notes: 'Cmd+K palette' },
      makeCtx(),
    )
    expect(createdRes.isError).toBeUndefined()
    const created = JSON.parse(createdRes.text) as { created: boolean; idea: { id: string; status: string } }
    expect(created.created).toBe(true)
    expect(created.idea.status).toBe('backlog')

    // List ideas: never exposes images path, only imageCount
    const listRes = await byName('list_ideas').execute({ view: 'inbox', query: 'dark' }, makeCtx())
    expect(listRes.isError).toBeUndefined()
    const listed = JSON.parse(listRes.text) as {
      total: number
      inboxCount: number
      matched: number
      ideas: Array<Record<string, unknown>>
    }
    expect(listed.total).toBe(2)
    expect(listed.inboxCount).toBe(2)
    expect(listed.matched).toBe(1)
    expect(listed.ideas[0]?.imageCount).toBe(1)
    expect(listed.ideas[0]).not.toHaveProperty('images')

    // Update idea preserves existing images and allows backlog | archived
    const updateRes = await byName('update_idea').execute(
      { ideaId: seeded.idea.id, status: 'archived', priority: 'p1', notes: '' },
      makeCtx(),
    )
    expect(updateRes.isError).toBeUndefined()
    const storedAfterUpdate = store.get(botId, seeded.idea.id)!
    expect(storedAfterUpdate.status).toBe('archived')
    expect(storedAfterUpdate.priority).toBe('p1')
    expect(storedAfterUpdate.notes).toBeUndefined()
    expect(storedAfterUpdate.images).toHaveLength(1)

    // Delete idea
    const delRes = await byName('delete_idea').execute({ ideaId: created.idea.id }, makeCtx())
    expect(delRes.isError).toBeUndefined()
    expect(store.get(botId, created.idea.id)).toBeUndefined()

    // Delete missing idea returns error
    const missingDel = await byName('delete_idea').execute({ ideaId: 'idea_missing' }, makeCtx())
    expect(missingDel.isError).toBe(true)

    // Broadcast fired on seed + create + update + delete
    expect(broadcasts.length).toBeGreaterThanOrEqual(4)
    expect(broadcasts.every(b => b.botId === botId)).toBe(true)
  })

  it('isolates ideas strictly by selfBotId across bots sharing one BotIdeaStore', async () => {
    const root = makeTempRoot()
    const sharedStore = new BotIdeaStore({ brokerRoot: root })
    const botA = makeFixture({ botId: 'bot:a', store: sharedStore })
    const botB = makeFixture({ botId: 'bot:b', store: sharedStore })

    const createdA = JSON.parse(
      (await botA.byName('create_idea').execute({ title: 'Bot A private idea' }, makeCtx())).text,
    ) as { idea: { id: string } }

    const listB = JSON.parse((await botB.byName('list_ideas').execute({}, makeCtx())).text) as {
      total: number
    }
    expect(listB.total).toBe(0)

    const updateB = await botB
      .byName('update_idea')
      .execute({ ideaId: createdA.idea.id, title: 'Hijack' }, makeCtx())
    expect(updateB.isError).toBe(true)

    const deleteB = await botB.byName('delete_idea').execute({ ideaId: createdA.idea.id }, makeCtx())
    expect(deleteB.isError).toBe(true)
    expect(sharedStore.get('bot:a', createdA.idea.id)?.title).toBe('Bot A private idea')
  })

  it.each(['promoting', 'promoted', 'invalid_status'] as const)(
    'rejects forged status "%s" in update_idea',
    async badStatus => {
      const { store, botId, byName } = makeFixture()
      const { idea } = await store.upsert(botId, { title: 'Test state machine' })
      const res = await byName('update_idea').execute({ ideaId: idea.id, status: badStatus }, makeCtx())
      expect(res.isError).toBe(true)
      expect(store.get(botId, idea.id)?.status).toBe('backlog')
    },
  )

  it('enforces secondary Origin Gate, taint gate, and remote delegated write denial', async () => {
    const { store, botId, byName } = makeFixture()
    const { idea } = await store.upsert(botId, { title: 'Existing idea' })

    // event Turn: update_idea & delete_idea denied even if execute is called directly
    expect(
      (await byName('update_idea').execute({ ideaId: idea.id, title: 'X' }, makeCtx({ origin: 'event' }))).isError,
    ).toBe(true)
    expect(
      (await byName('delete_idea').execute({ ideaId: idea.id }, makeCtx({ origin: 'event' }))).isError,
    ).toBe(true)

    // Tainted user Turn: create/update/delete all denied; list_ideas still allowed
    const taintedUserCtx = makeCtx({ origin: 'user', taintSources: ['pr_comment'] })
    expect((await byName('list_ideas').execute({}, taintedUserCtx)).isError).toBeUndefined()
    expect((await byName('create_idea').execute({ title: 'Injected' }, taintedUserCtx)).isError).toBe(true)
    expect((await byName('update_idea').execute({ ideaId: idea.id, title: 'Injected' }, taintedUserCtx)).isError).toBe(true)
    expect((await byName('delete_idea').execute({ ideaId: idea.id }, taintedUserCtx)).isError).toBe(true)

    // Remote delegated turn: read allowed, all writes denied
    const delegated = makeFixture({ botId, store, isRemoteDelegatedTurn: true })
    expect((await delegated.byName('list_ideas').execute({}, makeCtx())).isError).toBeUndefined()
    expect((await delegated.byName('create_idea').execute({ title: 'Remote write' }, makeCtx())).isError).toBe(true)
    expect((await delegated.byName('update_idea').execute({ ideaId: idea.id, title: 'Remote' }, makeCtx())).isError).toBe(true)
    expect((await delegated.byName('delete_idea').execute({ ideaId: idea.id }, makeCtx())).isError).toBe(true)
  })

  it('enforces all 4 guardrails on event-turn create_idea (taint, autonomy, per-turn/hourly rate limit, dedupe)', async () => {
    let clock = 1_700_000_000_000
    const root = makeTempRoot()
    const sharedStore = new BotIdeaStore({ brokerRoot: root, now: () => new Date(clock) })

    // Guard 1: taintSources (including ci_failed) blocked
    const f1 = makeFixture({ botId: 'bot:ev', store: sharedStore, nowMs: () => clock })
    const taintedRes = await f1
      .byName('create_idea')
      .execute({ title: 'From CI' }, makeCtx({ origin: 'event', taintSources: ['ci_failed'] }))
    expect(taintedRes.isError).toBe(true)

    // Guard 2: eventAutonomy=off blocked
    const fOff = makeFixture({ botId: 'bot:ev', store: sharedStore, botAutonomy: 'off', nowMs: () => clock })
    const offRes = await fOff
      .byName('create_idea')
      .execute({ title: 'Autonomy off' }, makeCtx({ origin: 'event' }))
    expect(offRes.isError).toBe(true)

    // Guard 3 & 4: per-turn <= 2, dedupe is idempotent & does not burn budget
    const evCtx = makeCtx({ origin: 'event' })
    const r1 = await f1.byName('create_idea').execute({ title: '  Investigate   Slow Query ' }, evCtx)
    expect(r1.isError).toBeUndefined()
    expect(r1.autoHandled).toBe(true)

    // Duplicate in event turn (even with allowDuplicate=true) returns idempotent duplicate without burning budget
    const dupRes = await f1
      .byName('create_idea')
      .execute({ title: 'investigate slow query', allowDuplicate: true }, evCtx)
    expect(dupRes.isError).toBeUndefined()
    expect(JSON.parse(dupRes.text).duplicate).toBe(true)
    expect(sharedStore.list('bot:ev').ideas).toHaveLength(1)

    const r2 = await f1.byName('create_idea').execute({ title: 'Idea #2' }, evCtx)
    expect(r2.isError).toBeUndefined()
    expect(MAX_EVENT_IDEA_CREATES_PER_TURN).toBe(2)

    // 3rd creation in same turn blocked
    const r3SameTurn = await f1.byName('create_idea').execute({ title: 'Idea #3' }, evCtx)
    expect(r3SameTurn.isError).toBe(true)

    // Next turns up to hourly limit (5 total)
    const f2 = makeFixture({ botId: 'bot:ev', store: sharedStore, nowMs: () => clock })
    expect((await f2.byName('create_idea').execute({ title: 'Idea #3' }, evCtx)).isError).toBeUndefined()
    expect((await f2.byName('create_idea').execute({ title: 'Idea #4' }, evCtx)).isError).toBeUndefined()

    const f3 = makeFixture({ botId: 'bot:ev', store: sharedStore, nowMs: () => clock })
    expect((await f3.byName('create_idea').execute({ title: 'Idea #5' }, evCtx)).isError).toBeUndefined()
    expect(MAX_EVENT_IDEA_CREATES_PER_BOT_HOUR).toBe(5)

    // 6th creation within 1 hour blocked
    const r6Hourly = await f3.byName('create_idea').execute({ title: 'Idea #6' }, evCtx)
    expect(r6Hourly.isError).toBe(true)

    // Advance clock past 1 hour window -> allowed again
    clock += 60 * 60 * 1000 + 1000
    const f4 = makeFixture({ botId: 'bot:ev', store: sharedStore, nowMs: () => clock })
    expect((await f4.byName('create_idea').execute({ title: 'Idea #6 after window' }, evCtx)).isError).toBeUndefined()
  })

  it('deduplicates inbox titles in user Turn with allowDuplicate escape hatch and ignores history items', async () => {
    expect(normalizeIdeaTitle('  Hello\t\n  World  ')).toBe('hello world')
    const { store, botId, byName } = makeFixture()

    const first = JSON.parse(
      (await byName('create_idea').execute({ title: 'Refactor Auth' }, makeCtx())).text,
    ) as { idea: { id: string } }

    // Duplicate in inbox returns duplicate hint
    const dup = JSON.parse(
      (await byName('create_idea').execute({ title: '  refactor   auth ' }, makeCtx())).text,
    ) as { duplicate: boolean; existingIdea: { id: string } }
    expect(dup.duplicate).toBe(true)
    expect(dup.existingIdea.id).toBe(first.idea.id)
    expect(store.list(botId).ideas).toHaveLength(1)

    // allowDuplicate=true creates explicitly in user Turn
    const forced = JSON.parse(
      (await byName('create_idea').execute({ title: 'refactor auth', allowDuplicate: true }, makeCtx())).text,
    ) as { created: boolean }
    expect(forced.created).toBe(true)
    expect(store.list(botId).ideas).toHaveLength(2)

    // Archiving both moves them to history -> same title can be created again without allowDuplicate
    for (const item of store.list(botId).ideas) {
      await store.upsert(botId, { id: item.id, status: 'archived' })
    }
    const fresh = JSON.parse(
      (await byName('create_idea').execute({ title: 'Refactor Auth' }, makeCtx())).text,
    ) as { created: boolean }
    expect(fresh.created).toBe(true)
  })

  it('closes the loop on create_task(ideaId) via backend.ideas.markPromoted and broadcasts ideas_changed', async () => {
    const broadcasts: BotIdeaItem[][] = []
    const { store, botId, byName } = makeFixture({
      onIdeasChanged: (_id, ideas) => broadcasts.push(ideas),
    })

    const created = JSON.parse(
      (await byName('create_idea').execute({ title: 'Ship Idea List tools' }, makeCtx())).text,
    ) as { idea: { id: string } }

    const taskRes = await byName('create_task').execute(
      {
        projectPath: '/repo/demo',
        title: 'Implement Idea List tools',
        prompt: 'Implement 4 tools',
        ideaId: created.idea.id,
      },
      makeCtx(),
    )
    expect(taskRes.isError).toBeUndefined()

    const promoted = store.get(botId, created.idea.id)!
    expect(promoted.status).toBe('promoted')
    expect(promoted.linkedTaskChatId).toBe('task-created-1')
    expect(promoted.linkedTaskDeviceId).toBe('dev-1')
    expect(broadcasts.at(-1)?.find(i => i.id === created.idea.id)?.status).toBe('promoted')
  })
})
