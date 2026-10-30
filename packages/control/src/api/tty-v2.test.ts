/**
 * WP09b tty v2 HTTP surface: attach by discovery id, control ownership, audit.
 */
import { describe, expect, it } from 'vitest'
import {
  agentSessionDtoSchema,
  ttyStreamIdFor,
  type AgentSessionDto,
  type EnvelopeV2,
  type Principal,
} from '@starhive/contracts'
import { createStarhiveApiHandler, type StarhiveApiDeps } from './handlers.js'
import { TtyApiService } from './tty.js'

const DEVICE = 'dev_wp09b_tty'
const WORKSPACE = 'ws_wp09b_tty'
const EPOCH = '00000000-0000-4000-8000-000000000201'
const PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }

const session: AgentSessionDto = agentSessionDtoSchema.parse({
  id: 'ags_wp09b0000000000000000000000000000000000',
  deviceId: DEVICE,
  workspaceId: WORKSPACE,
  ownership: 'managed',
  agentKind: 'claude',
  instanceId: 'ins_wp09b_tty',
  socketId: 'managed',
  sessionId: '$1',
  paneId: '%1',
  streamId: ttyStreamIdFor({ socketId: 'managed', sessionId: '$1', paneId: '%1' }),
  generation: 2,
  sessionPath: '/srv/work',
  paneCurrentPath: '/srv/work',
  displayName: 'agent one',
  state: 'running',
  permissions: { view: true, input: true, resize: true, terminate: true, rename: true },
  observedAt: new Date().toISOString(),
})

function harness() {
  const sentVolatile: EnvelopeV2[] = []
  const audit: Array<{ actor: string; action: string; subject: string; detail: unknown }> = []
  const unsubscribed: string[] = []
  const service = new TtyApiService({
    store: {
      withTx: (fn: () => unknown) => fn(),
      audit: (actor: string, action: string, subject: string, detail?: unknown) => {
        audit.push({ actor, action, subject, detail })
        return audit.length
      },
    } as never,
    policy: {
      authorize: (_principal: Principal, action: string) => ({
        allowed: true,
        action,
        reason: 'ok',
      }),
    },
    transport: {
      ttyProtocol: 2,
      sendVolatileToDevice: (_deviceId, envelope) => {
        sentVolatile.push(envelope)
        return true
      },
      getConnectionEpoch: () => EPOCH,
      getAdmissionRevision: () => 3,
      subscribeTty: (_deviceId, _streamId, _listener) => () => {
        unsubscribed.push(`${_deviceId}|${_streamId}`)
      },
      listTtyStreams: () => [],
      getDevice: () => ({ lastSeenAt: new Date().toISOString() }),
    },
    devices: { list: () => [] } as never,
    agents: { listDefinitions: () => [] } as never,
    resolveAgentSession: (input) => {
      if (input.agentSessionId !== session.id) return undefined
      if (input.workspaceId !== undefined && input.workspaceId !== session.workspaceId) {
        return undefined
      }
      return session
    },
    now: () => Date.parse('2026-05-01T00:00:00.000Z'),
    newAttachId: () => 'att_v2',
  })
  return { service, sentVolatile, audit, unsubscribed }
}

describe('TtyApiService v2 attach', () => {
  it('resolves the discovery id, attaches with the four-part stream id and permission copy', async () => {
    const h = harness()
    const result = await h.service.attachV2(
      {
        deviceId: DEVICE,
        workspaceId: WORKSPACE,
        agentSessionId: session.id,
        expectedGeneration: 2,
      },
      PRINCIPAL,
    )
    expect(result).toMatchObject({
      attachId: 'att_v2',
      streamId: session.streamId,
      paneId: '%1',
      generation: 2,
      connectionEpoch: EPOCH,
      agentSessionId: session.id,
      workspaceId: WORKSPACE,
      permissions: session.permissions,
    })
    const attach = h.sentVolatile[0]
    expect(attach?.type).toBe('tty.attach')
    expect(attach?.payload).toMatchObject({
      streamId: session.streamId,
      connectionEpoch: EPOCH,
      sessionGeneration: 2,
      target: {
        socketId: 'managed',
        sessionId: '$1',
        paneId: '%1',
        agentSessionId: session.id,
      },
    })
  })

  it('rejects an unknown discovery id and a stale generation before attaching', async () => {
    const h = harness()
    await expect(
      h.service.attachV2(
        {
          deviceId: DEVICE,
          workspaceId: WORKSPACE,
          agentSessionId: 'ags_missing',
          expectedGeneration: 2,
        },
        PRINCIPAL,
      ),
    ).rejects.toMatchObject({ code: 'agent_session_not_found' })

    await expect(
      h.service.attachV2(
        {
          deviceId: DEVICE,
          workspaceId: WORKSPACE,
          agentSessionId: session.id,
          expectedGeneration: 1,
        },
        PRINCIPAL,
      ),
    ).rejects.toMatchObject({ code: 'generation_mismatch' })
    expect(h.sentVolatile).toHaveLength(0)
  })
})

describe('TtyApiService v2 control', () => {
  it('acquires control with a forwarded input generation and releases by detach', async () => {
    const h = harness()
    await h.service.attachV2(
      {
        deviceId: DEVICE,
        workspaceId: WORKSPACE,
        agentSessionId: session.id,
        expectedGeneration: 2,
      },
      PRINCIPAL,
    )

    const acquired = h.service.control(
      { attachId: 'att_v2', action: 'acquire', inputGeneration: 5 },
      PRINCIPAL,
    )
    expect(acquired).toMatchObject({
      action: 'acquire',
      acquired: true,
      streamId: session.streamId,
      inputGeneration: 5,
      connectionEpoch: EPOCH,
    })
    expect(h.sentVolatile.at(-1)?.payload).toMatchObject({
      action: 'controlTransfer',
      inputGeneration: 5,
      streamId: session.streamId,
    })
    expect(h.audit.at(-1)).toMatchObject({ action: 'tty.control.acquire' })

    const released = h.service.control({ attachId: 'att_v2', action: 'release' }, PRINCIPAL)
    expect(released).toMatchObject({ action: 'release', released: true })
    expect(h.sentVolatile.at(-1)?.payload).toMatchObject({
      action: 'detach',
      streamId: session.streamId,
    })
    expect(h.audit.at(-1)).toMatchObject({ action: 'tty.control.release' })
    expect(() => h.service.stream({ attachId: 'att_v2' }, PRINCIPAL)).toThrowError(
      /does not exist/,
    )
    expect(h.unsubscribed).toEqual([`${DEVICE}|${session.streamId}`])
  })

  it('refuses a control transfer that does not advance the input generation', async () => {
    const h = harness()
    await h.service.attachV2(
      {
        deviceId: DEVICE,
        workspaceId: WORKSPACE,
        agentSessionId: session.id,
        expectedGeneration: 2,
      },
      PRINCIPAL,
    )
    expect(() =>
      h.service.control({ attachId: 'att_v2', action: 'acquire', inputGeneration: 0 }, PRINCIPAL),
    ).toThrowError(/advance the input generation/)
  })
})

describe('tty HTTP v2 dispatch', () => {
  it('accepts the v2 attach payload and routes tty/control', async () => {
    const h = harness()
    const handler = createStarhiveApiHandler(
      { tty: h.service } as unknown as StarhiveApiDeps,
      { principal: PRINCIPAL },
    )
    const attached = await handler(
      'tty/attach',
      {
        deviceId: DEVICE,
        workspaceId: WORKSPACE,
        agentSessionId: session.id,
        expectedGeneration: 2,
      },
      new AbortController().signal,
      undefined,
    )
    expect(attached).toMatchObject({ ok: true, value: { attachId: 'att_v2' } })

    const controlled = await handler(
      'tty/control',
      { attachId: 'att_v2', action: 'acquire', inputGeneration: 3 },
      new AbortController().signal,
      undefined,
    )
    expect(controlled).toMatchObject({
      ok: true,
      value: { action: 'acquire', inputGeneration: 3 },
    })
  })
})
