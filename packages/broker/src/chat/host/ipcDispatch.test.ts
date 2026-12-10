import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import { silentLogger } from '../../log.js'
import { connectHostSocketOnce, dispatchHostOp, type HostOpDispatchContext } from './ipcDispatch.js'

describe('connectHostSocketOnce', () => {
  it('removes abort listener on finish so reconnect loops do not leak listeners', async () => {
    const ac = new AbortController()
    const signal = ac.signal

    let added = 0
    let removed = 0
    const origAdd = signal.addEventListener.bind(signal)
    const origRemove = signal.removeEventListener.bind(signal)
    signal.addEventListener = ((...args: Parameters<typeof signal.addEventListener>) => {
      if (args[0] === 'abort') added += 1
      return origAdd(...args)
    }) as typeof signal.addEventListener
    signal.removeEventListener = ((...args: Parameters<typeof signal.removeEventListener>) => {
      if (args[0] === 'abort') removed += 1
      return origRemove(...args)
    }) as typeof signal.removeEventListener

    const missingSock = join(tmpdir(), `starhive-nonexistent-${Date.now()}-${Math.random()}.sock`)
    for (let i = 0; i < 5; i += 1) {
      await connectHostSocketOnce({
        socketPath: missingSock,
        signal,
        logger: silentLogger,
        setSocket: () => undefined,
        onConnect: () => undefined,
        onMessage: () => undefined,
      })
    }

    expect(added).toBe(5)
    expect(removed).toBe(5)
  })
})

describe('dispatchHostOp cancellation', () => {
  function makeCtx(overrides: Partial<HostOpDispatchContext>): HostOpDispatchContext {
    return {
      root: '/tmp',
      chatId: 'chat00000001',
      logger: silentLogger,
      interactions: {} as HostOpDispatchContext['interactions'],
      events: {} as HostOpDispatchContext['events'],
      sendAndControl: {
        opSend: async () => ({}),
      } as unknown as HostOpDispatchContext['sendAndControl'],
      sessionOps: {} as HostOpDispatchContext['sessionOps'],
      getMeta: () => null,
      getState: () => null,
      getLastSeq: () => 0,
      ensureAdapterReady: async () => undefined,
      runInWriteBarrier: async action => action(),
      summary: () => ({}) as ReturnType<HostOpDispatchContext['summary']>,
      opClose: async () => undefined,
      endSocket: () => undefined,
      respond: () => undefined,
      respondError: () => undefined,
      ...overrides,
    }
  }

  it.each([
    { phase: 'before ensureAdapterReady', cancelAfterReady: false },
    { phase: 'while waiting for ensureAdapterReady', cancelAfterReady: true },
  ])('drops send without executing when cancelled $phase', async ({ cancelAfterReady }) => {
    let cancelled = !cancelAfterReady
    let sendCalled = false
    const errors: Array<{ id: string; code: string; message: string }> = []
    const ctx = makeCtx({
      isCancelled: () => cancelled,
      ensureAdapterReady: async () => {
        if (cancelAfterReady) cancelled = true
      },
      sendAndControl: {
        opSend: async () => {
          sendCalled = true
          return {}
        },
      } as unknown as HostOpDispatchContext['sendAndControl'],
      respondError: (id, code, message) => {
        errors.push({ id, code, message })
      },
    })

    await dispatchHostOp(ctx, 'b1', 'send', { text: 'ghost' }, Date.now() + 60_000)

    expect(sendCalled).toBe(false)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.code).toBe('TIMEOUT')
  })
})
