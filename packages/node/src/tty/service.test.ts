import { describe, expect, it } from 'vitest'
import {
  ttyAttachRequestSchema,
  ttyControlRequestSchema,
  ttyInputRequestSchema,
  ttyStreamIdSchema,
  type TtyFrame,
  type TtyStreamCursor,
} from '@starhive/contracts'
import type { TmuxControlHandle, TmuxControlHandlers } from './control.js'
import { NodeTtyService, type ControlFactoryOptions, type TtyFrameSink } from './service.js'
import type { TtyPaneLocation, TtyTmuxCli } from './tmux-cli.js'

const STREAM = 'tty:$0:%0'
const SESSION = 'starhive-test'
const streamId = ttyStreamIdSchema.parse(STREAM)

class FakeControl implements TmuxControlHandle {
  readonly sessionName: string
  readonly commands: string[] = []
  readonly handlers: TmuxControlHandlers
  alive = false
  closed = false
  capture = ['$ ', 'hello']
  onCapture: ((control: FakeControl) => void) | undefined

  constructor(options: ControlFactoryOptions) {
    this.sessionName = options.sessionName
    this.handlers = options.handlers
  }

  start(): Promise<void> {
    this.alive = true
    return Promise.resolve()
  }

  async sendCommand(command: string): Promise<string> {
    this.commands.push(command)
    if (command.startsWith('capture-pane')) {
      this.onCapture?.(this)
      return this.capture.join('\n')
    }
    if (command.startsWith('display-message')) return '2 0 0 0'
    return ''
  }

  close(): void {
    this.alive = false
    this.closed = true
  }

  emit(paneId: string, data: string): void {
    this.handlers.onOutput?.({ paneId, data, extended: false, raw: '' })
  }
}

class FakeTmux implements TtyTmuxCli {
  readonly killed: string[] = []
  location: TtyPaneLocation = { sessionName: SESSION, sessionId: '$0', paneId: '%0' }

  resolvePane(): TtyPaneLocation {
    return this.location
  }

  killSession(sessionId: string): void {
    this.killed.push(sessionId)
  }
}

class CollectingSink implements TtyFrameSink {
  readonly frames: TtyFrame[] = []
  readonly cursors: TtyStreamCursor[] = []

  send(frames: TtyFrame[], cursor: TtyStreamCursor): void {
    this.frames.push(...frames)
    this.cursors.push(cursor)
  }

  ofKind<K extends TtyFrame['kind']>(kind: K): Extract<TtyFrame, { kind: K }>[] {
    return this.frames.filter((frame): frame is Extract<TtyFrame, { kind: K }> =>
      frame.kind === kind,
    )
  }
}

function setup(
  options: {
    claimed?: boolean
    onCapture?: (control: FakeControl) => void
  } = {},
): {
  service: NodeTtyService
  sink: CollectingSink
  tmux: FakeTmux
  controls: FakeControl[]
} {
  const sink = new CollectingSink()
  const tmux = new FakeTmux()
  const controls: FakeControl[] = []
  const service = new NodeTtyService({
    tmux,
    agentd: { isClaimedSession: (sessionId) => sessionId === '$0' && (options.claimed ?? true) },
    frameSink: sink,
    socket: 'test',
    controlFactory: (factoryOptions) => {
      const control = new FakeControl(factoryOptions)
      control.onCapture = options.onCapture
      controls.push(control)
      return control
    },
  })
  return { service, sink, tmux, controls }
}

function attachRequest(mode: 'agent' | 'ops_shell' = 'agent') {
  return ttyAttachRequestSchema.parse({
    streamId: STREAM,
    sessionGeneration: 1,
    paneId: '%0',
    mode,
  })
}

function inputRequest(overrides: Record<string, unknown>) {
  return ttyInputRequestSchema.parse({
    streamId: STREAM,
    generation: 1,
    inputGeneration: 0,
    ...overrides,
  })
}

function controlRequest(overrides: Record<string, unknown>) {
  return ttyControlRequestSchema.parse({
    streamId: STREAM,
    generation: 1,
    ...overrides,
  })
}

describe('node-tty attach snapshot', () => {
  it('sends a bounded snapshot first, then the attached control frame', async () => {
    const { service, sink, controls } = setup()
    await service.handleAttach(attachRequest())

    const snapshots = sink.ofKind('snapshot')
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({
      streamId,
      generation: 1,
      paneId: '%0',
      seq: 0,
      seqAtRequest: 0,
      windowFrames: 0,
      lines: ['$ ', 'hello'],
      truncated: false,
    })
    expect(snapshots[0]?.cursor).toEqual({ x: 0, y: 0, alternateOn: false })
    expect(sink.ofKind('control').map((frame) => frame.event)).toEqual(['attached'])
    expect(controls).toHaveLength(1)
    service.close()
  })

  it('declares output produced during capture as windowFrames and flushes it after the snapshot', async () => {
    const { service, sink } = setup({
      onCapture: (control) => control.emit('%0', 'during-capture'),
    })
    await service.handleAttach(attachRequest())

    const snapshot = sink.ofKind('snapshot')[0]
    expect(snapshot).toMatchObject({ seq: 0, seqAtRequest: 0, windowFrames: 1 })
    // Frames > watermark are flushed after the snapshot (possible duplication,
    // never a gap); the frame order stays monotonic.
    expect(sink.frames.map((frame) => frame.seq)).toEqual([0, 1, 2])
    expect(
      sink.ofKind('output').map((frame) => Buffer.from(frame.data, 'base64').toString('utf8')),
    ).toEqual(['during-capture'])
    service.close()
  })

  it('rejects agent attach for a session node-agentd did not claim', async () => {
    const { service } = setup({ claimed: false })
    await expect(service.handleAttach(attachRequest())).rejects.toMatchObject({
      code: 'not_claimed',
    })
    service.close()
  })

  it('allows ops_shell attach without an agentd claim', async () => {
    const { service } = setup({ claimed: false })
    await service.handleAttach(attachRequest('ops_shell'))
    service.close()
  })

  it('assigns contiguous seq to output frames after the snapshot', async () => {
    const { service, sink, controls } = setup()
    await service.handleAttach(attachRequest())
    controls[0]?.emit('%0', 'a')
    controls[0]?.emit('%0', 'b')

    expect(sink.frames.map((frame) => frame.seq)).toEqual([0, 1, 2, 3])
    expect(sink.ofKind('output').map((frame) => frame.seq)).toEqual([2, 3])
    expect(
      sink
        .ofKind('output')
        .map((frame) => Buffer.from(frame.data, 'base64').toString('utf8')),
    ).toEqual(['a', 'b'])
    service.close()
  })

  it('resets and snapshots on re-attach, starting a new generation', async () => {
    const { service, sink, controls } = setup()
    await service.handleAttach(attachRequest())
    controls[0]?.emit('%0', 'old')
    await service.handleControl(controlRequest({ action: 'detach' }))
    expect(controls[0]?.closed).toBe(true)

    await service.handleAttach(attachRequest())
    const snapshots = sink.ofKind('snapshot')
    expect(snapshots).toHaveLength(2)
    expect(snapshots[1]).toMatchObject({ generation: 2, seq: 0 })
    expect(controls).toHaveLength(2)
    service.close()
  })
})

describe('node-tty input whitelist', () => {
  it('sends literal text through send-keys -l with a quoted argument', async () => {
    const { service, controls } = setup()
    await service.handleAttach(attachRequest())
    await service.handleInput(
      inputRequest({ op: 'input', data: Buffer.from('echo "a$b"').toString('base64') }),
    )
    expect(controls[0]?.commands).toContain(
      'send-keys -t %0 -l -- "echo \\"a\\$b\\""',
    )
    service.close()
  })

  it('rejects literal CR/LF/NUL (line-based command injection guard)', async () => {
    const { service, controls } = setup()
    await service.handleAttach(attachRequest())
    for (const text of ['a\nkill-server', 'a\rkill-server', 'a\0b']) {
      await expect(
        service.handleInput(
          inputRequest({ op: 'input', data: Buffer.from(text).toString('base64') }),
        ),
      ).rejects.toMatchObject({ code: 'invalid_input' })
    }
    expect(controls[0]?.commands.some((command) => command.startsWith('send-keys'))).toBe(
      false,
    )
    service.close()
  })

  it('sends only whitelisted named keys', async () => {
    const { service, controls } = setup()
    await service.handleAttach(attachRequest())
    await service.handleInput(inputRequest({ op: 'key', key: 'C-c' }))
    expect(controls[0]?.commands).toContain('send-keys -t %0 C-c')
    service.close()
  })

  it('clamps resize and uses refresh-client -C', async () => {
    const { service, controls } = setup()
    await service.handleAttach(attachRequest())
    await service.handleInput(inputRequest({ op: 'resize', cols: 1000, rows: 1 }))
    expect(controls[0]?.commands).toContain('refresh-client -C 400x5')
    service.close()
  })

  it('rejects input from a stale control generation', async () => {
    const { service, controls } = setup()
    await service.handleAttach(attachRequest())
    await service.handleControl(
      controlRequest({ action: 'controlTransfer', inputGeneration: 1 }),
    )
    await expect(
      service.handleInput(inputRequest({ op: 'key', key: 'Enter' })),
    ).rejects.toMatchObject({ code: 'stale_input_generation' })
    await service.handleInput(
      inputRequest({ op: 'key', key: 'Enter', inputGeneration: 1 }),
    )
    expect(controls[0]?.commands).toContain('send-keys -t %0 Enter')
    service.close()
  })

  it('rejects input bound to a stale stream generation', async () => {
    const { service } = setup()
    await service.handleAttach(attachRequest())
    await expect(
      service.handleInput(inputRequest({ generation: 9, op: 'key', key: 'Enter' })),
    ).rejects.toMatchObject({ code: 'stale_generation' })
    service.close()
  })
})

describe('node-tty terminate guard', () => {
  it('refuses to terminate a session that agentd has not claimed', async () => {
    const { service, tmux } = setup({ claimed: false })
    await service.handleAttach(attachRequest('ops_shell'))
    await expect(
      service.handleControl(controlRequest({ action: 'terminate' })),
    ).rejects.toMatchObject({ code: 'not_claimed' })
    expect(tmux.killed).toEqual([])
    service.close()
  })

  it('kills a claimed session (kill-session) without touching others', async () => {
    const { service, tmux, sink } = setup()
    await service.handleAttach(attachRequest())
    await service.handleControl(controlRequest({ action: 'terminate' }))
    expect(tmux.killed).toEqual(['$0'])
    expect(sink.ofKind('control').map((frame) => frame.event)).toEqual([
      'attached',
      'terminated',
    ])
    service.close()
  })

  it('detach never kills the tmux session', async () => {
    const { service, tmux, controls } = setup()
    await service.handleAttach(attachRequest())
    await service.handleControl(controlRequest({ action: 'detach' }))
    expect(tmux.killed).toEqual([])
    expect(controls[0]?.closed).toBe(true)
    service.close()
  })
})
