/**
 * 驱动契约测试（docs/21 §4.7 的"升级门禁清单"）。
 *
 * 每个 `DshDriver` 方法在内存驱动上断言 dshkit 依赖的行为：连续 seq、turn
 * 边界、cancel→aborted、resume 不丢事件、归档不改日志、工具注销精确。
 * 升级 DSH 时照此清单核对真实驱动（RV-4 已覆盖同一组语义）。
 *
 * @module @starhive/control/core/dshkit/driver-contract.test
 */
import { describe, expect, it } from 'vitest'
import { DshKitError } from './errors.js'
import type { DshDriver } from './types.js'
import { createMockDriver, MockStore } from './test-helpers.js'

function seqs(events: readonly { readonly seq: number }[]): number[] {
  return events.map((event) => event.seq)
}

function expectContiguous(events: readonly { readonly seq: number }[]): void {
  expect(seqs(events)).toEqual(events.map((_event, index) => index))
}

/** 与 dshkit 对驱动的全部要求；将来对真实驱动可复用同一份语义核对。 */
function runDriverContract(label: string, factory: () => DshDriver): void {
  describe(`DshDriver contract (${label})`, () => {
    it('createSession returns a live native session id with an empty log', async () => {
      const driver = factory()
      const session = await driver.createSession({ sessionId: 'contract-create' })
      expect(session.sessionId).toBe('contract-create')
      const page = await driver.readTranscript(session.sessionId)
      expect(page.events).toEqual([])
      expect(page.nextSeq).toBe(0)
      expect(page.hasMore).toBe(false)
      expect(await driver.statSession(session.sessionId)).toMatchObject({ eventCount: 0 })
      await driver.disposeSession(session)
    })

    it('prompt injects one user turn, echoes requestId and observes turn/end', async () => {
      const driver = factory()
      const session = await driver.createSession({ sessionId: 'contract-prompt' })
      const outcome = await driver.prompt(session, {
        text: 'hello contract',
        requestId: 'req-1',
      })
      expect(outcome.requestId).toBe('req-1')
      expect(outcome.turn).toBe(1)
      expect(outcome.reason?.kind).toBe('completed')
      expect(outcome.assistantText).toContain('mock ok')

      const all = await driver.readTranscript(session.sessionId, { limit: 1000 })
      expectContiguous(all.events)
      const types = all.events.map((event) => event.type)
      expect(types[0]).toBe('turn/start')
      expect(types).toContain('user/message')
      expect(types).toContain('assistant/message')
      expect(types.at(-1)).toBe('turn/end')
      const userEvent = all.events.find((event) => event.type === 'user/message')
      const message = userEvent?.data as
        | { readonly content?: readonly { readonly text?: string }[] }
        | undefined
      expect(message?.content?.[0]?.text).toBe('hello contract')
      await driver.disposeSession(session)
    })

    it('readTranscript paginates by inclusive offset without overlap or gaps', async () => {
      const driver = factory()
      const session = await driver.createSession({ sessionId: 'contract-pages' })
      await driver.prompt(session, { text: 'one', requestId: 'p1' })
      await driver.prompt(session, { text: 'two', requestId: 'p2' })
      await driver.prompt(session, { text: 'three', requestId: 'p3' })

      const full = await driver.readTranscript(session.sessionId, { limit: 1000 })
      const collected: number[] = []
      let offset = 0
      for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
        const page = await driver.readTranscript(session.sessionId, { offset, limit: 2 })
        expect(page.events.length).toBeLessThanOrEqual(2)
        collected.push(...seqs(page.events))
        if (!page.hasMore) break
        expect(page.nextSeq).toBeGreaterThan(offset)
        offset = page.nextSeq
      }
      expect(collected).toEqual(seqs(full.events))
      expect(new Set(collected).size).toBe(collected.length)

      const beyond = await driver.readTranscript(session.sessionId, {
        offset: full.events.length,
        limit: 2,
      })
      expect(beyond.events).toEqual([])
      expect(beyond.hasMore).toBe(false)
      await driver.disposeSession(session)
    })

    it('resumeSession loads the persisted log after the live handle is disposed', async () => {
      const store = new MockStore()
      const first = createMockDriver(store)
      const created = await first.createSession({ sessionId: 'contract-resume' })
      await first.prompt(created, { text: 'before restart', requestId: 'r1' })
      const before = await first.readTranscript(created.sessionId, { limit: 1000 })
      await first.disposeSession(created)

      const second = createMockDriver(store)
      const resumed = await second.resumeSession({ sessionId: 'contract-resume' })
      const after = await second.readTranscript(resumed.sessionId, { limit: 1000 })
      expect(after.events).toEqual(before.events)
      expectContiguous(after.events)

      const outcome = await second.prompt(resumed, { text: 'after restart', requestId: 'r2' })
      expect(outcome.turn).toBe(2)
      await second.disposeSession(resumed)
    })

    it('cancel observes turn/end.reason=aborted and settles the in-flight prompt', async () => {
      const driver = factory()
      const session = await driver.createSession({ sessionId: 'contract-cancel' })
      const pending = driver.prompt(session, { text: 'please be slow', requestId: 'c1' })
      const observation = await driver.cancel(session)
      expect(observation.requested).toBe(true)
      expect(observation.observed).toBe('aborted')
      expect(observation.reason?.kind).toBe('aborted')

      const outcome = await pending
      expect(outcome.turn).toBe(observation.turn)
      expect(outcome.reason?.kind).toBe('aborted')
      const all = await driver.readTranscript(session.sessionId, { limit: 1000 })
      expect(all.events.at(-1)?.type).toBe('turn/end')
      expect((all.events.at(-1)?.data.reason as { readonly kind?: string } | undefined)?.kind).toBe(
        'aborted',
      )
      await driver.disposeSession(session)
    })

    it('cancel on an idle session reports idle without fabricating a turn', async () => {
      const driver = factory()
      const session = await driver.createSession({ sessionId: 'contract-idle' })
      const observation = await driver.cancel(session)
      expect(observation.observed).toBe('idle')
      expect(observation.turn).toBeNull()
      await driver.disposeSession(session)
    })

    it('listSessions reports host rows with running/blank/lastPromptAt', async () => {
      const driver = factory()
      const session = await driver.createSession({ sessionId: 'contract-list' })
      const idle = (await driver.listSessions()).find(
        (row) => row.sessionId === 'contract-list',
      )
      expect(idle).toMatchObject({ running: false, blank: true, lastPromptAt: null })

      const pending = driver.prompt(session, { text: 'slow list row', requestId: 'l1' })
      const running = (await driver.listSessions()).find(
        (row) => row.sessionId === 'contract-list',
      )
      expect(running?.running).toBe(true)
      expect(running?.blank).toBe(false)
      expect(typeof running?.lastPromptAt).toBe('number')

      await driver.cancel(session)
      await pending
      const settled = (await driver.listSessions()).find(
        (row) => row.sessionId === 'contract-list',
      )
      expect(settled?.running).toBe(false)
      await driver.disposeSession(session)
    })

    it('pin/unpin maintain the pin set and unarchive restores archived sessions', async () => {
      const driver = factory()
      const first = await driver.createSession({ sessionId: 'contract-pin-a' })
      const second = await driver.createSession({ sessionId: 'contract-pin-b' })

      await driver.pinSession('contract-pin-a')
      await driver.pinSession('contract-pin-b')
      expect(driver.pinnedSessionIds()).toEqual(['contract-pin-b', 'contract-pin-a'])
      await driver.pinSession('contract-pin-a')
      expect(driver.pinnedSessionIds()).toEqual(['contract-pin-b', 'contract-pin-a'])

      await driver.unpinSession('contract-pin-a')
      await driver.unpinSession('contract-pin-missing')
      expect(driver.pinnedSessionIds()).toEqual(['contract-pin-b'])

      // Archiving drops the pin in the same durable write.
      await driver.archiveSession('contract-pin-b')
      expect(driver.isSessionArchived('contract-pin-b')).toBe(true)
      expect(driver.pinnedSessionIds()).toEqual([])

      await driver.unarchiveSession('contract-pin-b')
      await driver.unarchiveSession('contract-pin-missing')
      expect(driver.isSessionArchived('contract-pin-b')).toBe(false)

      await expect(driver.pinSession('contract-pin-missing')).rejects.toMatchObject({
        code: 'session_not_found',
      })
      await driver.disposeSession(first)
      await driver.disposeSession(second)
    })

    it('archiveSession marks the archive set but leaves the transcript readable unchanged', async () => {
      const driver = factory()
      const session = await driver.createSession({ sessionId: 'contract-archive' })
      await driver.prompt(session, { text: 'archive me', requestId: 'a1' })
      const before = await driver.readTranscript(session.sessionId, { limit: 1000 })
      expect(driver.isSessionArchived(session.sessionId)).toBe(false)

      await driver.archiveSession(session.sessionId)
      expect(driver.isSessionArchived(session.sessionId)).toBe(true)

      const after = await driver.readTranscript(session.sessionId, { limit: 1000 })
      expect(after.events).toEqual(before.events)
      await driver.archiveSession(session.sessionId)
      expect(driver.isSessionArchived(session.sessionId)).toBe(true)
      await driver.disposeSession(session)
    })

    it('registerTool returns a precise disposer and rejects duplicate names', async () => {
      const driver = factory()
      const definition = { name: 'contract_tool' }
      const dispose = driver.registerTool(definition)
      expect(typeof dispose).toBe('function')
      expect(() => driver.registerTool(definition)).toThrow(DshKitError)
      dispose()
      const again = driver.registerTool(definition)
      expect(typeof again).toBe('function')
      again()
    })

    it('reports structured errors for unknown sessions and disposed handles', async () => {
      const driver = factory()
      await expect(driver.resumeSession({ sessionId: 'missing' })).rejects.toMatchObject({
        code: 'session_not_found',
      })
      await expect(driver.readTranscript('missing')).rejects.toMatchObject({
        code: 'session_not_found',
      })
      await expect(driver.archiveSession('missing')).rejects.toMatchObject({
        code: 'session_not_found',
      })

      const session = await driver.createSession({ sessionId: 'contract-dispose' })
      await driver.disposeSession(session)
      await expect(
        driver.prompt(session, { text: 'after dispose', requestId: 'd1' }),
      ).rejects.toMatchObject({ code: 'session_not_found' })
    })
  })
}

runDriverContract('mock', () => createMockDriver())
