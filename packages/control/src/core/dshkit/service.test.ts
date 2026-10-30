/**
 * `DshKitService` 服务面测试：会话队列、分页续读、cancel 观测点、归档前缀、
 * 工具透传与结构化错误。
 *
 * @module @starhive/control/core/dshkit/service.test
 */
import { describe, expect, it } from 'vitest'
import { DshKitError } from './errors.js'
import { DshKitService } from './service.js'
import { createMockDriver, MockStore } from './test-helpers.js'

function makeKit(options: { store?: MockStore; pageSize?: number; promptTimeoutMs?: number } = {}) {
  const driver = createMockDriver(options.store)
  const kit = new DshKitService({
    driver,
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
    ...(options.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: options.promptTimeoutMs }),
  })
  return { kit, driver, store: driver.store }
}

/** 等待 mock 驱动真正开始处理某个会话的回合。 */
async function waitForPending(store: MockStore, sessionId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (store.sessions.get(sessionId)?.pending !== undefined) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error(`session ${sessionId} never started a pending turn`)
}

describe('session face', () => {
  it('creates a session, prompts one turn and reads the transcript', async () => {
    const { kit } = makeKit()
    const session = await kit.createSession({ sessionId: 'svc-1', provider: 'mock', model: 'group/main' })
    expect(session.sessionId).toBe('svc-1')
    expect(session.provider).toBe('mock')

    const result = await kit.prompt({ sessionId: 'svc-1', text: 'hello', requestId: 'req-svc' })
    expect(result.requestId).toBe('req-svc')
    expect(result.turn).toBe(1)
    expect(result.end).toBe('completed')
    expect(result.assistantText).toBe('mock ok 1')
    expect(result.eventCount).toBe(4)
    expect(kit.liveSessionIds()).toEqual(['svc-1'])
    await kit.shutdown()
  })

  it('serializes concurrent prompts on one session (busy queues, no interleaving)', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-queue' })
    const first = kit.prompt({ sessionId: 'svc-queue', text: 'first', requestId: 'q1' })
    const second = kit.prompt({ sessionId: 'svc-queue', text: 'second', requestId: 'q2' })
    const [a, b] = await Promise.all([first, second])
    expect(a.turn).toBe(1)
    expect(b.turn).toBe(2)
    const events = await kit.readAllEvents('svc-queue')
    const userTexts = events
      .filter((event) => event.type === 'user/message')
      .map(
        (event) =>
          (event.data as { readonly content?: readonly { readonly text?: string }[] }).content?.[0]
            ?.text,
      )
    expect(userTexts).toEqual(['first', 'second'])
    await kit.shutdown()
  })

  it('resumes a persisted session and releases it on closeSession', async () => {
    const store = new MockStore()
    const first = makeKit({ store })
    await first.kit.createSession({ sessionId: 'svc-resume' })
    await first.kit.prompt({ sessionId: 'svc-resume', text: 'before', requestId: 'r1' })
    const before = await first.kit.readAllEvents('svc-resume')
    await first.kit.closeSession('svc-resume')
    expect(first.kit.liveSessionIds()).toEqual([])

    const second = makeKit({ store })
    const resumed = await second.kit.resumeSession({ sessionId: 'svc-resume', model: 'group/main' })
    expect(resumed.sessionId).toBe('svc-resume')
    expect(await second.kit.readAllEvents('svc-resume')).toEqual(before)
    const after = await second.kit.prompt({ sessionId: 'svc-resume', text: 'after', requestId: 'r2' })
    expect(after.turn).toBe(2)
    await second.kit.shutdown()
  })

  it('rejects duplicate live create/resume with structured errors', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-dup' })
    await expect(kit.createSession({ sessionId: 'svc-dup' })).rejects.toMatchObject({
      code: 'session_create_failed',
    })
    await expect(kit.resumeSession({ sessionId: 'svc-dup' })).rejects.toMatchObject({
      code: 'resume_failed',
    })
    await kit.shutdown()
  })
})

describe('transcript pagination and catch-up', () => {
  it('paginates without overlap, then reads only increments after a cursor', async () => {
    const { kit } = makeKit({ pageSize: 2 })
    await kit.createSession({ sessionId: 'svc-pages' })
    await kit.prompt({ sessionId: 'svc-pages', text: 'one', requestId: 'p1' })
    await kit.prompt({ sessionId: 'svc-pages', text: 'two', requestId: 'p2' })

    const all = await kit.readAllEvents('svc-pages')
    expect(all.map((event) => event.seq)).toEqual(all.map((_event, index) => index))

    const catchUp = await kit.catchUp('svc-pages', -1, { pageSize: 2 })
    expect(catchUp.pages).toBeGreaterThan(1)
    expect(catchUp.events).toEqual(all)
    expect(catchUp.toSeq).toBe(all.length)

    const cursor = catchUp.toSeq - 1
    const atEnd = await kit.catchUp('svc-pages', cursor)
    expect(atEnd.events).toEqual([])

    await kit.prompt({ sessionId: 'svc-pages', text: 'three', requestId: 'p3' })
    const increment = await kit.catchUp('svc-pages', cursor)
    expect(increment.events.length).toBe(4)
    expect(increment.events[0]?.seq).toBe(cursor + 1)
    expect(increment.events.at(-1)?.seq).toBe(all.length + 3)
    await kit.shutdown()
  })

  it('reads a cold session without a live handle', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-cold' })
    await kit.prompt({ sessionId: 'svc-cold', text: 'cold', requestId: 'c1' })
    await kit.closeSession('svc-cold')
    expect(kit.liveSessionIds()).toEqual([])
    const events = await kit.readAllEvents('svc-cold')
    expect(events.length).toBe(4)
    await kit.shutdown()
  })
})

describe('cancel observation', () => {
  it('cancel interrupts an in-flight prompt and both paths observe aborted', async () => {
    const { kit, store } = makeKit()
    await kit.createSession({ sessionId: 'svc-cancel' })
    const pending = kit.prompt({ sessionId: 'svc-cancel', text: 'please be slow', requestId: 'slow-1' })
    await waitForPending(store, 'svc-cancel')
    const observation = await kit.cancel('svc-cancel')
    expect(observation.observed).toBe('aborted')
    expect(observation.reason?.kind).toBe('aborted')

    const result = await pending
    expect(result.end).toBe('aborted')
    expect(result.turn).toBe(observation.turn)
    await kit.shutdown()
  })

  it('cancel on an idle live session reports idle', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-cancel-idle' })
    const observation = await kit.cancel('svc-cancel-idle')
    expect(observation.observed).toBe('idle')
    await kit.shutdown()
  })
})

describe('archive', () => {
  it('records an immutable prefix and verifies the cold-read path after archiving', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-archive' })
    await kit.prompt({ sessionId: 'svc-archive', text: 'archive me', requestId: 'a1' })
    const before = await kit.readAllEvents('svc-archive')
    await kit.closeSession('svc-archive')

    const record = await kit.archiveSession('svc-archive')
    expect(record.alreadyArchived).toBe(false)
    expect(record.eventCount).toBe(before.length)
    expect(record.archivedEventSeq).toBe(before.at(-1)?.seq)
    expect(record.prefixHash).toMatch(/^[0-9a-f]{64}$/)
    expect(record.readAfterArchive).toMatchObject({
      readPath: 'sessionPersistence.open(read).read',
      visible: true,
      eventCount: before.length,
      prefixHashMatches: true,
    })
    expect(kit.isArchived('svc-archive')).toBe(true)
    expect(await kit.hasEventsAfter('svc-archive', record.archivedEventSeq)).toBe(false)
    expect(await kit.hasEventsAfter('svc-archive', -1)).toBe(true)

    const again = await kit.archiveSession('svc-archive')
    expect(again.alreadyArchived).toBe(true)
    await kit.shutdown()
  })
})

describe('session management face', () => {
  it('lists host sessions, pins/unpins and unarchives through the driver', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-mgmt-a' })
    await kit.createSession({ sessionId: 'svc-mgmt-b' })

    const rows = await kit.listSessions()
    expect(rows.map((row) => row.sessionId)).toEqual(['svc-mgmt-a', 'svc-mgmt-b'])
    expect(rows[0]).toMatchObject({ running: false, blank: true, lastPromptAt: null })

    await kit.pinSession('svc-mgmt-a')
    await kit.pinSession('svc-mgmt-b')
    expect(kit.pinnedSessionIds()).toEqual(['svc-mgmt-b', 'svc-mgmt-a'])
    await kit.unpinSession('svc-mgmt-a')
    expect(kit.pinnedSessionIds()).toEqual(['svc-mgmt-b'])

    await kit.archiveSession('svc-mgmt-b')
    expect(kit.isArchived('svc-mgmt-b')).toBe(true)
    await kit.unarchiveSession('svc-mgmt-b')
    expect(kit.isArchived('svc-mgmt-b')).toBe(false)
    await kit.shutdown()
  })

  it('rejects session management calls after shutdown', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-mgmt-closed' })
    await kit.shutdown()
    await expect(kit.listSessions()).rejects.toMatchObject({ code: 'driver_failed' })
    await expect(kit.unarchiveSession('svc-mgmt-closed')).rejects.toMatchObject({
      code: 'driver_failed',
    })
    await expect(kit.pinSession('svc-mgmt-closed')).rejects.toMatchObject({
      code: 'driver_failed',
    })
    expect(() => kit.pinnedSessionIds()).toThrow(DshKitError)
  })
})

describe('tool face', () => {
  it('delegates registration and registration errors to the driver', async () => {
    const { kit, store } = makeKit()
    const dispose = kit.registerTool({ name: 'svc_tool' })
    expect(store.tools.has('svc_tool')).toBe(true)
    expect(() => kit.registerTool({ name: 'svc_tool' })).toThrow(DshKitError)
    expect(() => kit.registerTool({ name: 'svc_tool' })).toThrow(/already registered/)
    dispose()
    expect(store.tools.has('svc_tool')).toBe(false)
    await kit.shutdown()
  })
})

describe('error paths', () => {
  it('rejects prompt/cancel/transcript for non-live and missing sessions', async () => {
    const { kit } = makeKit()
    await expect(kit.prompt({ sessionId: 'nope', text: 'x' })).rejects.toMatchObject({
      code: 'session_not_found',
    })
    await expect(kit.cancel('nope')).rejects.toMatchObject({ code: 'session_not_found' })
    await expect(kit.readTranscript({ sessionId: 'nope' })).rejects.toMatchObject({
      code: 'session_not_found',
    })
    await expect(kit.archiveSession('nope')).rejects.toMatchObject({ code: 'session_not_found' })
    await expect(kit.resumeSession({ sessionId: 'nope' })).rejects.toMatchObject({
      code: 'session_not_found',
    })
    await kit.shutdown()
  })

  it('maps a prompt timeout to prompt_timeout', async () => {
    const { kit } = makeKit({ promptTimeoutMs: 20 })
    await kit.createSession({ sessionId: 'svc-timeout' })
    await expect(
      kit.prompt({ sessionId: 'svc-timeout', text: 'please hang', requestId: 't1' }),
    ).rejects.toMatchObject({ code: 'prompt_timeout' })
    await kit.shutdown()
  })

  it('maps caller aborts to prompt_failed without cancelling the DSH turn', async () => {
    const { kit } = makeKit()
    await kit.createSession({ sessionId: 'svc-abort' })
    const controller = new AbortController()
    const pending = kit.prompt({
      sessionId: 'svc-abort',
      text: 'please hang',
      requestId: 'ab1',
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'prompt_failed' })
    await kit.shutdown()
  })

  it('stops accepting work after shutdown and disposes live sessions', async () => {
    const { kit, store } = makeKit()
    await kit.createSession({ sessionId: 'svc-shutdown' })
    await kit.shutdown()
    expect(store.sessions.get('svc-shutdown')?.live).toBe(false)
    await expect(kit.createSession({ sessionId: 'later' })).rejects.toMatchObject({
      code: 'driver_failed',
    })
    await expect(kit.prompt({ sessionId: 'svc-shutdown', text: 'x' })).rejects.toMatchObject({
      code: 'driver_failed',
    })
  })
})
