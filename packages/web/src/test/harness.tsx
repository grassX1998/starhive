import type {
  ArtifactInfo,
  BotListResponse,
  ConfigResponse,
  CreateSessionRequest,
  DeviceSummary,
  Project,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'

import { App } from '../App'
import type { ApiClient } from '../api/client'
import type { GatewayWorkspaceInfo } from '../api/types'
import { ProjectsApi } from '../api/projects'
import { ApiTransport } from '../api/transport'
import type { SocketLike } from '../conn/types'
import { NOW, iso, makeArtifact, makeConfig, makeDevice, makeSession, makeUpdate } from './fixtures'

/** 测试用项目列表 REST 服务：GET/POST/DELETE /api/projects。 */
export interface ProjectServer {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>
  projects: Project[]
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function createProjectServer(
  initial: Project[] = [],
  mode: 'supported' | 'unsupported' = 'supported',
): ProjectServer {
  const projects = [...initial]
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : String(input)
    if (!url.endsWith('/api/projects')) return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } })
    if (mode === 'unsupported') {
      return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'not found' } })
    }
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET') return jsonResponse(200, { projects })
    if (method === 'POST') {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { deviceId: string; path: string }) : undefined
      if (body === undefined) return jsonResponse(400, { error: { code: 'BAD_REQUEST', message: 'body' } })
      const existing = projects.find(
        project => project.deviceId === body.deviceId && project.path === body.path,
      )
      if (existing !== undefined) return jsonResponse(200, { project: existing })
      const project: Project = { deviceId: body.deviceId, path: body.path, addedAt: iso(0) }
      projects.push(project)
      return jsonResponse(200, { project })
    }
    if (method === 'DELETE') {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { deviceId: string; path: string }) : undefined
      if (body !== undefined) {
        const index = projects.findIndex(
          project => project.deviceId === body.deviceId && project.path === body.path,
        )
        if (index >= 0) projects.splice(index, 1)
      }
      return jsonResponse(200, { ok: true })
    }
    return jsonResponse(405, { error: { code: 'BAD_REQUEST', message: 'method' } })
  }
  return { fetchImpl, projects }
}

function deriveProjects(
  devices: DeviceSummary[],
  sessions: Record<string, SessionInfo[]>,
): Project[] {
  const projects: Project[] = []
  const seen = new Set<string>()
  for (const device of devices) {
    for (const session of sessions[device.deviceId] ?? []) {
      const cwd = session.cwd
      if (!cwd.startsWith('/') || cwd === device.home) continue
      const key = `${device.deviceId}\u0000${cwd}`
      if (seen.has(key)) continue
      seen.add(key)
      projects.push({ deviceId: device.deviceId, path: cwd, addedAt: iso(-120_000) })
    }
  }
  return projects
}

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
  /** 显式项目列表；缺省时按会话 cwd 推导（便于旧测试直接有项目）。 */
  projects?: Project[]
  projectMode?: 'supported' | 'unsupported'
  updates?: UpdateRecord[]
  artifacts?: ArtifactInfo[]
  config?: ConfigResponse
  gatewayVersion?: string
  gatewayUpdate?: string | null
  gatewayTls?: { caFingerprint: string; serverPin: string; caUrl: string }
  /** 默认按 Zero-Hub 注入 root 可写工作区；传 `null` 可模拟未就绪/降级缺 `workspace` 场景。 */
  gatewayWorkspace?: GatewayWorkspaceInfo | null
  installCommand?: string
  githubReleases?: import('@starhive/protocol').GitHubReleasesResponse
}

export function createFakeApi(options: FakeApiOptions = {}) {
  const devices = options.devices ?? [makeDevice()]
  const sessions: Record<string, SessionInfo[]> = options.sessions ?? {
    'd-1': [makeSession()],
  }
  const projectServer = createProjectServer(
    options.projects ?? deriveProjects(devices, sessions),
    options.projectMode ?? 'supported',
  )
  let config = options.config ?? makeConfig()
  const gatewayVersion = options.gatewayVersion ?? '0.1.1'
  const gatewayUpdate = options.gatewayUpdate === undefined ? '0.1.2' : options.gatewayUpdate
  const gatewayWorkspace: GatewayWorkspaceInfo | undefined =
    options.gatewayWorkspace === null
      ? undefined
      : (options.gatewayWorkspace ?? {
          workspaceId: 'ws-test',
          deviceId: devices[0]?.deviceId ?? 'd-1',
          role: 'root',
          canWrite: true,
        })

  let githubState: import('@starhive/protocol').GitHubReleasesResponse = options.githubReleases ?? {
    source: {
      enabled: true,
      repo: 'grassX1998/starhive',
      apiBaseUrl: 'https://api.github.com',
      pollIntervalMs: 900_000,
      includePrerelease: false,
      hasToken: false,
    },
    syncing: false,
    releases: [],
    autoUpdate: {
      gateway: false,
      devices: Object.fromEntries(devices.map(d => [d.deviceId, false])),
    },
  }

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
      ...(gatewayWorkspace === undefined ? {} : { workspace: gatewayWorkspace }),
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
    getGitHubReleases: vi.fn(async () => githubState),
    updateReleaseSource: vi.fn(
      async (patch: import('@starhive/protocol').ReleaseSourceUpdateRequest) => {
        const nextSource = {
          ...githubState.source,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.repo !== undefined ? { repo: patch.repo } : {}),
          ...(patch.apiBaseUrl !== undefined ? { apiBaseUrl: patch.apiBaseUrl } : {}),
          ...(patch.pollIntervalMs !== undefined ? { pollIntervalMs: patch.pollIntervalMs } : {}),
          ...(patch.includePrerelease !== undefined
            ? { includePrerelease: patch.includePrerelease }
            : {}),
          ...(patch.token !== undefined ? { hasToken: patch.token !== '' } : {}),
        }
        if (patch.proxyUrl === '') {
          delete nextSource.proxyUrl
        } else if (patch.proxyUrl !== undefined) {
          nextSource.proxyUrl = patch.proxyUrl
        }
        githubState = { ...githubState, source: nextSource }
        return { source: nextSource }
      },
    ),
    syncGitHubReleases: vi.fn(async () => {
      githubState = { ...githubState, lastSyncedAt: iso(0) }
      return { importedCount: 0, notModified: false, state: githubState }
    }),
    setAutoUpdate: vi.fn(async (target: string, enabled: boolean) => {
      githubState = {
        ...githubState,
        autoUpdate:
          target === 'gateway'
            ? { ...githubState.autoUpdate, gateway: enabled }
            : {
                ...githubState.autoUpdate,
                devices: { ...githubState.autoUpdate.devices, [target]: enabled },
              },
      }
      return { autoUpdate: githubState.autoUpdate }
    }),
    createJoinToken: vi.fn(async () => ({
      token: 'sj_test_token',
      expiresAt: iso(3600_000),
      ...(options.installCommand === undefined ? {} : { installCommand: options.installCommand }),
    })),
    listProjects: vi.fn(() =>
      new ProjectsApi(
        new ApiTransport({ fetchImpl: (input, init) => projectServer.fetchImpl(input, init) })
          .request,
      ).listProjects(),
    ),
    addProject: vi.fn((deviceId: string, path: string) =>
      new ProjectsApi(
        new ApiTransport({ fetchImpl: (input, init) => projectServer.fetchImpl(input, init) })
          .request,
      ).addProject(deviceId, path),
    ),
    removeProject: vi.fn((deviceId: string, path: string) =>
      new ProjectsApi(
        new ApiTransport({ fetchImpl: (input, init) => projectServer.fetchImpl(input, init) })
          .request,
      ).removeProject(deviceId, path),
    ),
    bots: {
      listBots: vi.fn(async (): Promise<BotListResponse> => ({
        bots: [],
      })),
      upsertBot: vi.fn(),
      archiveBot: vi.fn(),
    },
    setUnauthorizedHandler: vi.fn(),
  }
  return { ...api, projectServer }
}

export type FakeApi = ReturnType<typeof createFakeApi>

export interface RenderAppResult {
  api: FakeApi
  sockets: FakeSocket[]
}

export function renderApp(api: FakeApi, now = NOW): RenderAppResult {
  if (typeof window !== 'undefined' && window.localStorage.getItem('starhive.v2.sidebarTab') === null) {
    window.localStorage.setItem('starhive.v2.sidebarTab', 'hosts')
  }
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

/**
 * v2：当前项目工作区挂载后会自动为该项目的活动 shell 发起 term.open。
 * 这里等待并回应第一个终端 attach；需要特定会话时由调用方断言 body。
 */
export async function openFirstSession(
  sockets: FakeSocket[],
  _label?: RegExp,
  channel = 1,
): Promise<FakeSocket> {
  const socket = sockets[sockets.length - 1]
  if (socket === undefined) throw new Error('socket missing')
  await waitFor(() => expect(socket.pending('term.open')).toBeDefined())
  await act(async () => {
    socket.respond('term.open', { channel })
  })
  return socket
}

/** 底部 shell 标签条里的终端标签（与编辑器子标签区分）。 */
export function terminalTabs(): HTMLElement[] {
  const list = screen.queryByRole('tablist', { name: '项目终端' })
  return list === null ? [] : within(list).queryAllByRole('tab')
}

export function terminalTablist(): HTMLElement {
  return screen.getByRole('tablist', { name: '项目终端' })
}

/** 点击侧栏项目行（按标题完整路径或可见名称），等待该项目活动 shell attach。 */
export async function openProject(
  sockets: FakeSocket[],
  title: string | RegExp,
  channel = 1,
): Promise<FakeSocket> {
  const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
  const row = await within(sidebar).findByTitle(title)
  act(() => {
    row.click()
  })
  return openFirstSession(sockets, undefined, channel)
}
