import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_TEXT_CHARS,
  type ChatApprovalDecision,
  type ChatApprovalKind,
  type ChatAttachment,
  type ChatEngine,
  type ChatMode,
  type ChatToolStatus,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterEvent,
  EngineAdapter,
  EngineRuntime,
  EngineStartOptions,
} from '../contracts.js'

/**
 * OpenCode 2.2.x 引擎适配器。
 *
 * 实测（W0，`opencode 2.2.1`）：
 * - `opencode serve --hostname 127.0.0.1 --port <port>` 起 v2 HTTP 面；
 * - 所有 API 在 `/api/*` 下（`/api/session`、`/api/event`）；
 * - Basic Auth：用户名 `opencode`，密码取环境变量 `OPENCODE_SERVER_PASSWORD`；
 * - 轮次进 `POST /api/session/:id/prompt`（`{text}`），中断 `POST /api/session/:id/interrupt`，
 *   切 primary agent `POST /api/session/:id/agent`（`{agent}`），
 *   审批回传 `POST /api/session/:id/permission/:requestID/reply`（`{decision}`）。
 *
 * 事件按 `session.<domain>.<phase>` 命名：`session.text.delta` / `session.reasoning.delta` /
 * `session.tool.*` / `permission.asked` / `session.execution.succeeded|failed|interrupted`。
 * 本适配器只做「OpenCode 原生事件 → AdapterEvent」的转换，seq、日志与审批单写者归 host。
 */

const API_PREFIX = '/api'
const SERVER_USERNAME = 'opencode'
const MAX_SUMMARY_CHARS = 500
const READY_TIMEOUT_MS = 30_000
const TERMINATE_GRACE_MS = 3_000

interface ActiveTurn {
  id: string
  text: string
  /** 当前 text part 在 `text` 里的起点（多步对话里每一步的 ordinal 都从 0 开始）。 */
  partStart: number
  /** 当前 text part 已累积的增量。 */
  partText: string
  rejected: boolean
  errorEmitted: boolean
}

interface PermissionChoice {
  kind: ChatApprovalKind
  tool: string
  summary: string
  target?: string
  command?: string
  /** 本对话内「同规则」匹配键；session 决定只记在 adapter 内存里，不回原生 always。 */
  ruleKey: string
}

/**
 * start 阶段的失败分类。contracts.ts 的 `EngineAdapter.start` 只能抛 Error，
 * agent-host 目前统一记成 kind:'engine'；带上 kind 便于调用方/后续版本还原真实原因。
 */
export class OpencodeStartError extends Error {
  readonly kind: 'auth' | 'engine' | 'network'

  constructor(kind: 'auth' | 'engine' | 'network', message: string) {
    super(message)
    this.name = 'OpencodeStartError'
    this.kind = kind
  }
}

interface OpencodeFileDiff {
  file: string
  patch?: string
  additions?: number
  deletions?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('failed to allocate a local port'))
      })
    })
  })
}

function formatPrompt(text: string, attachments: readonly ChatAttachment[]): string {
  if (attachments.length === 0) return text
  const parts = [text]
  for (const attachment of attachments) {
    const range =
      attachment.startLine !== undefined
        ? `（第 ${attachment.startLine}-${attachment.endLine ?? attachment.startLine} 行）`
        : ''
    const body =
      attachment.text !== undefined && attachment.text.length > 0
        ? attachment.text
        : '（内容未随消息提供，请读取该文件）'
    parts.push(`\n\n--- 附件：${attachment.path}${range} ---\n${body}`)
  }
  return parts.join('')
}

function summariseTool(name: string, input: unknown): string {
  const record = isRecord(input) ? input : {}
  const command = stringField(record.command)
  if (command !== undefined) return truncate(`运行命令 ${command}`, MAX_SUMMARY_CHARS)
  const path = stringField(record.path) ?? stringField(record.filePath) ?? stringField(record.file)
  if (path !== undefined) {
    if (name === 'read') return truncate(`读取文件 ${path}`, MAX_SUMMARY_CHARS)
    return truncate(`修改文件 ${path}`, MAX_SUMMARY_CHARS)
  }
  const pattern = stringField(record.pattern)
  if (pattern !== undefined) return truncate(`搜索 ${pattern}`, MAX_SUMMARY_CHARS)
  const url = stringField(record.url)
  if (url !== undefined) return truncate(`访问 ${url}`, MAX_SUMMARY_CHARS)
  return truncate(`调用工具 ${name}`, MAX_SUMMARY_CHARS)
}

function toolOutputOf(data: Record<string, unknown>): string | undefined {
  const content = data.content
  if (Array.isArray(content)) {
    const pieces: string[] = []
    for (const part of content) {
      if (!isRecord(part)) continue
      const text = stringField(part.text)
      if (text !== undefined) pieces.push(text)
    }
    if (pieces.length > 0) return truncate(pieces.join('\n'), MAX_CHAT_TEXT_CHARS)
  }
  const error = data.error
  if (isRecord(error)) {
    const message = stringField(error.message)
    if (message !== undefined) return truncate(message, MAX_CHAT_TEXT_CHARS)
  }
  const message = stringField(data.message)
  return message !== undefined ? truncate(message, MAX_CHAT_TEXT_CHARS) : undefined
}

function diffFiles(value: unknown): OpencodeFileDiff[] {
  const list = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.files)
      ? value.files
      : []
  const result: OpencodeFileDiff[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const file = stringField(item.file) ?? stringField(item.path)
    if (file === undefined) continue
    const patch = stringField(item.patch)
    const additions = numberField(item.additions)
    const deletions = numberField(item.deletions)
    result.push({
      file,
      ...(patch !== undefined ? { patch } : {}),
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
    })
  }
  return result
}

function permissionRuleKey(
  action: string,
  resources: readonly string[],
  files: readonly OpencodeFileDiff[],
): string {
  const targets = resources.length > 0 ? resources : files.map(item => item.file)
  // 同 action + 同一组资源才视为「本对话的同一规则」。顺序无关，避免引擎重排导致漏匹配。
  return `${action}\u0000${[...targets].sort().join('\u0000')}`
}

function mapPermission(
  action: string,
  resources: readonly string[],
  files: readonly OpencodeFileDiff[],
): PermissionChoice {
  const first = resources[0]
  const ruleKey = permissionRuleKey(action, resources, files)
  if (action === 'shell' || action === 'bash') {
    const command = resources.join(' ')
    return {
      kind: 'command',
      tool: 'shell',
      summary: truncate(`运行命令 ${command || '（未知命令）'}`, MAX_SUMMARY_CHARS),
      ...(command.length > 0 ? { command } : {}),
      ruleKey,
    }
  }
  if (action === 'edit' || action === 'write' || action === 'patch') {
    const target = files[0]?.file ?? first
    return {
      kind: 'file',
      tool: action,
      summary: truncate(`修改文件 ${target ?? '（未知文件）'}`, MAX_SUMMARY_CHARS),
      ...(target !== undefined ? { target } : {}),
      ruleKey,
    }
  }
  if (
    action === 'read' ||
    action === 'glob' ||
    action === 'grep' ||
    action === 'webfetch' ||
    action === 'websearch' ||
    action === 'skill'
  ) {
    return {
      kind: 'tool',
      tool: action,
      summary: truncate(`调用工具 ${action}${first !== undefined ? `：${first}` : ''}`, MAX_SUMMARY_CHARS),
      ...(first !== undefined ? { target: first } : {}),
      ruleKey,
    }
  }
  return {
    kind: 'other',
    tool: action,
    summary: truncate(`工具请求：${action}${first !== undefined ? ` ${first}` : ''}`, MAX_SUMMARY_CHARS),
    ...(first !== undefined ? { target: first } : {}),
    ruleKey,
  }
}

class OpencodeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'opencode'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly pendingApprovals = new Map<string, PermissionChoice>()
  private readonly answeredRefs = new Set<string>()
  /** 「本对话都允许」的规则只存在 adapter 内存里；绝不回原生 `always`（会写进项目）。 */
  private readonly sessionRules = new Set<string>()
  private readonly toolNames = new Map<string, string>()
  private readonly toolInputs = new Map<string, unknown>()
  private readonly emittedDiffs = new Set<string>()

  private runtime: EngineRuntime | null = null
  private cwd = ''
  private mode: ChatMode = 'build'
  private sessionId: string | null = null
  private activeTurn: ActiveTurn | null = null
  private turnCounter = 0
  private port = 0
  private serverPassword = ''
  private secrets: string[] = []
  private tempDir: string | null = null
  private child: ChildProcess | null = null
  private childExited = false
  private exitedEmitted = false
  private closing = false
  private networkErrorEmitted = false
  private stderrTail = ''
  private sseReq: ClientRequest | null = null
  private sseRes: IncomingMessage | null = null
  private signal: AbortSignal | null = null
  private readonly abortListener: () => void

  constructor() {
    this.abortListener = () => {
      void this.close()
    }
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.runtime !== null) throw new Error('opencode adapter already started')
    if (options.signal.aborted) throw new Error('opencode adapter start aborted')
    this.runtime = options.runtime
    this.cwd = options.cwd
    this.mode = options.mode
    this.serverPassword = randomBytes(24).toString('hex')
    this.secrets = Object.values(options.runtime.env).filter(value => value.length > 0)
    this.secrets.push(this.serverPassword)

    this.tempDir = await mkdtemp(join(tmpdir(), `starhive-opencode-${options.chatId}-`))
    await Promise.all(
      ['home', 'tmp', 'config', 'data', 'state', 'cache'].map(name =>
        mkdir(join(this.tempDir as string, name), { recursive: true, mode: 0o700 }),
      ),
    )

    options.signal.addEventListener('abort', this.abortListener, { once: true })
    this.signal = options.signal
    try {
      this.port = await findFreePort()
      await this.spawnServer(options)
      await this.waitReady()
      await this.openEventStream()
      this.sessionId = await this.resolveSession(options.resumeId)
      if (options.resumeId !== undefined) await this.applyMode(this.mode)
      this.queue.push({ type: 'engine_session', resumeId: this.sessionId })
    } catch (error) {
      options.signal.removeEventListener('abort', this.abortListener)
      await this.terminateChild()
      await this.removeTempDir()
      throw this.redactError(error)
    }
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(text: string, attachments: ChatAttachment[]): Promise<void> {
    if (this.closing) throw new Error('opencode adapter is closed')
    if (this.sessionId === null) throw new Error('opencode session is not started')
    if (this.activeTurn !== null) throw new Error('opencode adapter already has an active turn')

    const turnId = `turn-${++this.turnCounter}`
    const turn: ActiveTurn = {
      id: turnId,
      text: '',
      partStart: 0,
      partText: '',
      rejected: false,
      errorEmitted: false,
    }
    this.activeTurn = turn
    this.queue.push({ type: 'turn_started', turnId })

    // 图片走 PromptInput.files（file:// URI，由 opencode 自行读取并按 MIME 识别为图片）。
    const images = attachments.filter(attachment => attachment.kind === 'image')
    const body = {
      text: formatPrompt(
        text,
        attachments.filter(attachment => attachment.kind !== 'image'),
      ),
      ...(images.length > 0
        ? {
            files: images.map(attachment => ({
              uri: pathToFileURL(attachment.path).href,
              name: basename(attachment.path),
            })),
          }
        : {}),
    }
    try {
      const response = await this.request('POST', `/api/session/${encodeURIComponent(this.sessionId)}/prompt`, body)
      if (response.status < 200 || response.status >= 300) {
        this.failActiveTurn('failed', responseErrorKind(response.status), `发送消息失败（HTTP ${response.status}）`)
        throw new Error(`opencode prompt failed with HTTP ${response.status}`)
      }
    } catch (error) {
      if (this.activeTurn === turn) {
        this.failActiveTurn('failed', 'network', describe(error))
      }
      throw this.redactError(error)
    }
  }

  async interrupt(): Promise<void> {
    if (this.sessionId === null || this.activeTurn === null) return
    try {
      const response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(this.sessionId)}/interrupt`,
        {},
      )
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`opencode interrupt failed with HTTP ${response.status}`)
      }
    } catch (error) {
      throw this.redactError(error)
    }
  }

  async setMode(mode: ChatMode): Promise<void> {
    this.mode = mode
    if (this.sessionId !== null) await this.applyMode(mode)
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    if (this.sessionId === null) throw new Error('opencode session is not started')
    // 原生的 `always` 会持久写进项目（影响其他对话），本对话允许只回 `once` 并记在内存里。
    const reply = decision === 'session' ? 'once' : decision
    const pending = this.pendingApprovals.get(nativeRef)
    this.answeredRefs.add(nativeRef)
    if (decision === 'reject' && this.activeTurn !== null) this.activeTurn.rejected = true
    try {
      const response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(this.sessionId)}/permission/${encodeURIComponent(nativeRef)}/reply`,
        { decision: reply },
      )
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`opencode permission reply failed with HTTP ${response.status}`)
      }
      if (decision === 'session' && pending !== undefined) this.sessionRules.add(pending.ruleKey)
      this.pendingApprovals.delete(nativeRef)
    } catch (error) {
      this.answeredRefs.delete(nativeRef)
      throw this.redactError(error)
    }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.signal?.removeEventListener('abort', this.abortListener)
    this.activeTurn = null
    this.sessionRules.clear()
    this.destroyEventStream()
    if (this.child !== null && !this.childExited) {
      this.child.kill('SIGTERM')
      const exitedGracefully = await this.waitForExit(TERMINATE_GRACE_MS)
      if (!exitedGracefully) {
        this.child.kill('SIGKILL')
        await this.waitForExit(1_000)
      }
    }
    if (!this.exitedEmitted) this.emitExited(this.child?.exitCode ?? null)
    this.queue.close()
    await this.removeTempDir()
  }

  // -------------------------------------------------------------------------
  // 子进程与 HTTP
  // -------------------------------------------------------------------------

  private async spawnServer(options: EngineStartOptions): Promise<void> {
    const runtime = options.runtime
    const tempDir = this.tempDir as string
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      ...(process.env.LANG !== undefined ? { LANG: process.env.LANG } : {}),
      ...(process.env.SHELL !== undefined ? { SHELL: process.env.SHELL } : {}),
      ...runtime.env,
      HOME: join(tempDir, 'home'),
      TMPDIR: join(tempDir, 'tmp'),
      XDG_CONFIG_HOME: join(tempDir, 'config'),
      XDG_DATA_HOME: join(tempDir, 'data'),
      XDG_STATE_HOME: join(tempDir, 'state'),
      XDG_CACHE_HOME: join(tempDir, 'cache'),
      OPENCODE_CONFIG_DIR: runtime.configDir,
      OPENCODE_CONFIG: join(runtime.configDir, 'opencode.json'),
      OPENCODE_DB: join(tempDir, 'state', 'opencode.db'),
      OPENCODE_SERVER_PASSWORD: this.serverPassword,
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FILEWATCHER: '1',
      NO_PROXY: '*',
      no_proxy: '*',
    }

    const child = spawn(
      runtime.binPath,
      ['serve', '--hostname', '127.0.0.1', '--port', String(this.port)],
      { cwd: options.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    this.child = child
    child.stdout?.on('data', () => undefined)
    child.stderr?.on('data', data => {
      const text = typeof data === 'string' ? data : data.toString('utf8')
      this.stderrTail = `${this.stderrTail}${text}`.slice(-8_000)
    })
    child.once('error', error => {
      this.childExited = true
      this.failNetwork(`OpenCode 启动失败：${describe(error)}`)
      this.emitExited(null)
      this.queue.close()
    })
    child.once('exit', code => {
      this.childExited = true
      this.activeTurn = null
      this.emitExited(code)
      this.queue.close()
    })
  }

  private async waitReady(): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (this.childExited) {
        throw new Error(`OpenCode 启动失败：${this.stderrTail.trim() || '进程已退出'}`)
      }
      try {
        const response = await this.request('GET', '/api/session')
        if (response.status >= 200 && response.status < 300) return
        if (response.status === 401 || response.status === 403) {
          throw new Error('OpenCode 鉴权失败（OPENCODE_SERVER_PASSWORD）')
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('鉴权失败')) throw error
      }
      await delay(200)
    }
    throw new Error(`OpenCode 启动超时：${this.stderrTail.trim() || '未就绪'}`)
  }

  private async openEventStream(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: this.port,
          method: 'GET',
          path: `${API_PREFIX}/event`,
          headers: {
            ...this.authHeaders(),
            accept: 'text/event-stream',
          },
        },
        response => {
          this.sseRes = response
          if (response.statusCode !== 200) {
            response.resume()
            reject(new Error(`OpenCode 事件流连接失败（HTTP ${response.statusCode ?? 0}）`))
            return
          }
          response.setEncoding('utf8')
          let buffer = ''
          response.on('data', chunk => {
            buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
            let index = buffer.indexOf('\n')
            while (index !== -1) {
              const line = buffer.slice(0, index).replace(/\r$/, '')
              buffer = buffer.slice(index + 1)
              if (line.startsWith('data:')) {
                const payload = line.slice(5).trim()
                if (payload.length > 0) {
                  try {
                    this.handleEvent(JSON.parse(payload))
                  } catch {
                    // 非 JSON 帧忽略。
                  }
                }
              }
              index = buffer.indexOf('\n')
            }
          })
          response.on('error', () => {
            if (!this.closing && !this.childExited) this.failNetwork('OpenCode 事件流异常中断')
          })
          response.on('end', () => {
            if (!this.closing && !this.childExited) this.failNetwork('OpenCode 事件流已断开')
          })
          resolve()
        },
      )
      request.on('error', error => reject(this.redactError(error)))
      request.end()
      this.sseReq = request
    })
  }

  private destroyEventStream(): void {
    const response = this.sseRes
    this.sseRes = null
    if (response !== null) {
      response.removeAllListeners('data')
      response.removeAllListeners('end')
      response.removeAllListeners('error')
      response.destroy()
    }
    this.sseReq?.destroy()
    this.sseReq = null
  }

  private async resolveSession(resumeId: string | undefined): Promise<string> {
    if (resumeId !== undefined && resumeId.length > 0) {
      let existing: { status: number; body: string }
      try {
        existing = await this.request('GET', `/api/session/${encodeURIComponent(resumeId)}`)
      } catch (error) {
        throw new OpencodeStartError('network', `恢复 OpenCode 会话失败：${describe(error)}`)
      }
      if (existing.status >= 200 && existing.status < 300) {
        const parsed = this.parseJson(existing.body)
        const id = isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
        return id ?? resumeId
      }
      if (existing.status === 404) {
        // 当前临时 DB 设计下重启必然丢上下文（根治见 P3 持久化）；但要明确告诉用户，
        // 不能静默换成一个全新对话。
        const created = await this.createSession()
        this.queue.push({
          type: 'error',
          kind: 'engine',
          message: '引擎原有上下文已丢失，已开始新的上下文',
        })
        return created
      }
      if (existing.status === 401 || existing.status === 403) {
        throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${existing.status}）`)
      }
      // 5xx / 其他非 404 失败都不新建会话：上下文是否丢失未知，静默新建会丢历史。
      throw new OpencodeStartError('engine', `恢复 OpenCode 会话失败（HTTP ${existing.status}）`)
    }
    return this.createSession()
  }

  private async createSession(): Promise<string> {
    const runtime = this.runtime as EngineRuntime
    const response = await this.request('POST', '/api/session', {
      title: 'starhive',
      location: { directory: this.cwd },
      agent: this.mode,
      ...(runtime.model !== undefined
        ? { model: { id: runtime.model, providerID: 'magpie' } }
        : {}),
    })
    if (response.status === 401 || response.status === 403) {
      throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${response.status}）`)
    }
    if (response.status < 200 || response.status >= 300) {
      throw new OpencodeStartError('engine', `创建 OpenCode 会话失败（HTTP ${response.status}）`)
    }
    const parsed = this.parseJson(response.body)
    const id = isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
    if (id === undefined) throw new OpencodeStartError('engine', '创建 OpenCode 会话失败：响应缺少 session id')
    return id
  }

  private async applyMode(mode: ChatMode): Promise<void> {
    if (this.sessionId === null) return
    const response = await this.request(
      'POST',
      `/api/session/${encodeURIComponent(this.sessionId)}/agent`,
      { agent: mode },
    )
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`切换 OpenCode 模式失败（HTTP ${response.status}）`)
    }
  }

  private authHeaders(): Record<string, string> {
    const token = Buffer.from(`${SERVER_USERNAME}:${this.serverPassword}`, 'utf8').toString('base64')
    return {
      authorization: `Basic ${token}`,
      'x-opencode-directory': this.cwd,
    }
  }

  private request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: this.port,
          method,
          path,
          headers: {
            ...this.authHeaders(),
            ...(payload !== undefined
              ? {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        response => {
          const chunks: Buffer[] = []
          response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          response.on('end', () => {
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
          })
          response.on('error', error => reject(error))
        },
      )
      request.setTimeout(30_000, () => request.destroy(new Error('OpenCode 请求超时')))
      request.on('error', error => reject(error))
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  private parseJson(body: string): unknown {
    if (body.length === 0) return null
    try {
      return JSON.parse(body)
    } catch {
      return null
    }
  }

  // -------------------------------------------------------------------------
  // 事件映射
  // -------------------------------------------------------------------------

  private handleEvent(raw: unknown): void {
    if (!isRecord(raw)) return
    const type = stringField(raw.type)
    if (type === undefined) return
    const data = isRecord(raw.data) ? raw.data : {}
    const sessionID = stringField(data.sessionID)

    if (type === 'permission.asked') {
      if (sessionID !== undefined && sessionID !== this.sessionId) return
      this.handlePermissionAsked(data)
      return
    }
    if (type === 'permission.replied') {
      if (sessionID !== undefined && sessionID !== this.sessionId) return
      this.handlePermissionReplied(data)
      return
    }
    if (type === 'session.error') {
      if (sessionID !== undefined && sessionID !== this.sessionId) return
      this.handleSessionError(data)
      return
    }
    if (type === 'session.idle') {
      if (sessionID !== undefined && sessionID !== this.sessionId) return
      this.finishTurn('completed')
      return
    }
    if (type === 'session.status') {
      if (sessionID !== undefined && sessionID !== this.sessionId) return
      const status = isRecord(data.status) ? data.status : null
      const state = stringField(data.status) ?? (status !== null ? stringField(status.type) : undefined)
      if (state === 'idle') this.finishTurn('completed')
      return
    }
    if (sessionID !== this.sessionId) return

    switch (type) {
      case 'session.step.started':
      case 'session.text.started':
        this.resetTextPart()
        break
      case 'session.text.delta':
        this.handleTextDelta(data)
        break
      case 'session.text.ended':
        this.handleTextEnded(data)
        break
      case 'session.reasoning.delta':
        this.handleReasoningDelta(data)
        break
      case 'session.tool.input.started':
        this.handleToolInputStarted(data)
        break
      case 'session.tool.called':
        this.handleToolCalled(data)
        break
      case 'session.tool.progress':
        break
      case 'session.tool.success':
        this.handleToolFinished(data, 'succeeded')
        break
      case 'session.tool.failed':
        this.handleToolFinished(data, 'failed')
        break
      case 'session.diff':
        this.handleDiffEvent(data)
        break
      case 'session.execution.succeeded':
        this.finishTurn('completed')
        break
      case 'session.execution.interrupted':
        this.finishInterrupted()
        break
      case 'session.execution.failed':
        this.handleExecutionFailed(data)
        break
      default:
        break
    }
  }

  private resetTextPart(): void {
    const turn = this.activeTurn
    if (turn === null) return
    turn.partStart = turn.text.length
    turn.partText = ''
  }

  private handleTextDelta(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    const delta = stringField(data.delta)
    if (turn === null || delta === undefined) return
    const text = delta.slice(0, MAX_CHAT_DELTA_CHARS)
    if (text.length === 0) return
    turn.partText += text
    turn.text += text
    this.queue.push({ type: 'text_delta', text })
  }

  private handleTextEnded(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    const full = stringField(data.text)
    if (turn === null || full === undefined) return
    const prefix = turn.text.slice(0, turn.partStart)
    if (full.startsWith(turn.partText)) {
      const rest = full.slice(turn.partText.length)
      if (rest.length > 0) {
        this.queue.push({ type: 'text_delta', text: rest.slice(0, MAX_CHAT_DELTA_CHARS) })
      }
    }
    // 以 part 全文校正该段；前面步骤的文本保留。最终 assistant_message 会替换前端草稿。
    turn.partText = full
    turn.text = `${prefix}${full}`.slice(0, MAX_CHAT_TEXT_CHARS)
  }

  private handleReasoningDelta(data: Record<string, unknown>): void {
    if (this.activeTurn === null) return
    const delta = stringField(data.delta)
    if (delta === undefined) return
    const text = delta.slice(0, MAX_CHAT_DELTA_CHARS)
    if (text.length > 0) this.queue.push({ type: 'reasoning_delta', text })
  }

  private handleToolInputStarted(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    const id = stringField(data.id)
    const name = stringField(data.name)
    if (turn === null || id === undefined || name === undefined) return
    this.toolNames.set(id, name)
    this.queue.push({
      type: 'tool_call',
      id,
      name,
      status: 'started',
      summary: summariseTool(name, undefined),
    })
  }

  private handleToolCalled(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = data.input
    this.toolInputs.set(id, input)
    this.queue.push({
      type: 'tool_call',
      id,
      name,
      status: 'running',
      summary: summariseTool(name, input),
      ...(input !== undefined ? { input: truncate(JSON.stringify(input), MAX_CHAT_TEXT_CHARS) } : {}),
    })
  }

  private handleToolFinished(data: Record<string, unknown>, status: ChatToolStatus): void {
    const turn = this.activeTurn
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = this.toolInputs.get(id)
    const output = toolOutputOf(data)
    this.queue.push({
      type: 'tool_call',
      id,
      name,
      status,
      summary: summariseTool(name, input),
      ...(output !== undefined ? { output } : {}),
    })
    if (status === 'succeeded') this.emitDiffs(diffFiles(data.metadata))
  }

  private handleDiffEvent(data: Record<string, unknown>): void {
    const direct = diffFiles(data)
    if (direct.length > 0) {
      this.emitDiffs(direct)
      return
    }
    const nested = diffFiles(data.diff)
    if (nested.length > 0) this.emitDiffs(nested)
  }

  private emitDiffs(files: readonly OpencodeFileDiff[]): void {
    for (const file of files) {
      const patch = file.patch !== undefined ? file.patch.slice(0, MAX_CHAT_TEXT_CHARS) : undefined
      const key = `${file.file}\u0000${file.additions ?? 0}\u0000${file.deletions ?? 0}\u0000${patch?.slice(0, 64) ?? ''}`
      if (this.emittedDiffs.has(key)) continue
      this.emittedDiffs.add(key)
      this.queue.push({
        type: 'file_diff',
        path: file.file,
        added: file.additions ?? 0,
        removed: file.deletions ?? 0,
        ...(patch !== undefined ? { patch } : {}),
      })
    }
  }

  private handlePermissionAsked(data: Record<string, unknown>): void {
    const id = stringField(data.id)
    if (id === undefined) return
    const action = stringField(data.action) ?? 'tool'
    const resources = Array.isArray(data.resources)
      ? data.resources.filter((item): item is string => typeof item === 'string')
      : []
    const files = diffFiles(data.metadata)
    if (files.length > 0) this.emitDiffs(files)
    const choice = mapPermission(action, resources, files)
    if (this.sessionRules.has(choice.ruleKey)) {
      // 本对话已允许过同一规则：直接回 once；不打扰用户，也不回原生 always。
      void this.autoAnswerPermission(id, choice)
      return
    }
    this.pendingApprovals.set(id, choice)
    this.emitApproval(id, choice)
  }

  private emitApproval(id: string, choice: PermissionChoice): void {
    this.queue.push({
      type: 'approval',
      nativeRef: id,
      kind: choice.kind,
      tool: choice.tool,
      summary: choice.summary,
      ...(choice.target !== undefined ? { target: choice.target } : {}),
      ...(choice.command !== undefined ? { command: choice.command } : {}),
      choices: ['once', 'session', 'reject'],
    })
  }

  private async autoAnswerPermission(id: string, choice: PermissionChoice): Promise<void> {
    const sessionId = this.sessionId
    if (sessionId === null) return
    this.answeredRefs.add(id)
    try {
      const response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(id)}/reply`,
        { decision: 'once' },
      )
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`opencode permission reply failed with HTTP ${response.status}`)
      }
    } catch {
      // 自动回传失败：退回人工确认，避免引擎侧请求一直挂着。
      this.answeredRefs.delete(id)
      this.pendingApprovals.set(id, choice)
      this.emitApproval(id, choice)
    }
  }

  private handlePermissionReplied(data: Record<string, unknown>): void {
    const requestID = stringField(data.requestID)
    if (requestID === undefined) return
    this.pendingApprovals.delete(requestID)
    if (this.answeredRefs.delete(requestID)) return
    this.queue.push({ type: 'approval_cancelled', nativeRef: requestID })
  }

  private handleSessionError(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    if (turn === null) return
    const message = this.errorMessageOf(data)
    const kind = /auth|unauthor|api[-_ ]?key|credential/i.test(message) ? 'auth' : 'engine'
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.queue.push({ type: 'error', kind, message: this.redactText(message) })
    }
    this.finishTurn('failed')
  }

  private handleExecutionFailed(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    if (turn === null) return
    const message = this.errorMessageOf(data)
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.queue.push({ type: 'error', kind: 'engine', message: this.redactText(message) })
    }
    this.finishTurn('failed')
  }

  private finishInterrupted(): void {
    const turn = this.activeTurn
    if (turn === null) return
    if (turn.rejected) {
      this.finishTurn('failed', 'rejected')
      return
    }
    this.finishTurn('interrupted', 'user_interrupt')
  }

  private finishTurn(
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'rejected' | 'host_restart' | 'engine_exit' | 'user_interrupt' | 'user_close',
  ): void {
    const turn = this.activeTurn
    if (turn === null) return
    this.activeTurn = null
    if (turn.text.length > 0) {
      this.queue.push({ type: 'assistant_message', text: turn.text })
    }
    this.queue.push({
      type: 'turn_finished',
      turnId: turn.id,
      state,
      ...(reason !== undefined ? { reason } : {}),
    })
    this.toolNames.clear()
    this.toolInputs.clear()
  }

  private failActiveTurn(
    state: 'completed' | 'interrupted' | 'failed',
    kind: 'auth' | 'network' | 'engine' | 'unsupported' | 'internal',
    message: string,
  ): void {
    const turn = this.activeTurn
    if (turn === null) return
    this.queue.push({ type: 'error', kind, message: this.redactText(message) })
    this.finishTurn(state)
  }

  private failNetwork(message: string): void {
    if (this.networkErrorEmitted) return
    this.networkErrorEmitted = true
    this.queue.push({ type: 'error', kind: 'network', message: this.redactText(message) })
    this.finishTurn('failed')
  }

  private errorMessageOf(data: Record<string, unknown>): string {
    const error = data.error
    if (isRecord(error)) {
      const message = stringField(error.message)
      if (message !== undefined) return truncate(message, MAX_CHAT_TEXT_CHARS)
      if (isRecord(error.data)) {
        const nested = stringField(error.data.message)
        if (nested !== undefined) return truncate(nested, MAX_CHAT_TEXT_CHARS)
      }
    }
    const message = stringField(data.message)
    return message !== undefined ? truncate(message, MAX_CHAT_TEXT_CHARS) : 'OpenCode 执行失败'
  }

  private emitExited(code: number | null): void {
    if (this.exitedEmitted) return
    this.exitedEmitted = true
    this.queue.push({ type: 'exited', code })
  }

  // -------------------------------------------------------------------------
  // 收尾与脱敏
  // -------------------------------------------------------------------------

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child === null || this.childExited) return Promise.resolve(true)
    const child = this.child
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        child.removeListener('exit', onExit)
        resolve(false)
      }, timeoutMs)
      const onExit = (): void => {
        clearTimeout(timer)
        resolve(true)
      }
      child.once('exit', onExit)
    })
  }

  private async terminateChild(): Promise<void> {
    if (this.child !== null && !this.childExited) {
      this.child.kill('SIGTERM')
      const exited = await this.waitForExit(TERMINATE_GRACE_MS)
      if (!exited) {
        this.child.kill('SIGKILL')
        await this.waitForExit(1_000)
      }
    }
    this.destroyEventStream()
  }

  private async removeTempDir(): Promise<void> {
    const dir = this.tempDir
    this.tempDir = null
    if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }

  private redactText(text: string): string {
    let result = text
    for (const secret of this.secrets) {
      if (secret.length === 0) continue
      result = result.split(secret).join('[REDACTED]')
    }
    return result
  }

  private redactError(error: unknown): Error {
    if (error instanceof OpencodeStartError) {
      const message = this.redactText(error.message)
      if (message === error.message) return error
      return new OpencodeStartError(error.kind, message)
    }
    if (error instanceof Error) {
      const message = this.redactText(error.message)
      if (message === error.message) return error
      return new Error(message)
    }
    return new Error(this.redactText(String(error)))
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function responseErrorKind(status: number): 'auth' | 'network' | 'engine' | 'internal' {
  if (status === 401 || status === 403) return 'auth'
  if (status >= 500) return 'engine'
  return 'internal'
}

export function createOpenCodeAdapter(): EngineAdapter {
  return new OpencodeEngineAdapter()
}
