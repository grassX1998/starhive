import { describe, expect, it } from 'vitest'
import { BrokerProcess } from './broker-process.js'

describe('BrokerProcess', () => {
  it('reports spawn failure without throwing', async () => {
    const broker = new BrokerProcess({ command: '/definitely/not/a/starhive-launcher' })
    const result = await broker.start()
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error.length > 0).toBe(true)
    expect(broker.running).toBe(false)
  })

  it('starts and stops a real child process', async () => {
    const broker = new BrokerProcess({
      command: '/bin/sleep',
      args: ['30'],
      stopTimeoutMs: 1_000,
    })
    const started = await broker.start()
    expect(started.ok).toBe(true)
    expect(broker.running).toBe(true)
    expect(broker.pid).toBeTypeOf('number')

    await broker.stop()
    expect(broker.running).toBe(false)
    expect(broker.lastExit).toBeDefined()
  })

  it('refuses a second concurrent start', async () => {
    const broker = new BrokerProcess({ command: '/bin/sleep', args: ['30'] })
    expect((await broker.start()).ok).toBe(true)
    expect(await broker.start()).toEqual({ ok: false, error: 'broker already started' })
    await broker.stop()
  })
})
