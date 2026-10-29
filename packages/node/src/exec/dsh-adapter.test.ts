import { describe, expect, it } from 'vitest'
import {
  createDshDriver,
  type DshEvent,
  type DshHostLike,
} from './dsh-adapter.js'

interface PendingTurn {
  turn: number
  text: string
}

/**
 * Structural DSH host double matching the public declarations cited in
 * `dsh-adapter.ts`: agents.create/resume, followup/whenIdle/cancel, and
 * sessionPersistence.open(...).read(offset, length).
 */
class FakeDshHost implements DshHostLike {
  autoComplete = true
  readonly events: DshEvent[] = []
  private readonly listeners = new Set<
    (session: { readonly id: string }, event: DshEvent) => void
  >()
  private turn = 0
  private pending: PendingTurn | undefined

  readonly agents = {
    create: async (options: { readonly sessionId: string }) => this.makeHandle(options.sessionId),
    resume: async (options: { readonly resumeSessionId: string }) =>
      this.makeHandle(options.resumeSessionId),
  }

  readonly sessionPersistence = {
    open: async (_id: string, _access: 'read' | 'write') => ({
      read: async (offset = 0, length = Number.MAX_SAFE_INTEGER) => ({
        events: this.events.slice(offset, offset + length),
      }),
      close: async () => {},
    }),
  }

  on(
    _event: 'session/event',
    listener: (session: { readonly id: string }, event: DshEvent) => void,
  ): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private makeHandle(sessionId: string) {
    const self = this
    return {
      agent: {
        id: `agent-${sessionId}`,
        session: { id: sessionId },
        followup(message: { readonly content: readonly { readonly text: string }[] }) {
          self.turn += 1
          const turn = self.turn
          self.append(sessionId, 'turn/start', { turn })
          self.append(sessionId, 'user/message', {
            id: `user-${turn}`,
            role: 'user',
            content: message.content,
          })
          if (!self.autoComplete) {
            self.pending = { turn, text: message.content[0]?.text ?? '' }
            return
          }
          self.append(sessionId, 'assistant/message', {
            turn,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'mock assistant' }],
            },
          })
          self.append(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } })
        },
        whenIdle: async () => {},
        cancel() {
          if (self.pending === undefined) return
          const turn = self.pending.turn
          self.pending = undefined
          self.append(sessionId, 'turn/end', {
            turn,
            reason: { kind: 'aborted', reason: { kind: 'user' } },
          })
        },
      },
      dispose: async () => {},
    }
  }

  private append(sessionId: string, type: string, data: Record<string, unknown>): void {
    const event: DshEvent = {
      type,
      seq: this.events.length,
      time: 1_700_000_000_000 + this.events.length,
      data,
    }
    this.events.push(event)
    for (const listener of this.listeners) listener({ id: sessionId }, event)
  }
}

function handle(sessionId: string): { sessionId: string } {
  return { sessionId }
}

describe('DshDriverImpl (node-side minimal seam)', () => {
  it('creates a session, prompts to turn/end, and pages the transcript inclusively', async () => {
    const host = new FakeDshHost()
    const driver = createDshDriver(host)
    const session = await driver.createSession({ sessionId: 'ses_1', cwd: '/tmp' })

    const outcome = await driver.prompt(session, { text: 'hello', requestId: 'att_1' })
    expect(outcome).toMatchObject({
      requestId: 'att_1',
      turn: 1,
      reason: { kind: 'completed' },
      assistantText: 'mock assistant',
    })

    const first = await driver.readTranscript('ses_1', { offset: 0, limit: 2 })
    expect(first.events.map((event) => event.seq)).toEqual([0, 1])
    expect(first.nextSeq).toBe(2)
    expect(first.hasMore).toBe(true)

    const rest = await driver.readTranscript('ses_1', { offset: first.nextSeq, limit: 10 })
    expect(rest.events.map((event) => event.seq)).toEqual([2, 3])
    expect(rest.hasMore).toBe(false)
    expect(rest.events.at(-1)?.type).toBe('turn/end')
  })

  it('observes turn/end.reason=aborted when cancelling an open turn', async () => {
    const host = new FakeDshHost()
    host.autoComplete = false
    const driver = createDshDriver(host)
    const session = await driver.resumeSession({ sessionId: 'ses_2' })

    const pending = driver.prompt(session, { text: 'slow', requestId: 'att_2' })
    const observation = await driver.cancel(session)
    expect(observation).toMatchObject({
      requested: true,
      observed: 'aborted',
      reason: { kind: 'aborted' },
    })
    await expect(pending).resolves.toMatchObject({ reason: { kind: 'aborted' } })
  })

  it('rejects an invalid transcript offset through the adapter', async () => {
    const driver = createDshDriver(new FakeDshHost())
    await expect(driver.readTranscript('ses_x', { offset: -1 })).rejects.toMatchObject({
      code: 'dsh_transcript_failed',
    })
    expect(handle('ses_x').sessionId).toBe('ses_x')
  })
})
