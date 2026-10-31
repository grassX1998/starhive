import { describe, expect, it } from 'vitest'
import type { ConnectionRpc } from '../client-context'
import {
  ENROLLMENT_REVEAL_PATH,
  StarhiveApiError,
  createStarhiveApi,
} from './client'

function fakeRpc(values: Record<string, unknown> = {}): {
  rpc: ConnectionRpc
  calls: { readonly endpoint: string; readonly payload: unknown }[]
} {
  const calls: { endpoint: string; payload: unknown }[] = []
  const rpc = {
    call: async (_channel: string, _endpoint: string, payload: unknown) => {
      const envelope = payload as { endpoint?: string; payload?: unknown }
      const endpoint = envelope.endpoint ?? ''
      calls.push({ endpoint, payload: envelope.payload })
      return { ok: true, value: values[endpoint] ?? {} }
    },
  } as unknown as ConnectionRpc
  return { rpc, calls }
}

describe('starhive api enrollment/gateway surface', () => {
  it('maps enrollment ticket calls to their dispatcher endpoints', async () => {
    const { rpc, calls } = fakeRpc({
      'enrollment-tickets/create': {
        ticketId: 'tkt_1',
        expiresAt: '2026-10-31T00:15:00.000Z',
        state: 'issued',
        purpose: 'join',
      },
    })
    const api = createStarhiveApi(rpc)
    const created = await api.enrollmentTicketCreate({ requestKey: 'k1', name: 'laptop' })
    expect(created.ticketId).toBe('tkt_1')
    expect(calls).toEqual([
      { endpoint: 'enrollment-tickets/create', payload: { requestKey: 'k1', name: 'laptop' } },
    ])

    await api.enrollmentTicketsList()
    await api.enrollmentTicketGet('tkt_1')
    await api.enrollmentTicketRevoke({ requestKey: 'r1', ticketId: 'tkt_1' })
    expect(calls.slice(1)).toEqual([
      { endpoint: 'enrollment-tickets/list', payload: {} },
      { endpoint: 'enrollment-tickets/get', payload: { ticketId: 'tkt_1' } },
      { endpoint: 'enrollment-tickets/revoke', payload: { requestKey: 'r1', ticketId: 'tkt_1' } },
    ])
  })

  it('uses raw same-origin fetch for one-shot reveal and never an RPC envelope', async () => {
    const { rpc, calls } = fakeRpc()
    const fetched: { url: string; init: RequestInit | undefined }[] = []
    const api = createStarhiveApi(rpc, {
      fetch: (async (url: string, init?: RequestInit) => {
        fetched.push({ url, init })
        return new Response('bash --noprofile --norc -c ...', {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        })
      }) as typeof fetch,
    })

    const command = await api.revealEnrollmentCommand({ requestKey: 'r1', ticketId: 'tkt_1' })
    expect(command).toContain('bash --noprofile')
    expect(calls).toEqual([])
    expect(fetched[0]?.url).toBe(ENROLLMENT_REVEAL_PATH)
    expect(fetched[0]?.init?.method).toBe('POST')
    expect(fetched[0]?.init?.body).toBe(JSON.stringify({ requestKey: 'r1', ticketId: 'tkt_1' }))
  })

  it('turns a JSON reveal failure into a stable StarhiveApiError', async () => {
    const { rpc } = fakeRpc()
    const api = createStarhiveApi(rpc, {
      fetch: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: 'TICKET_ALREADY_REVEALED', message: 'shown once', details: {} },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    })
    await expect(
      api.revealEnrollmentCommand({ requestKey: 'r1', ticketId: 'tkt_1' }),
    ).rejects.toMatchObject({ code: 'TICKET_ALREADY_REVEALED' })
  })

  it('rejects an empty reveal body without claiming a command', async () => {
    const { rpc } = fakeRpc()
    const api = createStarhiveApi(rpc, {
      fetch: (async () => new Response('', { status: 200 })) as typeof fetch,
    })
    await expect(
      api.revealEnrollmentCommand({ requestKey: 'r1', ticketId: 'tkt_1' }),
    ).rejects.toBeInstanceOf(StarhiveApiError)
  })

  it('maps gateway reads and OTA mutations to WP11/WP08 endpoints', async () => {
    const { rpc, calls } = fakeRpc({
      'gateways/list': { gateways: [{ id: 'gw_local' }] },
      'gateways/status': { gateway: { id: 'gw_local' }, state: 'ready', rebootPersistent: true, checks: [] },
      'deployments/uninstall': { id: 'op_1', kind: 'uninstall' },
    })
    const api = createStarhiveApi(rpc)
    await api.gatewaysList()
    await api.gatewayStatus('gw_local')
    await api.deploymentsUpgrade({
      requestKey: 'u1',
      deviceId: 'dev_1',
      toolchainManifestId: 'm1',
    })
    await api.deploymentsRollback({
      requestKey: 'r1',
      deviceId: 'dev_1',
      releaseDigest: 'a'.repeat(64),
    })
    await api.deploymentsUninstall({ requestKey: 'x1', deviceId: 'dev_1', purge: true })
    expect(calls.map((call) => call.endpoint)).toEqual([
      'gateways/list',
      'gateways/status',
      'deployments/upgrade',
      'deployments/rollback',
      'deployments/uninstall',
    ])
  })

  it('removed the SSH/credential four-field methods from the client surface', () => {
    const { rpc } = fakeRpc()
    const api = createStarhiveApi(rpc)
    for (const key of [
      'devicesEnroll',
      'devicesCredentialsSet',
      'devicesCredentialsClear',
      'sshTargets',
    ]) {
      expect(Object.keys(api)).not.toContain(key)
    }
  })
})
