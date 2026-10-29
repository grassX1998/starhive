import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ttyAttachRequestSchema,
  ttyControlRequestSchema,
  ttyInputRequestSchema,
  ttyStreamIdSchema,
  type TtyFrame,
  type TtyStreamCursor,
} from '@starhive/contracts'
import { NodeTtyService, type TtyFrameSink } from './service.js'
import { TmuxCliTty } from './tmux-cli.js'

const tmuxAvailable = spawnSync('tmux', ['-V']).status === 0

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

  outputText(generation?: number): string {
    return this.ofKind('output')
      .filter((frame) => generation === undefined || frame.generation === generation)
      .map((frame) => Buffer.from(frame.data, 'base64').toString('utf8'))
      .join('')
  }
}

interface Fixture {
  socket: string
  sessionName: string
  sessionId: string
  paneId: string
}

const sockets: string[] = []

function run(socket: string, args: string[]): ReturnType<typeof spawnSync> {
  return spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], {
    encoding: 'utf8',
    timeout: 10_000,
  })
}

function createFixture(): Fixture {
  const socket = `starhive-tty-it-${process.pid}-${randomUUID().slice(0, 8)}`
  sockets.push(socket)
  const sessionName = 'starhive-it'
  const created = run(socket, [
    'new-session',
    '-d',
    '-s',
    sessionName,
    '-x',
    '80',
    '-y',
    '24',
    "env PS1='tty$ ' bash --noprofile --norc -i",
  ])
  if (created.status !== 0) {
    throw new Error(`tmux new-session failed: ${String(created.stderr)}`)
  }
  const identity = run(socket, [
    'display-message',
    '-p',
    '-t',
    sessionName,
    '#{session_id}\t#{pane_id}',
  ])
  const [sessionId, paneId] = String(identity.stdout).trim().split('\t')
  if (sessionId === undefined || paneId === undefined) {
    throw new Error('cannot resolve tmux identity')
  }
  return { socket, sessionName, sessionId, paneId }
}

function capture(fixture: Fixture): string {
  const result = run(fixture.socket, ['capture-pane', '-p', '-t', fixture.paneId])
  return String(result.stdout)
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 8_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function attachRequest(fixture: Fixture, mode: 'agent' | 'ops_shell' = 'agent') {
  return ttyAttachRequestSchema.parse({
    streamId: ttyStreamIdSchema.parse(`tty:${fixture.sessionId}:${fixture.paneId}`),
    sessionGeneration: 1,
    paneId: fixture.paneId,
    mode,
  })
}

function inputRequest(fixture: Fixture, overrides: Record<string, unknown>) {
  return ttyInputRequestSchema.parse({
    streamId: `tty:${fixture.sessionId}:${fixture.paneId}`,
    generation: 1,
    inputGeneration: 0,
    ...overrides,
  })
}

function controlRequest(fixture: Fixture, overrides: Record<string, unknown>) {
  return ttyControlRequestSchema.parse({
    streamId: `tty:${fixture.sessionId}:${fixture.paneId}`,
    generation: 1,
    ...overrides,
  })
}

function makeService(
  fixture: Fixture,
  options: { claimed?: boolean; sink?: CollectingSink } = {},
): { service: NodeTtyService; sink: CollectingSink } {
  const sink = options.sink ?? new CollectingSink()
  const service = new NodeTtyService({
    socket: fixture.socket,
    tmux: new TmuxCliTty({ socket: fixture.socket }),
    agentd: { isClaimedSession: (sessionId) => sessionId === fixture.sessionId && (options.claimed ?? true) },
    frameSink: sink,
    snapshotHistory: 100,
    commandTimeoutMs: 8_000,
  })
  return { service, sink }
}

afterEach(() => {
  for (const socket of sockets.splice(0)) {
    spawnSync('tmux', ['-L', socket, 'kill-server'], { timeout: 5_000 })
  }
})

describe.skipIf(!tmuxAvailable)('node-tty against real tmux 3.4', () => {
  it(
    'attaches with a capture-pane snapshot and streams input/output',
    async () => {
      const fixture = createFixture()
      await waitFor(() => capture(fixture).includes('tty$'), 8_000, 'shell prompt')
      const { service, sink } = makeService(fixture)

      try {
        await service.handleAttach(attachRequest(fixture))
        const snapshots = sink.ofKind('snapshot')
        expect(snapshots).toHaveLength(1)
        expect(snapshots[0]?.generation).toBe(1)
        expect(snapshots[0]?.lines.join('\n')).toContain('tty$')

        await service.handleInput(
          inputRequest(fixture, {
            op: 'input',
            data: Buffer.from('echo hello-tty').toString('base64'),
          }),
        )
        await service.handleInput(inputRequest(fixture, { op: 'key', key: 'Enter' }))

        await waitFor(
          () => sink.outputText(1).includes('hello-tty'),
          8_000,
          'echo output',
        )

        // Bridge-generated seq is contiguous per stream generation.
        const sequences = sink.frames.map((frame) => frame.seq)
        expect(sequences).toEqual(sequences.map((_seq, index) => index))
        await service.handleInput(inputRequest(fixture, { op: 'resize', cols: 100, rows: 30 }))
      } finally {
        service.close()
      }
    },
    30_000,
  )

  it(
    'reconnect resets the terminal and restores a snapshot in a new generation',
    async () => {
      const fixture = createFixture()
      await waitFor(() => capture(fixture).includes('tty$'), 8_000, 'shell prompt')
      const { service, sink } = makeService(fixture)

      try {
        await service.handleAttach(attachRequest(fixture))
        await service.handleControl(controlRequest(fixture, { action: 'detach' }))
        await service.handleAttach(attachRequest(fixture))

        const snapshots = sink.ofKind('snapshot')
        expect(snapshots).toHaveLength(2)
        expect(snapshots[1]?.generation).toBe(2)
        expect(snapshots[1]?.seq).toBe(0)
        expect(snapshots[1]?.lines.join('\n')).toContain('tty$')
        expect(run(fixture.socket, ['has-session', '-t', fixture.sessionId]).status).toBe(0)
      } finally {
        service.close()
      }
    },
    30_000,
  )

  it(
    'terminate kills a claimed session and refuses an unclaimed one',
    async () => {
      const fixture = createFixture()
      await waitFor(() => capture(fixture).includes('tty$'), 8_000, 'shell prompt')

      const unclaimed = makeService(fixture, { claimed: false })
      try {
        await unclaimed.service.handleAttach(attachRequest(fixture, 'ops_shell'))
        await expect(
          unclaimed.service.handleControl(controlRequest(fixture, { action: 'terminate' })),
        ).rejects.toMatchObject({ code: 'not_claimed' })
        expect(run(fixture.socket, ['has-session', '-t', fixture.sessionId]).status).toBe(0)
      } finally {
        unclaimed.service.close()
      }

      const claimed = makeService(fixture)
      try {
        await claimed.service.handleAttach(attachRequest(fixture))
        await claimed.service.handleControl(controlRequest(fixture, { action: 'terminate' }))
        await waitFor(
          () => run(fixture.socket, ['has-session', '-t', fixture.sessionId]).status !== 0,
          8_000,
          'session termination',
        )
        expect(claimed.sink.ofKind('control').map((frame) => frame.event)).toContain(
          'terminated',
        )
      } finally {
        claimed.service.close()
      }
    },
    30_000,
  )
})
