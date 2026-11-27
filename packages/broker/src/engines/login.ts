import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import {
  getAgentPlugin,
  type EngineAuthStatus,
  type EngineLoginMethod,
  type EngineLoginSessionSnapshot,
  type EngineLoginSessionStatus,
  type EngineName,
  type EngineStatusMap,
} from '@starhive/protocol'
import * as pty from 'node-pty'
import type { IPty } from 'node-pty'

import { silentLogger, type Logger } from '../log.js'
import { probeAllLocalEngineAuth, probeLocalEngineAuth } from './auth.js'
import type { EngineManager } from './installer.js'
import type { SystemEngineProbe } from './system.js'

/**
 * 托管引擎网页登录会话管理器（claude / codex / opencode / agy）：
 *
 * - 在目标设备本机通过 `node-pty` 启动对应 CLI 的登录流程，并通过临时 `BROWSER` / `xdg-open` / `open`
 *   shim 拦截 CLI 试图打开的 OAuth 网页链接（既不弹出无头服务器桌面浏览器，也能拿到未折行的完整 URL）。
 * - 支持四引擎各自真实登录协议：
 *   1. `codex`：默认 `codex login --device-auth`（设备码，无需回填回调）；可选 `browser` 模式（支持远程 loopback 回调转发）。
 *   2. `agy`：启动 `agy` 自动选择 `1. Google OAuth`，拦截完整 Google OAuth URL，支持粘贴授权码写回 PTY，并在探测到真实凭据后自动结束进程。
 *   3. `claude`：`claude auth login`（默认 `--claudeai`，可选 `--console`），优先提取人工可复制授权码的 `claude.ai/oauth/authorize` 链接，同时支持粘贴授权码或 `localhost:<port>/callback` 回调链接转发。
 *   4. `opencode`：默认 `opencode auth login opencode`（OpenCode 账号设备码，免回填）；可选 `openai`（Sign in with ChatGPT + 回调链接回填/转发）。
 * - 严格安全边界：
 *   - 任何时候都不回显或持久化 token / code 原文；
 *   - loopback 回调转发严格锁定 `http://127.0.0.1:<sessionLocalPort>`，禁止 SSRF；
 *   - 单会话 10 分钟自动超时清理 PTY 与临时 shim 目录；同引擎重新发起会自动取消旧会话。
 */

export interface LoginPtyProcess {
  onData(listener: (data: string) => void): { dispose(): void } | void
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): { dispose(): void } | void
  write(data: string): void
  kill(signal?: string): void
}

export type LoginPtySpawner = (
  file: string,
  args: string[],
  options: {
    name: string
    cols: number
    rows: number
    cwd: string
    env: Record<string, string>
  },
) => LoginPtyProcess

export type LoopbackForwarder = (port: number, pathAndQuery: string) => Promise<void>

export interface EngineLoginManagerOptions {
  home: string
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
  /** 测试可注入本机登录态探测。 */
  probeAuth?: (engine: EngineName) => Promise<EngineAuthStatus>
  /** 测试可注入全引擎登录态探测。 */
  probeAllAuth?: () => Promise<Record<EngineName, EngineAuthStatus>>
  /** 测试可注入启动后自动按键延迟（默认 120ms）。 */
  autoKeyDelayMs?: number
  /** 测试可注入认证轮询间隔（默认 1200ms）。 */
  authPollIntervalMs?: number
}

export interface EngineLoginPollResult {
  session: EngineLoginSessionSnapshot
  engines?: EngineStatusMap
}

export interface EngineLoginManager {
  start(engine: EngineName, method?: EngineLoginMethod): Promise<EngineLoginSessionSnapshot>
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

const ANSI_OSC8_RE = /\x1b]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)/g
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_ESC2_RE = /\x1b[@-Z\\-_]/g

export function stripAnsi(raw: string): string {
  return raw
    .replace(ANSI_OSC8_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC2_RE, '')
}

/** 从包含 OSC-8 超链接与普通文本的原始 PTY 输出中提取所有 https URL。 */
export function extractHttpsUrls(raw: string): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string): void => {
    const cleaned = candidate.trim().replace(/[),.;]+$/, '')
    if (!/^https:\/\/\S+$/i.test(cleaned)) return
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol !== 'https:') return
      const normalized = parsed.toString()
      if (!seen.has(normalized)) {
        seen.add(normalized)
        urls.push(normalized)
      }
    } catch {
      // ignore malformed URL
    }
  }

  for (const match of raw.matchAll(ANSI_OSC8_RE)) {
    if (match[1]) add(match[1])
  }

  const plain = stripAnsi(raw)
  // 兼容 TUI 折行（例如 agy 会在 80~200 列处将超长 Google OAuth URL 折成多行，续行前有空格）。
  const lines = plain.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const startIdx = line.indexOf('https://')
    if (startIdx < 0) continue
    let joined = line.slice(startIdx).trim()
    // 只有当行内没有空格分隔后续文本且下一行看起来是 URL 续行时才拼接。
    if (!/\s/.test(joined)) {
      let j = i + 1
      while (j < lines.length) {
        const nextTrimmed = (lines[j] ?? '').trim()
        if (
          nextTrimmed.length === 0 ||
          /\s/.test(nextTrimmed) ||
          !/^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/.test(nextTrimmed)
        ) {
          break
        }
        // 避免把独立的一行设备码（如 55RE-U8ULF）或标题拼进上一行 URL。
        if (/^[A-Z0-9]{4,5}-[A-Z0-9]{4,6}$/.test(nextTrimmed)) break
        if (/^https?:\/\//i.test(nextTrimmed)) break
        // Google/OpenAI OAuth 折行通常包含查询参数字符或至少 10 个连续 URL 字符。
        if (joined.includes('?') || /[&=_%+]/.test(nextTrimmed) || nextTrimmed.length >= 16) {
          joined += nextTrimmed
          j += 1
          continue
        }
        break
      }
    }
    const token = joined.split(/\s+/)[0]
    if (token !== undefined) add(token)
  }

  return urls
}

/** 从终端输出提取一次性设备码（如 Codex `55RE-U8ULF`、OpenCode `JWBP-HHJW`）。 */
export function extractDeviceCode(raw: string): string | undefined {
  const plain = stripAnsi(raw)
  const explicit = /(?:Enter code|one-time code[^:\n]*|user[_ ]code)\s*[:：]?\s*\r?\n?\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/i.exec(
    plain,
  )
  if (explicit?.[1] !== undefined) return explicit[1].toUpperCase()

  const lines = plain.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.replace(/^[│●◆◇•\s]+/, '').trim()
    if (/^[A-Z0-9]{4,5}-[A-Z0-9]{4,6}$/.test(trimmed)) {
      return trimmed
    }
  }
  return undefined
}

/** 从 OAuth URL 的 `redirect_uri` 查询参数提取本地回环回调端口（仅限 localhost / 127.0.0.1）。 */
export function extractLocalCallbackPort(urlStr: string): number | undefined {
  try {
    const parsed = new URL(urlStr)
    const redirectUri = parsed.searchParams.get('redirect_uri')
    if (redirectUri === null) return undefined
    const target = new URL(redirectUri)
    if (target.protocol !== 'http:') return undefined
    if (target.hostname !== 'localhost' && target.hostname !== '127.0.0.1') return undefined
    const port = Number(target.port)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
    return port
  } catch {
    return undefined
  }
}

/** 校验用户粘贴的回调链接是否严格匹配本会话的本地回环端口。 */
export function parseMatchingLoopbackCallback(
  rawInput: string,
  expectedPort: number | undefined,
): { port: number; pathAndQuery: string } | null {
  if (expectedPort === undefined) return null
  const trimmed = rawInput.trim()
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):/i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:') return null
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') return null
    const port = Number(parsed.port)
    if (port !== expectedPort) return null
    return {
      port,
      pathAndQuery: `${parsed.pathname}${parsed.search}`,
    }
  } catch {
    return null
  }
}

function defaultForwardLoopback(port: number, pathAndQuery: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: pathAndQuery,
        method: 'GET',
        timeout: 10_000,
      },
      res => {
        res.resume()
        res.on('end', () => resolve())
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error('本地回调转发超时'))
    })
    req.on('error', err => reject(err))
    req.end()
  })
}

function defaultSpawnPty(
  file: string,
  args: string[],
  options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
): LoginPtyProcess {
  const child: IPty = pty.spawn(file, args, options)
  return {
    onData: listener => child.onData(listener),
    onExit: listener => child.onExit(listener),
    write: data => child.write(data),
    kill: signal => child.kill(signal),
  }
}

interface ResolvedLoginSpec {
  method: EngineLoginMethod
  args: string[]
  needsInput: boolean
  inputHint?: string
  initialMessage: string
  awaitingMessage: string
  /** 优先使用 shim URL（如 agy / codex browser）还是 PTY URL（如 claude 人工码链接）。 */
  preferPtyUrl: boolean
  /** 成功后进程不会自动退出，需靠凭据探测主动结束（如 agy）。 */
  completeViaAuthProbe: boolean
}

function resolveLoginSpec(engine: EngineName, requestedMethod?: EngineLoginMethod): ResolvedLoginSpec {
  switch (engine) {
    case 'codex': {
      const method: EngineLoginMethod = requestedMethod === 'browser' ? 'browser' : 'device'
      if (method === 'browser') {
        return {
          method,
          args: ['login'],
          needsInput: true,
          inputHint: '粘贴浏览器跳转后的 http://127.0.0.1:1455/auth/callback?... 地址',
          initialMessage: '正在启动 Codex 浏览器 OAuth 登录…',
          awaitingMessage: '请在网页完成 ChatGPT 授权；若页面提示无法连接 localhost，请复制地址栏回调链接粘贴到下方',
          preferPtyUrl: false,
          completeViaAuthProbe: false,
        }
      }
      return {
        method,
        args: ['login', '--device-auth'],
        needsInput: false,
        initialMessage: '正在向 OpenAI 申请 Codex 一次性设备登录码…',
        awaitingMessage: '请打开下方网页并输入一次性验证码，完成后此处会自动检测登录成功',
        preferPtyUrl: true,
        completeViaAuthProbe: false,
      }
    }
    case 'claude': {
      const method: EngineLoginMethod = requestedMethod === 'console' ? 'console' : 'claudeai'
      return {
        method,
        args: method === 'console' ? ['auth', 'login', '--console'] : ['auth', 'login'],
        needsInput: true,
        inputHint: '粘贴浏览器显示的授权码（或跳转后的 http://localhost:... 回调链接）',
        initialMessage: '正在启动 Claude 网页登录…',
        awaitingMessage: '请在打开的 Anthropic 网页完成登录，并将页面显示的授权码粘贴到下方提交',
        preferPtyUrl: true,
        completeViaAuthProbe: false,
      }
    }
    case 'opencode': {
      const method: EngineLoginMethod = requestedMethod === 'openai' ? 'openai' : 'opencode'
      if (method === 'openai') {
        return {
          method,
          args: ['auth', 'login', 'openai'],
          needsInput: true,
          inputHint: '粘贴浏览器跳转后的 http://127.0.0.1:... 回调链接',
          initialMessage: '正在启动 OpenCode (ChatGPT / OpenAI) 网页登录…',
          awaitingMessage: '请在网页完成授权；如浏览器无法直连目标设备，请复制跳转后的回调链接粘贴到下方',
          preferPtyUrl: false,
          completeViaAuthProbe: false,
        }
      }
      return {
        method,
        args: ['auth', 'login', 'opencode'],
        needsInput: false,
        initialMessage: '正在启动 OpenCode 账号网页登录…',
        awaitingMessage: '请打开下方网页确认授权码，完成后此处会自动检测登录成功',
        preferPtyUrl: false,
        completeViaAuthProbe: false,
      }
    }
    case 'agy':
      return {
        method: 'google',
        args: [],
        needsInput: true,
        inputHint: '粘贴 Google 授权完成页面显示的授权码（Authorization Code）',
        initialMessage: '正在启动 Antigravity Google 网页登录…',
        awaitingMessage: '请在打开的 Google 页面完成授权，然后复制页面显示的授权码粘贴到下方提交',
        preferPtyUrl: false,
        completeViaAuthProbe: true,
      }
  }
}

function sanitizeTerminalError(raw: string): string {
  const plain = stripAnsi(raw)
  const lines = plain
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !/^https?:\/\//i.test(l) && !/[▄▀█░▒▓┌└│◆◇●○]/.test(l))
  const match =
    lines.find(l => /error|failed|denied|disabled|not enabled|invalid|expired|timeout|refused/i.test(l)) ??
    lines[lines.length - 1]
  if (match === undefined) return '登录流程意外退出，请重试'
  return match.length > 300 ? `${match.slice(0, 297)}…` : match
}

async function agyCredMtimeMs(home: string): Promise<number> {
  let latest = 0
  for (const path of [
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(home, '.gemini', 'oauth_creds.json'),
    join(home, '.gemini', 'google_accounts.json'),
  ]) {
    try {
      const info = await stat(path)
      if (info.isFile() && info.size > 0 && info.mtimeMs > latest) {
        latest = info.mtimeMs
      }
    } catch {
      // ignore missing file
    }
  }
  return latest
}

async function createBrowserShim(): Promise<{ shimDir: string; urlFile: string }> {
  const shimDir = await mkdtemp(join(tmpdir(), 'starhive-login-'))
  const urlFile = join(shimDir, 'browser-url.txt')
  const script = `#!/bin/sh\nprintf '%s\\n' "$1" >> "${urlFile}"\nexit 0\n`
  for (const name of ['xdg-open', 'open', 'sensible-browser', 'x-www-browser']) {
    const target = join(shimDir, name)
    await writeFile(target, script, { mode: 0o755 })
    await chmod(target, 0o755)
  }
  return { shimDir, urlFile }
}

interface ActiveLoginSession {
  sessionId: string
  engine: EngineName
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
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
  const autoKeyDelayMs = options.autoKeyDelayMs ?? DEFAULT_AUTO_KEY_DELAY_MS
  const authPollIntervalMs = options.authPollIntervalMs ?? DEFAULT_AUTH_POLL_INTERVAL_MS
  const spawnPty = options.spawnPty ?? defaultSpawnPty
  const forwardLoopback = options.forwardLoopback ?? defaultForwardLoopback
  const sessions = new Map<string, ActiveLoginSession>()
  const sessionByEngine = new Map<EngineName, string>()

  const probeSingle = (engine: EngineName): Promise<EngineAuthStatus> =>
    options.probeAuth !== undefined
      ? options.probeAuth(engine)
      : probeLocalEngineAuth(options.home, engine, options.toolsEnv)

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
    if (sessionByEngine.get(s.engine) === s.sessionId) {
      sessionByEngine.delete(s.engine)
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
    if (port !== undefined) {
      s.localCallbackPort = port
    }
    if (s.status === 'starting') {
      // Codex device-auth / OpenCode account 需要同时拿到链接与验证码后再切 awaiting_browser（若已含 user_code 参数则立即就绪）。
      const waitingCode =
        (s.engine === 'codex' && s.spec.method === 'device') ||
        (s.engine === 'opencode' && s.spec.method === 'opencode')
      if (!waitingCode || s.userCode !== undefined || candidate.includes('user_code=')) {
        s.status = 'awaiting_browser'
        s.message = s.spec.awaitingMessage
        s.updatedAt = Date.now()
      }
    }
  }

  const readShimUrl = async (s: ActiveLoginSession): Promise<void> => {
    if (s.urlFile === null || s.disposed) return
    try {
      const content = await readFile(s.urlFile, 'utf8')
      const lines = content
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => /^https?:\/\//i.test(line))
      const last = lines[lines.length - 1]
      if (last !== undefined && last !== s.shimUrl) {
        s.shimUrl = last
        const port = extractLocalCallbackPort(last)
        if (port !== undefined) s.localCallbackPort = port
        // 从 OpenCode 设备链接的 query 参数中同步提取 user_code
        try {
          const parsed = new URL(last)
          const uc = parsed.searchParams.get('user_code')
          if (uc !== null && uc.trim().length > 0 && s.userCode === undefined) {
            s.userCode = uc.trim()
          }
        } catch {
          // ignore
        }
        updateEffectiveAuthUrl(s)
      }
    } catch {
      // shim file not written yet
    }
  }

  const processPtyOutput = (s: ActiveLoginSession, chunk: string): void => {
    if (s.disposed) return
    s.rawBuffer += chunk
    if (s.rawBuffer.length > MAX_PTY_BUFFER_CHARS) {
      s.rawBuffer = s.rawBuffer.slice(-MAX_PTY_BUFFER_CHARS)
    }

    const plain = stripAnsi(s.rawBuffer)

    // 1. 自动跳过交互菜单首选项（agy 的 Google OAuth / opencode 的登录方式菜单）
    if (!s.autoEnterSent && s.ptyProcess !== null) {
      const shouldAutoEnter =
        (s.engine === 'agy' &&
          /Select login method|1\.\s*Google OAuth/i.test(plain)) ||
        (s.engine === 'opencode' &&
          s.spec.method === 'opencode' &&
          /Select login method/i.test(plain) &&
          /OpenCode account/i.test(plain)) ||
        (s.engine === 'opencode' &&
          s.spec.method === 'openai' &&
          /Select login method/i.test(plain) &&
          /Sign in with ChatGPT/i.test(plain))
      if (shouldAutoEnter) {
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
    }

    // 2. 提取设备码
    if (
      s.userCode === undefined &&
      ((s.engine === 'codex' && s.spec.method === 'device') ||
        (s.engine === 'opencode' && s.spec.method === 'opencode'))
    ) {
      const code = extractDeviceCode(s.rawBuffer)
      if (code !== undefined) {
        s.userCode = code
        s.updatedAt = Date.now()
      }
    }

    // 3. 提取 PTY URL
    const urls = extractHttpsUrls(s.rawBuffer)
    if (urls.length > 0) {
      // 过滤优先匹配各引擎登录域名的 URL
      const preferred =
        urls.find(u => {
          if (s.engine === 'agy') return u.includes('accounts.google.com/o/oauth2')
          if (s.engine === 'claude') return u.includes('claude.ai/oauth') || u.includes('anthropic.com') || u.includes('claude.com/')
          if (s.engine === 'codex') return u.includes('auth.openai.com')
          return u.includes('opencode.ai') || u.includes('auth.openai.com')
        }) ?? urls[0]
      if (preferred !== undefined) {
        s.ptyUrl = preferred
      }
    }

    updateEffectiveAuthUrl(s)
    void readShimUrl(s)
  }

  const checkAuthCompletion = async (s: ActiveLoginSession): Promise<boolean> => {
    if (s.disposed) return s.status === 'succeeded'
    if (s.status !== 'awaiting_browser' && s.status !== 'submitting') return false

    const auth = await probeSingle(s.engine)
    if (!auth.loggedIn) return false

    if (s.engine === 'agy') {
      // 如果启动前就已经登录过，需确认凭据文件 mtime 有更新才视为本次重新登录完成。
      if (s.hadAuthBefore) {
        const currentMtime = await agyCredMtimeMs(options.home)
        if (currentMtime <= s.agyMtimeBefore) return false
      }
    } else if (s.hadAuthBefore) {
      // 其他引擎在进程退出时触发完成检测；运行期间如启动前已登录则等待进程退出。
      return false
    }

    await refreshAllEnginesAuth()
    finishSession(s, 'succeeded', {
      auth,
      message: `${getAgentPlugin(s.engine).label} 登录成功`,
    })
    return true
  }

  const resolveEngineBinary = (engine: EngineName): string => {
    const installed = options.engines?.installed(engine)
    if (installed !== null && installed !== undefined) return installed.binPath
    const sys = options.systemEngines?.current(engine)
    if (sys?.binPath !== undefined) return sys.binPath
    return getAgentPlugin(engine).lifecycle.binary
  }

  const buildLoginEnv = async (shimDir: string): Promise<Record<string, string>> => {
    const proxyEnv: Record<string, string> =
      (await options.systemEngines?.proxyEnv().catch(() => ({}) as Record<string, string>)) ?? {}
    const base: Record<string, string> = {}
    for (const [k, v] of Object.entries({ ...process.env, ...options.toolsEnv, ...proxyEnv })) {
      if (typeof v === 'string') base[k] = v
    }
    const pathParts = [shimDir]
    const managedBin = options.engines?.managedBinDir()
    if (managedBin !== undefined) pathParts.push(managedBin)
    if (base.PATH) pathParts.push(base.PATH)
    base.PATH = pathParts.join(delimiter)
    base.HOME = options.home
    base.BROWSER = join(shimDir, 'xdg-open')
    base.TERM = 'xterm-256color'
    return base
  }

  return {
    async start(engine: EngineName, method?: EngineLoginMethod): Promise<EngineLoginSessionSnapshot> {
      const existingId = sessionByEngine.get(engine)
      if (existingId !== undefined) {
        const existing = sessions.get(existingId)
        if (existing !== undefined && !existing.disposed) {
          finishSession(existing, 'cancelled', { message: '已启动新的登录会话' })
        }
      }

      const spec = resolveLoginSpec(engine, method)
      const beforeAuth = await probeSingle(engine).catch((): EngineAuthStatus => ({ loggedIn: false }))
      const agyMtimeBefore = engine === 'agy' ? await agyCredMtimeMs(options.home) : 0
      const { shimDir, urlFile } = await createBrowserShim()
      const env = await buildLoginEnv(shimDir)
      const bin = resolveEngineBinary(engine)
      const now = Date.now()
      const sessionId = randomUUID()

      // 确保 home 目录存在（尤其是测试或全新容器环境）。
      await mkdir(options.home, { recursive: true }).catch(() => undefined)

      const session: ActiveLoginSession = {
        sessionId,
        engine,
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
        session.ptyProcess = spawnPty(bin, [...spec.args], {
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

      sessions.set(sessionId, session)
      sessionByEngine.set(engine, sessionId)

      session.ptyProcess.onData(chunk => {
        processPtyOutput(session, chunk)
      })

      session.ptyProcess.onExit(({ exitCode }) => {
        if (session.disposed) return
        void (async () => {
          await readShimUrl(session)
          const auth = await probeSingle(session.engine).catch((): EngineAuthStatus => ({
            loggedIn: false,
          }))
          if (exitCode === 0 && auth.loggedIn) {
            await refreshAllEnginesAuth()
            finishSession(session, 'succeeded', {
              auth,
              message: `${getAgentPlugin(session.engine).label} 登录成功`,
            })
            return
          }
          if (exitCode === 0) {
            // 某些 CLI 落盘存在极短异步延迟，稍后再探测一次。
            await new Promise(resolve => setTimeout(resolve, 250))
            const retryAuth = await probeSingle(session.engine).catch((): EngineAuthStatus => ({
              loggedIn: false,
            }))
            if (retryAuth.loggedIn) {
              await refreshAllEnginesAuth()
              finishSession(session, 'succeeded', {
                auth: retryAuth,
                message: `${getAgentPlugin(session.engine).label} 登录成功`,
              })
              return
            }
            finishSession(session, 'failed', {
              error: '登录进程已退出，但未检测到本地登录凭据，请重试',
            })
            return
          }
          finishSession(session, 'failed', {
            error: sanitizeTerminalError(session.rawBuffer),
          })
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

      // 短暂等待首批输出（最多 1.2s），让大多数引擎在 start 返回时就带出 authUrl / userCode。
      const waitDeadline = Date.now() + 1_200
      while (
        !session.disposed &&
        session.status === 'starting' &&
        Date.now() < waitDeadline
      ) {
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
      const engines =
        session.status === 'succeeded' ? options.engines?.status() : undefined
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
          // 如果本地回调端口已关闭或该 CLI 本身支持直接粘贴 URL 到 stdin（如 OpenCode），则回退写入 PTY。
          if (session.engine === 'codex' && session.spec.method === 'browser') {
            session.status = 'awaiting_browser'
            session.message = `本地回调转发失败（${(error as Error).message}），请确认粘贴了本次登录的完整回调链接`
            session.updatedAt = Date.now()
            return snapshotOf(session)
          }
        }
      }

      if (session.ptyProcess !== null) {
        // 先写入文本，短暂延迟后再发回车，兼容 BubbleTea 等 TUI 输入框的粘贴检测。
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
      sessionByEngine.clear()
    },
  }
}
