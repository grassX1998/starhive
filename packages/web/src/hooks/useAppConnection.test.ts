import type { DeviceSummary } from '@starhive/protocol'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, ApiError } from '../api/client'
import { PersistentCacheStore, setPersistentCacheForTest } from '../cache/persistentStore'
import type { UiConnection } from '../conn/UiConnection'
import { initialAppState, type Action, type AppState } from '../state/appState'
import { initialWorkspaceV2State, type WorkspaceV2State } from '../state/workspaceState'
import { createInMemoryIdbFactory } from '../test/inMemoryIdb'
import { useAppConnection } from './useAppConnection'

function installDesktopBridge(): void {
  window.__STARHIVE_DESKTOP__ = {
    platform: 'darwin',
    arch: 'arm64',
    getBackendInfo: async () => ({
      platform: 'darwin',
      arch: 'arm64',
      version: '0.28.0',
      isPackaged: true,
      wsBaseUrl: 'ws://127.0.0.1:9999',
      mode: 'attached',
      localBrokerAvailable: true,
    }),
    openExternal: async () => true,
    probeLocalBroker: async () => ({ available: true, brokerRoot: '/tmp/broker' }),
    attachLocalBroker: async () => ({ ok: true }),
    restartHost: async () => ({ ok: true }),
    getUpdateState: async () => ({ status: 'idle' }),
    checkForUpdates: async () => ({ status: 'idle' }),
    installUpdate: async () => undefined,
  }
}

function makeFakeApi(overrides: Partial<ApiClient>): ApiClient {
  return {
    setUnauthorizedHandler: vi.fn(),
    getDevices: vi.fn().mockResolvedValue({ devices: [] }),
    getGatewayInfo: vi.fn().mockResolvedValue({ version: '0.28.0', clientMode: 'attached' }),
    listUpdates: vi.fn().mockResolvedValue({ updates: [] }),
    listArtifacts: vi.fn().mockResolvedValue({ artifacts: [] }),
    getConfig: vi.fn().mockResolvedValue({}),
    listProjects: vi.fn().mockResolvedValue({ supported: true, projects: [] }),
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    ...overrides,
  } as unknown as ApiClient
}

describe('useAppConnection desktop bootstrap backoff retry', () => {
  afterEach(() => {
    cleanup()
    setPersistentCacheForTest(null)
    delete window.__STARHIVE_DESKTOP__
    delete window.__STARHIVE_ANDROID__
  })

  it('retries with backoff on 502/503/network errors in desktop shell without kicking to login page', async () => {
    installDesktopBridge()
    let calls = 0
    const api = makeFakeApi({
      getDevices: vi.fn().mockImplementation(async () => {
        calls += 1
        if (calls === 1) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'local broker is restarting')
        if (calls === 2) throw new ApiError(502, 'BAD_GATEWAY', 'bad gateway')
        if (calls === 3) throw new TypeError('Failed to fetch')
        return { devices: [] }
      }),
    })

    const actions: Action[] = []
    const dispatch = (action: Action) => {
      actions.push(action)
    }
    const wsDispatch = vi.fn()
    const setTerminalRuntime = vi.fn()
    const showToast = vi.fn()
    const clearMenu = vi.fn()
    const now = () => Date.now()
    const stateRef = { current: { ...initialAppState } as AppState }
    const wsRef = { current: { ...initialWorkspaceV2State } as WorkspaceV2State }
    const connectionRef = { current: null as UiConnection | null }
    const connGenRef = { current: 0 }

    renderHook(() =>
      useAppConnection({
        api,
        auth: 'checking',
        bootstrapRetryBaseMs: 10,
        now,
        stateRef,
        wsRef,
        connectionRef,
        connGenRef,
        dispatch,
        wsDispatch,
        setTerminalRuntime,
        showToast,
        clearMenu,
      }),
    )

    // Wait for backoff retries (10ms + 20ms + 40ms) to complete and succeed
    await act(async () => {
      await new Promise(r => setTimeout(r, 180))
    })

    expect(calls).toBe(4)
    expect(actions.some(a => a.type === 'auth' && a.auth === 'login')).toBe(false)
    expect(actions.some(a => a.type === 'auth' && a.auth === 'authed')).toBe(true)
  })

  it('still transitions to login on 401 in desktop shell, and immediately shows login on 503 in plain browser', async () => {
    // 1. Desktop shell receiving explicit 401 -> login (expired)
    installDesktopBridge()
    const api401 = makeFakeApi({
      getDevices: vi.fn().mockRejectedValue(new ApiError(401, 'UNAUTHORIZED', 'expired')),
    })
    const actions401: Action[] = []
    const dispatch401 = (a: Action) => {
      actions401.push(a)
    }
    const wsDispatch401 = vi.fn()
    const setTerm401 = vi.fn()
    const showToast401 = vi.fn()
    const clearMenu401 = vi.fn()
    const stateRef401 = { current: { ...initialAppState } }
    const wsRef401 = { current: { ...initialWorkspaceV2State } }
    const connRef401 = { current: null as UiConnection | null }
    const genRef401 = { current: 0 }
    const now = () => Date.now()
    renderHook(() =>
      useAppConnection({
        api: api401,
        auth: 'checking',
        bootstrapRetryBaseMs: 10,
        now,
        stateRef: stateRef401,
        wsRef: wsRef401,
        connectionRef: connRef401,
        connGenRef: genRef401,
        dispatch: dispatch401,
        wsDispatch: wsDispatch401,
        setTerminalRuntime: setTerm401,
        showToast: showToast401,
        clearMenu: clearMenu401,
      }),
    )
    await act(async () => {
      await new Promise(r => setTimeout(r, 30))
    })
    expect(actions401).toContainEqual({ type: 'auth', auth: 'login', expired: true })

    // 2. Plain browser receiving 503 -> immediate login with network error (no desktop infinite retry)
    cleanup()
    delete window.__STARHIVE_DESKTOP__
    const getDevicesBrowser = vi
      .fn()
      .mockRejectedValue(new ApiError(503, 'SERVICE_UNAVAILABLE', 'unavailable'))
    const apiBrowser = makeFakeApi({ getDevices: getDevicesBrowser })
    const actionsBrowser: Action[] = []
    const dispatchBrowser = (a: Action) => {
      actionsBrowser.push(a)
    }
    const wsDispatchBrowser = vi.fn()
    const setTermBrowser = vi.fn()
    const showToastBrowser = vi.fn()
    const clearMenuBrowser = vi.fn()
    const stateRefBrowser = { current: { ...initialAppState } }
    const wsRefBrowser = { current: { ...initialWorkspaceV2State } }
    const connRefBrowser = { current: null as UiConnection | null }
    const genRefBrowser = { current: 0 }
    renderHook(() =>
      useAppConnection({
        api: apiBrowser,
        auth: 'checking',
        bootstrapRetryBaseMs: 10,
        now,
        stateRef: stateRefBrowser,
        wsRef: wsRefBrowser,
        connectionRef: connRefBrowser,
        connGenRef: genRefBrowser,
        dispatch: dispatchBrowser,
        wsDispatch: wsDispatchBrowser,
        setTerminalRuntime: setTermBrowser,
        showToast: showToastBrowser,
        clearMenu: clearMenuBrowser,
      }),
    )
    await act(async () => {
      await new Promise(r => setTimeout(r, 40))
    })
    expect(getDevicesBrowser).toHaveBeenCalledTimes(1)
    expect(actionsBrowser).toContainEqual({ type: 'auth', auth: 'login' })
  })

  it('retries with backoff on Android cold start 502 and triggers immediate retry on app resume or manual retry', async () => {
    const resumeListeners = new Set<() => void>()
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({
        version: '0.168.0',
        wsBaseUrl: 'ws://127.0.0.1:41234',
        mode: 'paired',
      }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({
        checked: true,
        reachable: false,
        mode: 'embedded',
        embeddedAvailable: true,
        hint: '正在接入内嵌安全网络…',
      }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
      onAppResume: listener => {
        resumeListeners.add(listener)
        return () => resumeListeners.delete(listener)
      },
    }

    let calls = 0
    const api = makeFakeApi({
      getDevices: vi.fn().mockImplementation(async () => {
        calls += 1
        if (calls <= 2) throw new ApiError(502, 'BAD_GATEWAY', 'tsnet starting')
        return { devices: [] }
      }),
    })

    const actions: Action[] = []
    const dispatch = (action: Action) => {
      actions.push(action)
    }
    const wsDispatch = vi.fn()
    const setTerminalRuntime = vi.fn()
    const showToast = vi.fn()
    const clearMenu = vi.fn()
    const now = () => Date.now()
    const stateRef = { current: { ...initialAppState } as AppState }
    const wsRef = { current: { ...initialWorkspaceV2State } as WorkspaceV2State }
    const connectionRef = { current: null as UiConnection | null }
    const connGenRef = { current: 0 }

    const { result } = renderHook(() =>
      useAppConnection({
        api,
        auth: 'checking',
        // Use long backoff so only onAppResume / manual retry can fire immediately within test window
        bootstrapRetryBaseMs: 30_000,
        now,
        stateRef,
        wsRef,
        connectionRef,
        connGenRef,
        dispatch,
        wsDispatch,
        setTerminalRuntime,
        showToast,
        clearMenu,
      }),
    )

    await act(async () => {
      await new Promise(r => setTimeout(r, 30))
    })
    expect(calls).toBe(1)
    expect(result.current.bootstrapRetry.attempt).toBe(1)
    expect(result.current.bootstrapRetry.nextRetryAt).not.toBeNull()
    expect(actions.some(a => a.type === 'auth' && a.auth === 'login')).toBe(false)

    // App resumes from background -> immediately triggers 2nd attempt (still 502)
    await act(async () => {
      resumeListeners.forEach(fn => fn())
      await new Promise(r => setTimeout(r, 30))
    })
    expect(calls).toBe(2)
    expect(result.current.bootstrapRetry.attempt).toBe(2)

    // Manual retry triggers 3rd attempt -> succeeds and enters authed
    await act(async () => {
      result.current.retryBootstrap()
      await new Promise(r => setTimeout(r, 30))
    })
    expect(calls).toBe(3)
    expect(result.current.bootstrapRetry.attempt).toBe(0)
    expect(actions.some(a => a.type === 'auth' && a.auth === 'authed')).toBe(true)
    expect(actions.some(a => a.type === 'auth' && a.auth === 'login')).toBe(false)
  })

  it('冷启动命中 IDB 有效工作区与快照时托管壳乐观放行，401 回落登录、unpaired 切回配对，普通浏览器不乐观放行', async () => {
    const cachedDevice = {
      deviceId: 'dev-cached',
      hostname: 'mac-mini',
      os: 'darwin',
      arch: 'arm64',
      version: '0.28.0',
      status: 'online',
      lastSeenAt: '2026-12-29T00:00:00.000Z',
    } as DeviceSummary

    const seedStore = async (): Promise<PersistentCacheStore> => {
      const store = new PersistentCacheStore({ idbFactory: createInMemoryIdbFactory(), writeDebounceMs: 10 })
      await store.setActiveWorkspaceId('ws-optimistic')
      await store.patchMeta({ devicesSnapshot: [cachedDevice] })
      setPersistentCacheForTest(store)
      return store
    }

    const makeStableHookArgs = (
      api: ApiClient,
      actions: Action[],
      opts?: { wsDispatch?: ReturnType<typeof vi.fn>; connectionRef?: { current: UiConnection | null } },
    ) => ({
      api,
      auth: 'checking' as const,
      bootstrapRetryBaseMs: 30_000,
      now: () => Date.now(),
      stateRef: { current: { ...initialAppState } },
      wsRef: { current: { ...initialWorkspaceV2State } },
      connectionRef: opts?.connectionRef ?? { current: null as UiConnection | null },
      connGenRef: { current: 0 },
      dispatch: (a: Action) => {
        actions.push(a)
      },
      wsDispatch: opts?.wsDispatch ?? vi.fn(),
      setTerminalRuntime: vi.fn(),
      showToast: vi.fn(),
      clearMenu: vi.fn(),
    })

    // 1. Android 托管壳：getDevices 首次 502，仍立刻从 IDB 乐观进入 authed 并记录 firstFailedAt + optimisticAuthed
    await seedStore()
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: async () => ({ version: '0.168.0', wsBaseUrl: 'ws://127.0.0.1:41234', mode: 'paired' }),
      scanQrCode: async () => null,
      probeTailnet: async () => ({ checked: true, reachable: false, mode: 'embedded' }),
      openExternal: async () => true,
      checkForUpdates: async () => ({ status: 'idle' }),
      installUpdate: async () => undefined,
    }
    let rejectOrResolve: ((err?: unknown) => void) | undefined
    const apiAndroid = makeFakeApi({
      getDevices: vi.fn().mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectOrResolve = reject
          }),
      ),
    })
    const actionsA: Action[] = []
    const wsDispatchA = vi.fn()
    const argsA = makeStableHookArgs(apiAndroid, actionsA, { wsDispatch: wsDispatchA })
    const { result: resA } = renderHook(() => useAppConnection(argsA))

    await waitFor(() => expect(actionsA).toContainEqual({ type: 'auth', auth: 'authed' }))
    expect(wsDispatchA).toHaveBeenCalledWith({ type: 'devices', devices: [cachedDevice] })
    expect(resA.current.bootstrapRetry.optimisticAuthed).toBe(true)

    // 后台 502 失败后保持乐观态并记录 firstFailedAt
    await act(async () => {
      rejectOrResolve?.(new ApiError(502, 'BAD_GATEWAY', 'tsnet warming'))
      await Promise.resolve()
    })
    await waitFor(() => expect(resA.current.bootstrapRetry.attempt).toBe(1))
    expect(resA.current.bootstrapRetry.optimisticAuthed).toBe(true)
    expect(typeof resA.current.bootstrapRetry.firstFailedAt).toBe('number')

    // 2. 后台返回 401：安全回落 login (expired: true) 并关闭连接
    cleanup()
    await seedStore()
    const fakeConnDispose = vi.fn()
    const connRef401 = { current: { dispose: fakeConnDispose } as unknown as UiConnection | null }
    let reject401: ((err: unknown) => void) | undefined
    const api401 = makeFakeApi({
      getDevices: vi.fn().mockImplementation(
        () =>
          new Promise((_, reject) => {
            reject401 = reject
          }),
      ),
    })
    const actions401: Action[] = []
    const args401 = makeStableHookArgs(api401, actions401, { connectionRef: connRef401 })
    renderHook(() => useAppConnection(args401))
    await waitFor(() => expect(actions401).toContainEqual({ type: 'auth', auth: 'authed' }))
    await act(async () => {
      reject401?.(new ApiError(401, 'UNAUTHORIZED', 'expired'))
      await Promise.resolve()
    })
    await waitFor(() => expect(actions401).toContainEqual({ type: 'auth', auth: 'login', expired: true }))
    expect(fakeConnDispose).toHaveBeenCalledTimes(1)

    // 3. 后台返回 clientMode: 'unpaired'：写入 gatewayInfo.clientMode = 'unpaired'
    cleanup()
    await seedStore()
    const apiUnpaired = makeFakeApi({
      getDevices: vi.fn().mockResolvedValue({ devices: [] }),
      getGatewayInfo: vi.fn().mockResolvedValue({ version: '0.168.0', clientMode: 'unpaired' }),
    })
    const actionsUnpaired: Action[] = []
    const argsUnpaired = makeStableHookArgs(apiUnpaired, actionsUnpaired)
    renderHook(() => useAppConnection(argsUnpaired))
    await waitFor(() =>
      expect(actionsUnpaired).toContainEqual({
        type: 'gateway-info',
        info: { version: '0.168.0', clientMode: 'unpaired' },
      }),
    )

    // 4. 非托管壳（plain browser）：即使 IDB 有缓存也不乐观放行
    cleanup()
    delete window.__STARHIVE_ANDROID__
    await seedStore()
    const apiPending = makeFakeApi({
      getDevices: vi.fn(() => new Promise<{ devices: DeviceSummary[] }>(() => undefined)),
    })
    const actionsBrowser: Action[] = []
    const argsBrowser = makeStableHookArgs(apiPending, actionsBrowser)
    renderHook(() => useAppConnection(argsBrowser))
    await act(async () => {
      await new Promise(r => setTimeout(r, 30))
    })
    expect(actionsBrowser.some(a => a.type === 'auth' && a.auth === 'authed')).toBe(false)
  })
})
