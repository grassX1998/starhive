import type {
  ArtifactInfo,
  ConfigResponse,
  CreateSessionRequest,
  DeviceSummary,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'

import { App } from '../App'
import type { ApiClient } from '../api/client'
import type { SocketLike } from '../conn/UiConnection'
import { NOW, iso, makeArtifact, makeConfig, makeDevice, makeSession, makeUpdate } from './fixtures'

export class FakeSocket implements SocketLike {
  static instances: FakeSocket[] = []
  readonly url: string
  readyState = 0
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  readonly sent: Array<string | Uint8Array> = []
  private readonly answered = new Set<string | number>()

  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data)
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.(new Event('close') as CloseEvent)
  }

  open(): void {
    if (this.readyState === 1) return
    this.readyState = 1
    this.onopen?.(new Event('open'))
  }

  serverClose(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.(new Event('close') as CloseEvent)
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent)
  }

  receiveBinary(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes } as MessageEvent)
  }

  requests(): Array<{ t: 'req'; id: number; op: string; body: Record<string, unknown> }> {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .map(item => JSON.parse(item) as { t: 'req'; id: number; op: string; body: Record<string, unknown> })
  }

  request(op: string): { t: 'req'; id: number; op: string; body: Record<string, unknown> } | undefined {
    return [...this.requests()].reverse().find(frame => frame.op === op)
  }

  pending(op: string): { t: 'req'; id: number; op: string; body: Record<string, unknown> } | undefined {
    return [...this.requests()]
      .reverse()
      .find(frame => frame.op === op && !this.answered.has(frame.id))
  }

  respond(op: string, body: unknown): void {
    const frame = this.pending(op)
    if (frame === undefined) throw new Error(`no pending request for ${op}`)
    this.answered.add(frame.id)
    this.receive({ t: 'res', id: frame.id, ok: true, body })
  }

  respondError(op: string, code: string, message = 'failed'): void {
    const frame = this.pending(op)
    if (frame === undefined) throw new Error(`no pending request for ${op}`)
    this.answered.add(frame.id)
    this.receive({ t: 'res', id: frame.id, ok: false, error: { code, message } })
  }

  event(op: string, body: unknown): void {
    this.receive({ t: 'evt', op, body })
  }
}

export interface FakeApiOptions {
  devices?: DeviceSummary[]
  sessions?: Record<string, SessionInfo[]>
  updates?: UpdateRecord[]
  artifacts?: ArtifactInfo[]
  config?: ConfigResponse
  gatewayVersion?: string
  gatewayUpdate?: string | null
  gatewayTls?: { caFingerprint: string; serverPin: string; caUrl: string }
  installCommand?: string
}

export function createFakeApi(options: FakeApiOptions = {}) {
  const devices = options.devices ?? [makeDevice()]
  const sessions: Record<string, SessionInfo[]> = options.sessions ?? {
    'd-1': [makeSession()],
  }
  let config = options.config ?? makeConfig()
  const gatewayVersion = options.gatewayVersion ?? '0.1.1'
  const gatewayUpdate = options.gatewayUpdate === undefined ? '0.1.2' : options.gatewayUpdate

  const api = {
    getDevices: vi.fn(async () => ({ devices })),
    removeDevice: vi.fn(async () => ({ removed: true as const })),
    login: vi.fn(async () => ({ expiresAt: iso(12 * 3600_000) })),
    logout: vi.fn(async () => ({ ok: true as const })),
    getGatewayInfo: vi.fn(async () => ({
      version: gatewayVersion,
      protocol: 1,
      startedAt: iso(-3600_000),
      ...(gatewayUpdate === null ? {} : { updateAvailable: { version: gatewayUpdate } }),
      ...(options.gatewayTls === undefined ? {} : { tls: options.gatewayTls }),
    })),
    listUpdates: vi.fn(async () => ({ updates: options.updates ?? [] })),
    listArtifacts: vi.fn(async () => ({ artifacts: options.artifacts ?? [] })),
    getConfig: vi.fn(async () => config),
    updateConfig: vi.fn(async (params: ConfigResponse['params']) => {
      config = { rev: config.rev + 1, params: { ...config.params, ...params } }
      return config
    }),
    reloadConfig: vi.fn(async () => config),
    listSessions: vi.fn(async (deviceId: string) => ({ sessions: sessions[deviceId] ?? [] })),
    createSession: vi.fn(async (deviceId: string, body: CreateSessionRequest) => {
      const session = makeSession({
        name: body.name ?? `${body.kind}-abc123-def456`,
        kind: body.kind,
        cwd: body.cwd,
      })
      sessions[deviceId] = [...(sessions[deviceId] ?? []), session]
      return { session }
    }),
    killSession: vi.fn(async () => ({ ok: true as const })),
    exec: vi.fn(async () => ({ execId: 'exec-1' })),
    killExec: vi.fn(async () => ({ ok: true as const })),
    createUpdate: vi.fn(async (target: string, version: string) => ({
      update: makeUpdate({ target, from: '0.1.1', to: version, status: 'pending' }),
    })),
    uploadArtifact: vi.fn(async () => ({ artifact: makeArtifact() })),
    createJoinToken: vi.fn(async () => ({
      token: 'sj_test_token',
      expiresAt: iso(3600_000),
      ...(options.installCommand === undefined ? {} : { installCommand: options.installCommand }),
    })),
    setUnauthorizedHandler: vi.fn(),
  }
  return api
}

export type FakeApi = ReturnType<typeof createFakeApi>

export interface RenderAppResult {
  api: FakeApi
  sockets: FakeSocket[]
}

export function renderApp(api: FakeApi, now = NOW): RenderAppResult {
  const sockets: FakeSocket[] = []
  render(
    <App
      api={api as unknown as ApiClient}
      createSocket={url => {
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      }}
      now={() => now}
      reconnectBaseMs={10}
    />,
  )
  return { api, sockets }
}

export async function waitForMain(): Promise<void> {
  await screen.findByRole('button', { name: /搜索或运行命令/ })
}

export async function waitForLogin(): Promise<void> {
  await screen.findByRole('heading', { name: '登录 starhive' })
}

export async function waitForSocket(
  sockets: FakeSocket[],
  count = 1,
): Promise<FakeSocket> {
  await waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(count))
  const socket = sockets[count - 1]
  if (socket === undefined) throw new Error('socket was not created')
  return socket
}

export async function subscribe(
  sockets: FakeSocket[],
  devices: DeviceSummary[],
  count = 1,
): Promise<FakeSocket> {
  const socket = await waitForSocket(sockets, count)
  act(() => socket.open())
  await waitFor(() => expect(socket.request('devices.subscribe')).toBeDefined())
  await act(async () => {
    socket.respond('devices.subscribe', { devices })
  })
  await waitFor(() => expect(screen.queryByText('重连中…')).not.toBeInTheDocument())
  return socket
}

export async function resume(
  sockets: FakeSocket[],
  body: {
    devices: DeviceSummary[]
    updates?: UpdateRecord[]
    terminals: Array<{ deviceId: string; session: string; channel: number }>
    failedTerminals?: Array<{
      deviceId: string
      session: string
      error: { code: string; message: string }
    }>
  },
  count = 2,
): Promise<FakeSocket> {
  const socket = await waitForSocket(sockets, count)
  act(() => socket.open())
  await waitFor(() => expect(socket.pending('resume')).toBeDefined())
  await act(async () => {
    socket.respond('resume', {
      devices: body.devices,
      updates: body.updates ?? [],
      terminals: body.terminals,
      ...(body.failedTerminals === undefined ? {} : { failedTerminals: body.failedTerminals }),
    })
  })
  return socket
}

export async function openFirstSession(
  sockets: FakeSocket[],
  label: RegExp,
  channel = 1,
): Promise<FakeSocket> {
  const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
  const session = await within(sidebar).findByText(label)
  act(() => {
    session.click()
  })
  const socket = sockets[sockets.length - 1]
  if (socket === undefined) throw new Error('socket missing')
  await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
  await act(async () => {
    socket.respond('term.open', { channel })
  })
  await waitFor(() =>
    expect(screen.getAllByRole('tab').some(tab => tab.getAttribute('aria-selected') === 'true')).toBe(
      true,
    ),
  )
  return socket
}
