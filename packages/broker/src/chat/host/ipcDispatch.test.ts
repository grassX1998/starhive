import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import { silentLogger } from '../../log.js'
import { connectHostSocketOnce } from './ipcDispatch.js'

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
