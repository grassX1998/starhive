import { describe, expect, it, vi } from 'vitest'

import {
  createTerminalManager,
  TerminalChannelBusyError,
  type TerminalSink,
} from './terminal.js'
import type { AttachedPtyStream } from './win/conptySessionManager.js'

function createMockSink(): TerminalSink {
  return {
    sendBinary: vi.fn(),
    sendClosed: vi.fn(),
    bufferedAmount: () => 0,
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('TerminalManager concurrency & TOCTOU', () => {
  it('rejects concurrent open() on the same channel before first await resolves', async () => {
    const configureGate = deferred<void>()
    const attachStream = vi.fn<
      (name: string, handlers: { onData: (chunk: Buffer) => void; onExit: (code: number) => void }) => Promise<AttachedPtyStream>
    >(async () => ({
      replay: Buffer.alloc(0),
      write: async () => undefined,
      resize: async () => undefined,
      pause: () => undefined,
      resume: () => undefined,
      detach: async () => undefined,
    }))

    const manager = createTerminalManager({
      tmux: {
        configure: () => configureGate.promise,
        has: async () => true,
        attachArgs: () => [],
        attachStream,
      },
      sink: createMockSink(),
    })

    const first = manager.open({ channel: 1, session: 's1', cols: 80, rows: 24 })
    await expect(
      manager.open({ channel: 1, session: 's1', cols: 80, rows: 24 }),
    ).rejects.toBeInstanceOf(TerminalChannelBusyError)

    configureGate.resolve(undefined)
    await first
    expect(attachStream).toHaveBeenCalledTimes(1)
    expect(manager.activeChannels()).toEqual([1])
    manager.closeAll('broker_updating')
    expect(manager.activeChannels()).toEqual([])
  })

  it('aborts open() cleanly without attaching when closeAll() runs during configure/has await', async () => {
    const hasGate = deferred<boolean>()
    const attachStream = vi.fn()

    const manager = createTerminalManager({
      tmux: {
        configure: async () => undefined,
        has: () => hasGate.promise,
        attachArgs: () => [],
        attachStream,
      },
      sink: createMockSink(),
    })

    const opening = manager.open({ channel: 2, session: 's2', cols: 80, rows: 24 })
    await Promise.resolve()
    manager.closeAll('broker_updating', { notify: true })
    hasGate.resolve(true)
    await opening

    expect(attachStream).not.toHaveBeenCalled()
    expect(manager.activeChannels()).toEqual([])
  })

  it('detaches stream immediately when closeAll() runs during attachStream await', async () => {
    const attachGate = deferred<AttachedPtyStream>()
    const detach = vi.fn(async () => undefined)
    const stream: AttachedPtyStream = {
      replay: Buffer.alloc(0),
      write: async () => undefined,
      resize: async () => undefined,
      pause: () => undefined,
      resume: () => undefined,
      detach,
    }

    const manager = createTerminalManager({
      tmux: {
        configure: async () => undefined,
        has: async () => true,
        attachArgs: () => [],
        attachStream: () => attachGate.promise,
      },
      sink: createMockSink(),
    })

    const opening = manager.open({ channel: 3, session: 's3', cols: 80, rows: 24 })
    await new Promise(resolve => setTimeout(resolve, 10))
    manager.closeAll('broker_updating')
    attachGate.resolve(stream)
    await opening

    expect(detach).toHaveBeenCalledTimes(1)
    expect(manager.activeChannels()).toEqual([])
  })
})
