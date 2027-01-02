import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'

import {
  getAgentPlugin,
  type EngineAuthStatus,
  type EngineLoginMethod,
  type EngineLoginSessionSnapshot,
  type EngineLoginSessionStatus,
  type EngineName,
  type EngineStatusMap,
} from '@starhive/protocol'

import { probeManagedAccountAuth } from '../accounts/store.js'
import { silentLogger, type Logger } from '../log.js'
import { probeAllLocalEngineAuth, probeLocalEngineAuth } from './auth.js'
import type { EngineManager } from './installer.js'
import {
  agyCredMtimeMs,
  createBrowserShim,
  defaultForwardLoopback,
  defaultSpawnPty,
  readLastShimUrl,
  type LoginPtyProcess,
  type LoginPtySpawner,
  type LoopbackForwarder,
} from './login/browserShim.js'
import {
  extractDeviceCode,
  extractHttpsUrls,
  extractLocalCallbackPort,
  parseMatchingLoopbackCallback,
  sanitizeTerminalError,
  selectPreferredPtyUrl,
  stripAnsi,
} from './login/parsers.js'
import {
  agyGeminiCredMtimeMs,
  applyAccountLoginOverrides,
  buildEngineLoginEnv,
  needsDeviceCodeBeforeReady,
  persistManagedAccountMeta,
  resolveAccountLoginTarget,
  resolveLoginSpec,
  shouldAutoSendEnter,
  type AccountLoginTarget,
  type EngineLoginStartOptions,
  type ResolvedLoginSpec,
} from './login/specs.js'
import type { SystemEngineProbe } from './system.js'

export type { LoginPtyProcess, LoginPtySpawner, LoopbackForwarder } from './login/browserShim.js'
export type { AccountLoginTarget, EngineLoginStartOptions } from './login/specs.js'
export {
  extractDeviceCode,
  extractHttpsUrls,
  extractLocalCallbackPort,
  parseMatchingLoopbackCallback,
  stripAnsi,
} from './login/parsers.js'

export interface EngineLoginManagerOptions {
  home: string
  /** Broker 根目录；用于按 accountId 隔离写入 `<root>/state/accounts/<id>/`。 */
  root?: string
  toolsEnv?: NodeJS.ProcessEnv
  engines?: EngineManager | null
  systemEngines?: SystemEngineProbe | null
  logger?: Logger
  /** 会话超时时间，默认 10 分钟。 */
  sessionTtlMs?: number
  /** 测试可注入 PTY 构造器。 */
  spawnPty?: LoginPtySpawner
  /** 测试可注入 loopback 回调转发。 */
  forwardLoopback?: LoopbackForwarder
  /** 测试可注入本机/托管账号登录态探测。 */
  probeAuth?: (engine: EngineName, target?: AccountLoginTarget) => Promise<EngineAuthStatus>
  /** 测试可注入全引擎登录态探测。 */
  probeAllAuth?: () => Promise<Record<EngineName, EngineAuthStatus>>
  /** 测试可注入启动后自动按键延迟（默认 120ms）。 */
  autoKeyDelayMs?: number
  /** 测试可注入认证轮询间隔（默认 1200ms）。 */
  authPollIntervalMs?: number
  /** 运行平台；默认 process.platform（测试可注入）。 */
  platform?: NodeJS.Platform
}

export interface EngineLoginPollResult {
  session: EngineLoginSessionSnapshot
  engines?: EngineStatusMap
}

export interface EngineLoginManager {
  start(
    engine: EngineName,
    method?: EngineLoginMethod,
    startOptions?: EngineLoginStartOptions,
  ): Promise<EngineLoginSessionSnapshot>
  poll(sessionId: string): Promise<EngineLoginPollResult>
  submit(sessionId: string, input: string): Promise<EngineLoginSessionSnapshot>
  cancel(sessionId: string): Promise<void>
  stopAll(): void
}

export class EngineLoginError extends Error {
  readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'INTERNAL'

  constructor(code: 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'INTERNAL', message: string) {
    super(message)
    this.name = 'EngineLoginError'
    this.code = code
  }
}

const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000
const DEFAULT_AUTO_KEY_DELAY_MS = 120
const DEFAULT_AUTH_POLL_INTERVAL_MS = 1_200
const MAX_PTY_BUFFER_CHARS = 48_000
const FINISHED_SESSION_RETENTION_MS = 5 * 60 * 1000

interface ActiveLoginSession {
  sessionId: string
  sessionKey: string
  engine: EngineName
  accountTarget?: AccountLoginTarget
  spec: ResolvedLoginSpec
  status: EngineLoginSessionStatus
  authUrl?: string
  ptyUrl?: string
  shimUrl?: string
  userCode?: string
  localCallbackPort?: number
  message?: string
  error?: string
  auth?: EngineAuthStatus
  startedAt: number
  updatedAt: number
  ptyProcess: LoginPtyProcess | null
  shimDir: string | null
  urlFile: string | null
  rawBuffer: string
  autoEnterSent: boolean
  hadAuthBefore: boolean
  agyMtimeBefore: number
  ttlTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setInterval> | null
  cleanupTimer: ReturnType<typeof setTimeout> | null
  disposed: boolean
}

export function createEngineLoginManager(options: EngineLoginManagerOptions): EngineLoginManager {
  const logger = options.logger ?? silentLogger
  const platform = options.platform ?? process.platform
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
  const autoKeyDelayMs = options.autoKeyDelayMs ?? DEFAULT_AUTO_KEY_DELAY_MS
  const authPollIntervalMs = options.authPollIntervalMs ?? DEFAULT_AUTH_POLL_INTERVAL_MS
  const spawnPty = options.spawnPty ?? defaultSpawnPty
  const forwardLoopback = options.forwardLoopback ?? defaultForwardLoopback
  const sessions = new Map<string, ActiveLoginSession>()
  const sessionByKey = new Map<string, string>()
  const startGenByKey = new Map<string, number>()
  let stopEpoch = 0

  const probeSingle = async (
    engine: EngineName,
    target?: AccountLoginTarget,
  ): Promise<EngineAuthStatus> => {
    if (options.probeAuth !== undefined) return options.probeAuth(engine, target)
    if (target !== undefined && options.root !== undefined) {
      return (await probeManagedAccountAuth(options.root, target.accountId, target.engine)).auth
    }
    return probeLocalEngineAuth(options.home, engine, options.toolsEnv)
  }

  const agyMtimeFor = (target?: AccountLoginTarget): Promise<number> =>
    target?.agyGeminiDir !== undefined
      ? agyGeminiCredMtimeMs(target.agyGeminiDir)
      : agyCredMtimeMs(options.home)

  const probeAll = (): Promise<Record<EngineName, EngineAuthStatus>> =>
    options.probeAllAuth !== undefined
      ? options.probeAllAuth()
      : probeAllLocalEngineAuth(options.home, options.toolsEnv)

  const snapshotOf = (s: ActiveLoginSession): EngineLoginSessionSnapshot => ({
    sessionId: s.sessionId,
    engine: s.engine,
    method: s.spec.method,
    status: s.status,
    ...(s.authUrl !== undefined ? { authUrl: s.authUrl } : {}),
    ...(s.userCode !== undefined ? { userCode: s.userCode } : {}),
    needsInput: s.spec.needsInput,
    ...(s.spec.inputHint !== undefined ? { inputHint: s.spec.inputHint } : {}),
    ...(s.message !== undefined ? { message: s.message } : {}),
    ...(s.error !== undefined ? { error: s.error } : {}),
    ...(s.auth !== undefined ? { auth: s.auth } : {}),
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
  })

  const releaseProcessResources = (s: ActiveLoginSession): void => {
    if (s.ttlTimer !== null) {
      clearTimeout(s.ttlTimer)
      s.ttlTimer = null
    }
    if (s.pollTimer !== null) {
      clearInterval(s.pollTimer)
      s.pollTimer = null
    }
    if (s.ptyProcess !== null) {
      const proc = s.ptyProcess
      s.ptyProcess = null
      try {
        proc.kill()
      } catch {
        // already exited
      }
    }
    if (s.shimDir !== null) {
      const dir = s.shimDir
      s.shimDir = null
      s.urlFile = null
      void rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    if (sessionByKey.get(s.sessionKey) === s.sessionId) {
      sessionByKey.delete(s.sessionKey)
    }
  }

  const scheduleSessionEviction = (s: ActiveLoginSession): void => {
    if (s.cleanupTimer !== null) clearTimeout(s.cleanupTimer)
    s.cleanupTimer = setTimeout(() => {
      sessions.delete(s.sessionId)
    }, FINISHED_SESSION_RETENTION_MS)
    s.cleanupTimer.unref?.()
  }

  const finishSession = (
    s: ActiveLoginSession,
    status: 'succeeded' | 'failed' | 'cancelled',
    patch: { message?: string; error?: string; auth?: EngineAuthStatus } = {},
  ): void => {
    if (s.disposed) return
    s.disposed = true
    s.status = status
    if (patch.message !== undefined) s.message = patch.message
    if (patch.error !== undefined) s.error = patch.error
    if (patch.auth !== undefined) s.auth = patch.auth
    s.updatedAt = Date.now()
    releaseProcessResources(s)
    scheduleSessionEviction(s)
  }

  const refreshAllEnginesAuth = async (): Promise<EngineStatusMap | undefined> => {
    try {
      const all = await probeAll()
      options.engines?.setAuthStatuses(all)
      return options.engines?.status()
    } catch (error) {
      logger.warn(`engine login auth refresh failed: ${String(error)}`)
      return options.engines?.status()
    }
  }

  const updateEffectiveAuthUrl = (s: ActiveLoginSession): void => {
    const candidate = s.spec.preferPtyUrl ? (s.ptyUrl ?? s.shimUrl) : (s.shimUrl ?? s.ptyUrl)
    if (candidate === undefined) return
    if (s.authUrl !== candidate) {
      s.authUrl = candidate
      s.updatedAt = Date.now()
    }
    const port =
      (s.shimUrl !== undefined ? extractLocalCallbackPort(s.shimUrl) : undefined) ??
      extractLocalCallbackPort(candidate)
    if (port !== undefined) s.localCallbackPort = port
    if (s.status === 'starting') {
      const waitingCode = needsDeviceCodeBeforeReady(s.engine, s.spec.method)
      if (!waitingCode || s.userCode !== undefined || candidate.includes('user_code=')) {
        s.status = 'awaiting_browser'
        s.message = s.spec.awaitingMessage
        s.updatedAt = Date.now()
      }
    }
  }

  const readShimUrl = async (s: ActiveLoginSession): Promise<void> => {
    if (s.urlFile === null || s.disposed) return
    const last = await readLastShimUrl(s.urlFile)
    if (last === undefined || last === s.shimUrl) return
    s.shimUrl = last
    const port = extractLocalCallbackPort(last)
    if (port !== undefined) s.localCallbackPort = port
    try {
      const uc = new URL(last).searchParams.get('user_code')
      if (uc !== null && uc.trim().length > 0 && s.userCode === undefined) {
        s.userCode = uc.trim()
      }
    } catch {
      // ignore
    }
    updateEffectiveAuthUrl(s)
  }

  const processPtyOutput = (s: ActiveLoginSession, chunk: string): void => {
    if (s.disposed) return
    s.rawBuffer += chunk
    if (s.rawBuffer.length > MAX_PTY_BUFFER_CHARS) {
      s.rawBuffer = s.rawBuffer.slice(-MAX_PTY_BUFFER_CHARS)
    }
    const plain = stripAnsi(s.rawBuffer)

    if (!s.autoEnterSent && s.ptyProcess !== null && shouldAutoSendEnter(s.engine, s.spec.method, plain)) {
      s.autoEnterSent = true
      setTimeout(() => {
        if (!s.disposed && s.ptyProcess !== null) {
          try {
            s.ptyProcess.write('\r')
          } catch {
            // ignore
          }
        }
      }, autoKeyDelayMs)
    }

    if (s.userCode === undefined && needsDeviceCodeBeforeReady(s.engine, s.spec.method)) {
      const code = extractDeviceCode(s.rawBuffer)
      if (code !== undefined) {
        s.userCode = code
        s.updatedAt = Date.now()
      }
    }

    const preferred = selectPreferredPtyUrl(s.engine, extractHttpsUrls(s.rawBuffer))
    if (preferred !== undefined) s.ptyUrl = preferred

    updateEffectiveAuthUrl(s)
    void readShimUrl(s)
  }

  const completeLoginSession = async (
    s: ActiveLoginSession,
    auth: EngineAuthStatus,
  ): Promise<void> => {
    await persistManagedAccountMeta(options.root, s.accountTarget).catch(error => {
      logger.warn(`failed to persist account meta: ${String(error)}`)
    })
    await refreshAllEnginesAuth()
    finishSession(s, 'succeeded', { auth, message: `${getAgentPlugin(s.engine).label} 登录成功` })
  }

  const checkAuthCompletion = async (s: ActiveLoginSession): Promise<boolean> => {
    if (s.disposed) return s.status === 'succeeded'
    if (s.status !== 'awaiting_browser' && s.status !== 'submitting') return false
    const auth = await probeSingle(s.engine, s.accountTarget)
    if (!auth.loggedIn) return false
    if (s.engine === 'agy') {
      if (s.hadAuthBefore && (await agyMtimeFor(s.accountTarget)) <= s.agyMtimeBefore) return false
    } else if (s.hadAuthBefore) {
      return false
    }
    await completeLoginSession(s, auth)
    return true
  }

  const resolveEngineBinary = (engine: EngineName): string => {
    const installed = options.engines?.installed(engine)
    if (installed !== null && installed !== undefined) return installed.binPath
    const sys = options.systemEngines?.current(engine)
    if (sys?.binPath !== undefined) return sys.binPath
    return getAgentPlugin(engine).lifecycle.binary
  }

  const buildLoginEnv = async (
    shimDir: string,
    browserBin: string,
    engine: EngineName,
  ): Promise<Record<string, string>> => {
    const proxyEnv =
      (await options.systemEngines?.proxyEnv().catch(() => ({}) as Record<string, string>)) ?? {}
    const managedBinDir = options.engines?.managedBinDir()
    const systemExtraDirs = options.systemEngines?.current(engine).extraPathDirs
    return buildEngineLoginEnv({
      home: options.home,
      platform,
      shimDir,
      browserBin,
      engine,
      ...(options.toolsEnv !== undefined ? { toolsEnv: options.toolsEnv } : {}),
      proxyEnv,
      ...(managedBinDir !== undefined ? { managedBinDir } : {}),
      ...(systemExtraDirs !== undefined ? { systemExtraDirs } : {}),
    })
  }

  const assertStartStillActive = (key: string, myStopEpoch: number, myStartGen: number): void => {
    if (stopEpoch !== myStopEpoch || startGenByKey.get(key) !== myStartGen) {
      throw new EngineLoginError(
        'CONFLICT',
        stopEpoch !== myStopEpoch ? '登录服务已停止' : '已启动新的登录会话，当前请求已取消',
      )
    }
  }

  return {
    async start(
      engine: EngineName,
      method?: EngineLoginMethod,
      startOptions?: EngineLoginStartOptions,
    ): Promise<EngineLoginSessionSnapshot> {
      const requestedAccountId = startOptions?.accountId
      const sessionKey = requestedAccountId !== undefined ? `${engine}:${requestedAccountId}` : engine
      const myStopEpoch = stopEpoch
      const myStartGen = (startGenByKey.get(sessionKey) ?? 0) + 1
      startGenByKey.set(sessionKey, myStartGen)

      let accountTarget: AccountLoginTarget | undefined
      if (requestedAccountId !== undefined) {
        const targetRes = await resolveAccountLoginTarget(options.root, engine, requestedAccountId)
        if (!targetRes.ok) throw new EngineLoginError(targetRes.code, targetRes.message)
        accountTarget = targetRes.target
        assertStartStillActive(sessionKey, myStopEpoch, myStartGen)
      }

      const cancelExisting = (): void => {
        const existingId = sessionByKey.get(sessionKey)
        if (existingId === undefined) return
        const existing = sessions.get(existingId)
        if (existing !== undefined && !existing.disposed) {
          finishSession(existing, 'cancelled', { message: '已启动新的登录会话' })
        }
      }
      cancelExisting()

      const spec = resolveLoginSpec(engine, method)
      const beforeAuth = await probeSingle(engine, accountTarget).catch((): EngineAuthStatus => ({ loggedIn: false }))
      const agyMtimeBefore = engine === 'agy' ? await agyMtimeFor(accountTarget) : 0
      assertStartStillActive(sessionKey, myStopEpoch, myStartGen)

      let createdShimDir: string | null = null
      let urlFile: string
      let env: Record<string, string>
      try {
        const shim = await createBrowserShim({ platform })
        createdShimDir = shim.shimDir
        urlFile = shim.urlFile
        env = await buildLoginEnv(createdShimDir, shim.browserBin, engine)
        await mkdir(options.home, { recursive: true }).catch(() => undefined)
        assertStartStillActive(sessionKey, myStopEpoch, myStartGen)
      } catch (error) {
        if (createdShimDir !== null) {
          await rm(createdShimDir, { recursive: true, force: true }).catch(() => undefined)
        }
        throw error
      }
      const shimDir = createdShimDir
      const bin = resolveEngineBinary(engine)
      const launchArgs = applyAccountLoginOverrides(spec.args, accountTarget, env)
      const now = Date.now()
      const sessionId = randomUUID()

      const session: ActiveLoginSession = {
        sessionId,
        sessionKey,
        engine,
        ...(accountTarget !== undefined ? { accountTarget } : {}),
        spec,
        status: 'starting',
        message: spec.initialMessage,
        startedAt: now,
        updatedAt: now,
        ptyProcess: null,
        shimDir,
        urlFile,
        rawBuffer: '',
        autoEnterSent: false,
        hadAuthBefore: beforeAuth.loggedIn,
        agyMtimeBefore,
        ttlTimer: null,
        pollTimer: null,
        cleanupTimer: null,
        disposed: false,
      }

      try {
        session.ptyProcess = spawnPty(bin, launchArgs, {
          name: 'xterm-256color',
          cols: 240,
          rows: 40,
          cwd: options.home,
          env,
        })
      } catch (error) {
        await rm(shimDir, { recursive: true, force: true }).catch(() => undefined)
        const label = getAgentPlugin(engine).label
        throw new EngineLoginError(
          'INTERNAL',
          `无法启动 ${label} 登录进程（${(error as Error).message}），请确认该引擎已安装`,
        )
      }

      cancelExisting()
      sessions.set(sessionId, session)
      sessionByKey.set(sessionKey, sessionId)

      session.ptyProcess.onData(chunk => {
        processPtyOutput(session, chunk)
      })

      session.ptyProcess.onExit(({ exitCode }) => {
        if (session.disposed) return
        void (async () => {
          await readShimUrl(session)
          const auth = await probeSingle(session.engine, session.accountTarget).catch((): EngineAuthStatus => ({ loggedIn: false }))
          if (exitCode === 0 && auth.loggedIn) {
            await completeLoginSession(session, auth)
            return
          }
          if (exitCode === 0) {
            await new Promise(resolve => setTimeout(resolve, 250))
            const retryAuth = await probeSingle(session.engine, session.accountTarget).catch((): EngineAuthStatus => ({ loggedIn: false }))
            if (retryAuth.loggedIn) {
              await completeLoginSession(session, retryAuth)
              return
            }
            finishSession(session, 'failed', { error: '登录进程已退出，但未检测到本地登录凭据，请重试' })
            return
          }
          finishSession(session, 'failed', { error: sanitizeTerminalError(session.rawBuffer) })
        })()
      })

      session.pollTimer = setInterval(() => {
        if (session.disposed) return
        void readShimUrl(session)
        if (session.spec.completeViaAuthProbe || session.status === 'submitting') {
          void checkAuthCompletion(session)
        }
      }, authPollIntervalMs)
      session.pollTimer.unref?.()

      session.ttlTimer = setTimeout(() => {
        if (!session.disposed) {
          finishSession(session, 'failed', {
            error: '登录会话已超时（10 分钟），请重新发起网页登录',
          })
        }
      }, sessionTtlMs)
      session.ttlTimer.unref?.()

      const waitDeadline = Date.now() + 1_200
      while (!session.disposed && session.status === 'starting' && Date.now() < waitDeadline) {
        await readShimUrl(session)
        if (session.status !== 'starting') break
        await new Promise(resolve => setTimeout(resolve, 100))
      }

      return snapshotOf(session)
    },

    async poll(sessionId: string): Promise<EngineLoginPollResult> {
      const session = sessions.get(sessionId)
      if (session === undefined) {
        throw new EngineLoginError('NOT_FOUND', `unknown login session ${sessionId}`)
      }
      if (!session.disposed) {
        await readShimUrl(session)
        if (session.spec.completeViaAuthProbe || session.status === 'submitting') {
          await checkAuthCompletion(session)
        }
      }
      const engines = session.status === 'succeeded' ? options.engines?.status() : undefined
      return {
        session: snapshotOf(session),
        ...(engines !== undefined ? { engines } : {}),
      }
    },

    async submit(sessionId: string, rawInput: string): Promise<EngineLoginSessionSnapshot> {
      const session = sessions.get(sessionId)
      if (session === undefined) {
        throw new EngineLoginError('NOT_FOUND', `unknown login session ${sessionId}`)
      }
      if (session.disposed) {
        throw new EngineLoginError('CONFLICT', 'login session is no longer active')
      }
      const trimmed = rawInput.trim()
      if (trimmed.length === 0) {
        throw new EngineLoginError('BAD_REQUEST', '请输入授权码或回调链接')
      }

      session.status = 'submitting'
      session.message = '正在提交授权信息并验证登录态…'
      session.updatedAt = Date.now()

      const loopback = parseMatchingLoopbackCallback(trimmed, session.localCallbackPort)
      if (loopback !== null) {
        try {
          await forwardLoopback(loopback.port, loopback.pathAndQuery)
          return snapshotOf(session)
        } catch (error) {
          if (session.engine === 'codex' && session.spec.method === 'browser') {
            session.status = 'awaiting_browser'
            session.message = `本地回调转发失败（${(error as Error).message}），请确认粘贴了本次登录的完整回调链接`
            session.updatedAt = Date.now()
            return snapshotOf(session)
          }
        }
      }

      if (session.ptyProcess !== null) {
        session.ptyProcess.write(trimmed)
        setTimeout(() => {
          if (!session.disposed && session.ptyProcess !== null) {
            try {
              session.ptyProcess.write('\r')
            } catch {
              // ignore
            }
          }
        }, 80)
      }

      return snapshotOf(session)
    },

    async cancel(sessionId: string): Promise<void> {
      const session = sessions.get(sessionId)
      if (session === undefined) return
      finishSession(session, 'cancelled', { message: '已取消登录' })
    },

    stopAll(): void {
      stopEpoch += 1
      startGenByKey.clear()
      for (const session of sessions.values()) {
        if (session.cleanupTimer !== null) {
          clearTimeout(session.cleanupTimer)
          session.cleanupTimer = null
        }
        if (!session.disposed) {
          session.disposed = true
          session.status = 'cancelled'
          releaseProcessResources(session)
        }
      }
      sessions.clear()
      sessionByKey.clear()
    },
  }
}
