import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { request as httpRequest } from 'node:http'

/**
 * 第一层真实引擎契约测试的启动夹具。
 *
 * 直接驱动锁定版本引擎（不经过 broker 适配器），用来验证真实线字段：
 * - Claude：双向 stream-json stdio。
 * - OpenCode：`serve` HTTP + `/api/event` SSE。
 *
 * 所有测试默认由 `STARHIVE_ENGINE_CONTRACT=1` 开关启用；夹具本身不在导入时启动进程。
 */

export const ENGINE_CONTRACT_ENABLED = process.env['STARHIVE_ENGINE_CONTRACT'] === '1'

export const CLAUDE_BIN =
  process.env['STARHIVE_CLAUDE_BIN'] ??
  join(homedir(), '.local/share/starhive-broker2/engines/claude/2.1.330/package/claude')

export const OPENCODE_BIN =
  process.env['STARHIVE_OPENCODE_BIN'] ??
  join(homedir(), '.local/share/starhive-broker2/engines/opencode/2.2.1/package/bin/opencode')

export function claudeBinaryAvailable(): boolean {
  return existsSync(CLAUDE_BIN)
}

export function opencodeBinaryAvailable(): boolean {
  return existsSync(OPENCODE_BIN)
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

type JsonRecord = Record<string, unknown>

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function truncate(value: string, limit = 800): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/** 抽取 Anthropic 请求体的 `system` 字段文本（字符串或 text block 数组）。 */
export function systemTextOf(body: unknown): string {
  if (!isRecord(body)) return ''
  const system = body['system']
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) return ''
  return system.flatMap(block => (isRecord(block) && typeof block['text'] === 'string' ? [block['text']] : [])).join('\n')
}

/** 抽取请求体 messages 里所有文本（含 role:system 的注入消息）。 */
export function messageTextOf(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body['messages'])) return ''
  const parts: string[] = []
  for (const message of body['messages']) {
    if (!isRecord(message)) continue
    const content = message['content']
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block === 'string') parts.push(block)
      else if (isRecord(block) && typeof block['text'] === 'string') parts.push(block['text'])
    }
  }
  return parts.join('\n')
}

export function bodyTextOf(body: unknown): string {
  return `${systemTextOf(body)}\n${messageTextOf(body)}`
}

export function requestTextOf(bodies: readonly unknown[]): string {
  return bodies.map(bodyTextOf).join('\n')
}

/** 从请求体的注入消息里找出 plan 模式给出的计划文件路径。 */
export function extractPlanFilePath(bodies: readonly unknown[]): string | undefined {
  for (const body of bodies) {
    const text = messageTextOf(body)
    const match = /(?:create your plan at|plan file exists at|plan file is located at)\s+(\S+?\.md)/i.exec(text)
    if (match?.[1] !== undefined) return match[1]
  }
  return undefined
}

/** 抓取 plan 模式对模型说明计划文件的那段文字。 */
export function extractPlanInstruction(bodies: readonly unknown[]): string | undefined {
  for (const body of bodies) {
    const text = messageTextOf(body)
    const index = text.indexOf('## Plan File Info:')
    if (index >= 0) return text.slice(index, index + 800)
  }
  return undefined
}

export async function waitFor<T>(
  predicate: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  timeoutMs = 15_000,
  label = 'condition',
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value !== undefined && value !== false && value !== null) return value
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await delay(intervalMs)
  }
}

export interface TempLayout {
  root: string
  home: string
  config: string
  work: string
  tmp: string
  xdgConfig: string
  xdgData: string
  xdgState: string
  xdgCache: string
}

export async function createTempLayout(prefix: string): Promise<TempLayout> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const layout: TempLayout = {
    root,
    home: join(root, 'home'),
    config: join(root, 'config'),
    work: join(root, 'work'),
    tmp: join(root, 'tmp'),
    xdgConfig: join(root, 'xdg-config'),
    xdgData: join(root, 'data'),
    xdgState: join(root, 'state'),
    xdgCache: join(root, 'cache'),
  }
  await Promise.all(
    Object.values(layout)
      .filter(value => value !== root)
      .map(value => mkdir(value, { recursive: true, mode: 0o700 })),
  )
  return layout
}

export async function removeTempLayout(layout: TempLayout): Promise<void> {
  await rm(layout.root, { recursive: true, force: true })
}

function baseProcessEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    ...(process.env['LANG'] !== undefined ? { LANG: process.env['LANG'] } : {}),
    NO_PROXY: '*',
    no_proxy: '*',
    http_proxy: '',
    https_proxy: '',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
  }
}

// ---------------------------------------------------------------------------
// Claude Code：双向 stream-json
// ---------------------------------------------------------------------------

export interface ClaudeProcessOptions {
  layout: TempLayout
  baseUrl: string
  canary: string
  mode?: string
  checkpoint?: boolean
  replayUserMessages?: boolean
  extraArgs?: readonly string[]
  autoAnswer?: ClaudeAutoAnswer | null
}

/** 返回 null 表示由测试自己回答；返回对象则立即写入 control_response。 */
export type ClaudeAutoAnswer = (request: JsonRecord, requestId: string) => JsonRecord | null

function defaultClaudeAutoAnswer(request: JsonRecord): JsonRecord {
  const input = isRecord(request['input']) ? request['input'] : {}
  const toolUseId = stringField(request['tool_use_id'])
  return {
    behavior: 'allow',
    updatedInput: input,
    ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
  }
}

export class ClaudeProcess {
  readonly frames: unknown[] = []
  private readonly stderrLines: string[] = []
  private readonly child: ChildProcessWithoutNullStreams
  private autoAnswer: ClaudeAutoAnswer | null
  private exited = false
  private exitCode: number | null = null

  private constructor(child: ChildProcessWithoutNullStreams, autoAnswer: ClaudeAutoAnswer | null) {
    this.child = child
    this.autoAnswer = autoAnswer
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length > 0) this.handleLine(line)
        index = buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrLines.push(chunk)
    })
    child.once('exit', (code: number | null) => {
      this.exited = true
      this.exitCode = code
    })
  }

  static async start(options: ClaudeProcessOptions): Promise<ClaudeProcess> {
    const env: NodeJS.ProcessEnv = {
      ...baseProcessEnv(),
      HOME: options.layout.home,
      TMPDIR: options.layout.tmp,
      CLAUDE_CONFIG_DIR: options.layout.config,
      ANTHROPIC_BASE_URL: options.baseUrl,
      ANTHROPIC_AUTH_TOKEN: options.canary,
      ANTHROPIC_MODEL: 'group/main',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
    }
    if (options.checkpoint === true) env['CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING'] = '1'
    const args = [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      '--permission-mode',
      options.mode ?? 'default',
      '--allow-dangerously-skip-permissions',
      '--strict-mcp-config',
      '--await-initialize',
    ]
    if (options.replayUserMessages === true) args.push('--replay-user-messages')
    if (options.extraArgs !== undefined) args.push(...options.extraArgs)
    const child = spawn(CLAUDE_BIN, args, {
      cwd: options.layout.work,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams
    return new ClaudeProcess(
      child,
      options.autoAnswer === undefined ? defaultClaudeAutoAnswer : options.autoAnswer,
    )
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get stderrText(): string {
    return this.stderrLines.join('')
  }

  get hasExited(): boolean {
    return this.exited
  }

  get exitCodeValue(): number | null {
    return this.exitCode
  }

  setAutoAnswer(answer: ClaudeAutoAnswer | null): void {
    this.autoAnswer = answer
  }

  send(frame: unknown): void {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  initialize(): string {
    return this.sendControl('initialize')
  }

  sendControl(subtype: string, extra: JsonRecord = {}): string {
    const requestId = `ctl-${subtype}-${randomBytes(4).toString('hex')}`
    this.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype, ...extra },
    })
    return requestId
  }

  sendUser(text: string, options: { uuid?: string; priority?: string } = {}): string {
    const uuid = options.uuid ?? randomUUID()
    this.send({
      type: 'user',
      ...(options.priority !== undefined ? { priority: options.priority } : {}),
      uuid,
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
      session_id: '',
    })
    return uuid
  }

  waitForFrame(
    predicate: (frame: unknown) => boolean,
    timeoutMs = 15_000,
    label = 'claude frame',
  ): Promise<unknown> {
    return waitFor(() => this.frames.find(predicate), timeoutMs, label)
  }

  waitForResult(timeoutMs = 30_000): Promise<unknown> {
    return this.waitForFrame(frame => isRecord(frame) && frame['type'] === 'result', timeoutMs, 'claude result')
  }

  waitForControlResponse(requestId: string, timeoutMs = 15_000): Promise<JsonRecord> {
    return waitFor(
      () => {
        const frame = this.frames.find(
          value =>
            isRecord(value) &&
            value['type'] === 'control_response' &&
            isRecord(value['response']) &&
            value['response']['request_id'] === requestId,
        )
        if (!isRecord(frame) || !isRecord(frame['response'])) return undefined
        // 返回内层 response 对象（subtype / response / error / request_id）。
        return frame['response']
      },
      timeoutMs,
      `control response ${requestId}`,
    )
  }

  answerControl(requestId: string, response: JsonRecord): void {
    this.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    })
  }

  async close(): Promise<void> {
    try {
      this.child.stdin.end()
    } catch {
      // 已关闭。
    }
    const exited = await this.waitForExit(2_000)
    if (!exited) {
      this.child.kill('SIGTERM')
      const terminated = await this.waitForExit(1_500)
      if (!terminated) this.child.kill('SIGKILL')
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.exited) return true
      await delay(50)
    }
    return this.exited
  }

  private handleLine(line: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      frame = { type: 'non_json', line }
    }
    this.frames.push(frame)
    if (!isRecord(frame) || frame['type'] !== 'control_request') return
    const request = frame['request']
    const requestId = stringField(frame['request_id'])
    if (!isRecord(request) || requestId === undefined) return
    if (request['subtype'] !== 'can_use_tool') return
    const answer = this.autoAnswer?.(request, requestId)
    if (answer === null || answer === undefined) return
    this.answerControl(requestId, answer)
  }
}

// ---------------------------------------------------------------------------
// OpenCode：HTTP + SSE
// ---------------------------------------------------------------------------

export interface OpenCodeEvent {
  type?: string
  data?: JsonRecord
  [key: string]: unknown
}

export interface HttpResult {
  status: number
  body: string
  json: unknown
}

export type OpenCodeEventHandler = (event: OpenCodeEvent, server: OpenCodeServer) => void

export interface OpenCodeServerOptions {
  layout: TempLayout
  fakeBaseUrl: string
  canary: string
  onEvent?: OpenCodeEventHandler
}

function parseJson(text: string): unknown {
  if (text.length === 0) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function findFreePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolvePromise(port)
        else reject(new Error('failed to allocate port'))
      })
    })
  })
}

/** 只按记录到的 PID 所在的进程组发信号；不使用按模式杀进程。 */
function signalChildGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // 已退出。
    }
  }
}

export class OpenCodeServer {
  readonly events: OpenCodeEvent[] = []
  private readonly child: ChildProcess
  private readonly portNumber: number
  private readonly serverPassword: string
  private readonly layout: TempLayout
  private sseRequest: ReturnType<typeof httpRequest> | null = null
  private stderrText = ''
  private closed = false
  private onEvent: OpenCodeEventHandler | undefined

  private constructor(child: ChildProcess, port: number, serverPassword: string, layout: TempLayout) {
    this.child = child
    this.portNumber = port
    this.serverPassword = serverPassword
    this.layout = layout
    child.stdout?.on('data', () => undefined)
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderrText = `${this.stderrText}${chunk}`.slice(-8_000)
    })
    child.once('exit', () => undefined)
  }

  static async start(options: OpenCodeServerOptions): Promise<OpenCodeServer> {
    const { layout } = options
    const serverPassword = randomBytes(12).toString('hex')
    const config = {
      update: 'disable',
      share: 'disabled',
      warming: false,
      providers: {
        magpie: {
          package: '@opencode/ai/providers/anthropic-compatible',
          env: ['MAGPIE_KEY'],
          settings: { baseURL: options.fakeBaseUrl },
          models: { 'group/main': { name: 'group/main' } },
        },
      },
    }
    await writeFile(join(layout.config, 'opencode.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8')
    const port = await findFreePort()
    const env: NodeJS.ProcessEnv = {
      ...baseProcessEnv(),
      HOME: layout.home,
      TMPDIR: layout.tmp,
      XDG_CONFIG_HOME: layout.xdgConfig,
      XDG_DATA_HOME: layout.xdgData,
      XDG_STATE_HOME: layout.xdgState,
      XDG_CACHE_HOME: layout.xdgCache,
      OPENCODE_CONFIG_DIR: layout.config,
      OPENCODE_CONFIG: join(layout.config, 'opencode.json'),
      OPENCODE_DB: join(layout.xdgState, 'opencode.db'),
      OPENCODE_SERVER_PASSWORD: serverPassword,
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FILEWATCHER: '1',
      MAGPIE_KEY: options.canary,
    }
    const child = spawn(OPENCODE_BIN, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: layout.work,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 自成进程组：关闭时按记录的 PID 杀整组，避免 serve 再派生的子进程残留。
      detached: true,
    })
    const server = new OpenCodeServer(child, port, serverPassword, layout)
    server.onEvent = options.onEvent
    try {
      await server.waitReady()
      await server.connectSse()
    } catch (error) {
      signalChildGroup(child, 'SIGTERM')
      throw error
    }
    return server
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get stderrTail(): string {
    return this.stderrText
  }

  get chatDirectory(): string {
    return this.layout.work
  }

  setOnEvent(handler: OpenCodeEventHandler | undefined): void {
    this.onEvent = handler
  }

  private authHeaders(): Record<string, string> {
    const token = Buffer.from(`opencode:${this.serverPassword}`, 'utf8').toString('base64')
    return { authorization: `Basic ${token}`, 'x-opencode-directory': this.layout.work }
  }

  request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<HttpResult> {
    return new Promise((resolvePromise, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: this.portNumber,
          method,
          path,
          headers: {
            ...this.authHeaders(),
            ...(payload !== undefined
              ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
              : {}),
          },
        },
        response => {
          const chunks: Buffer[] = []
          response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            resolvePromise({ status: response.statusCode ?? 0, body: text, json: parseJson(text) })
          })
          response.on('error', reject)
        },
      )
      request.setTimeout(30_000, () => request.destroy(new Error('opencode request timeout')))
      request.on('error', reject)
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  private async waitReady(): Promise<void> {
    try {
      await waitFor(
        async () => {
          try {
            const result = await this.request('GET', '/api/session')
            return result.status >= 200 && result.status < 300 ? true : undefined
          } catch {
            // 进程尚未监听端口时 connect 会被拒绝，继续轮询。
            return undefined
          }
        },
        30_000,
        'opencode serve ready',
        200,
      )
    } catch (error) {
      throw new Error(`OpenCode 未就绪：${this.stderrText.trim() || String(error)}`)
    }
  }

  private connectSse(): Promise<void> {
    const sseRequest = createSseRequest(this.portNumber, this.serverPassword, this.layout.work)
    this.sseRequest = sseRequest
    return new Promise((resolvePromise, reject) => {
      sseRequest.on('response', response => {
        if (response.statusCode !== 200) {
          response.resume()
          reject(new Error(`OpenCode 事件流连接失败（HTTP ${response.statusCode ?? 0}）`))
          return
        }
        response.setEncoding('utf8')
        let buffer = ''
        response.on('data', (chunk: string) => {
          buffer += chunk
          let index = buffer.indexOf('\n')
          while (index >= 0) {
            const line = buffer.slice(0, index).replace(/\r$/, '')
            buffer = buffer.slice(index + 1)
            if (line.startsWith('data:')) {
              const payload = line.slice(5).trim()
              if (payload.length > 0) {
                const parsed = parseJson(payload)
                if (isRecord(parsed)) {
                  const event = parsed as OpenCodeEvent
                  this.events.push(event)
                  this.onEvent?.(event, this)
                }
              }
            }
            index = buffer.indexOf('\n')
          }
        })
        response.on('error', () => undefined)
        resolvePromise()
      })
      sseRequest.on('error', error => reject(error))
      sseRequest.end()
    })
  }

  async createSession(title = 'contract'): Promise<string> {
    const result = await this.request('POST', '/api/session', {
      title,
      location: { directory: this.layout.work },
      agent: 'build',
      model: { id: 'group/main', providerID: 'magpie' },
    })
    const id = isRecord(result.json) && isRecord(result.json['data']) ? stringField(result.json['data']['id']) : undefined
    if (result.status < 200 || result.status >= 300 || id === undefined) {
      throw new Error(`创建 OpenCode 会话失败（HTTP ${result.status}）：${result.body.slice(0, 300)}`)
    }
    return id
  }

  async prompt(sessionId: string, text: string): Promise<void> {
    const result = await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text })
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`OpenCode prompt 失败（HTTP ${result.status}）：${result.body.slice(0, 300)}`)
    }
  }

  waitForEvent(
    predicate: (event: OpenCodeEvent) => boolean,
    timeoutMs = 20_000,
    label = 'opencode event',
  ): Promise<OpenCodeEvent> {
    return waitFor(() => this.events.find(predicate), timeoutMs, label)
  }

  succeededCount(sessionId: string): number {
    return this.events.filter(
      event => event.type === 'session.execution.succeeded' && event.data?.['sessionID'] === sessionId,
    ).length
  }

  async waitForExecution(sessionId: string, count: number, timeoutMs = 30_000): Promise<void> {
    await waitFor(
      () => {
        const failed = this.events.find(
          event => event.type === 'session.execution.failed' && event.data?.['sessionID'] === sessionId,
        )
        if (failed !== undefined) {
          const error = failed.data?.['error']
          throw new Error(`OpenCode 执行失败：${JSON.stringify(error)}`)
        }
        return this.succeededCount(sessionId) >= count ? true : undefined
      },
      timeoutMs,
      `opencode execution ${count} for ${sessionId}`,
      100,
    )
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.sseRequest?.destroy()
    signalChildGroup(this.child, 'SIGTERM')
    const exited = await this.waitForExit(2_000)
    if (!exited) {
      signalChildGroup(this.child, 'SIGKILL')
      await this.waitForExit(1_000)
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return true
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return true
      await delay(50)
    }
    return this.child.exitCode !== null || this.child.signalCode !== null
  }
}

function createSseRequest(port: number, serverPassword: string, directory: string): ReturnType<typeof httpRequest> {
  const token = Buffer.from(`opencode:${serverPassword}`, 'utf8').toString('base64')
  return httpRequest({
    host: '127.0.0.1',
    port,
    path: '/api/event',
    method: 'GET',
    headers: { authorization: `Basic ${token}`, accept: 'text/event-stream', 'x-opencode-directory': directory },
  })
}

// ---------------------------------------------------------------------------
// 其它
// ---------------------------------------------------------------------------

/** 在 work 目录初始化 git 仓库并提交当前文件（revert/stage 依赖 git 快照）。 */
export function initGitRepo(work: string): void {
  const run = (args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd: work, stdio: 'pipe' })
  }
  run(['init', '-q'])
  run(['config', 'user.email', 'contract@example.com'])
  run(['config', 'user.name', 'contract'])
  run(['add', '-A'])
  run(['commit', '-q', '-m', 'init'])
}

export function gitStatus(work: string): string {
  return execFileSync('git', ['status', '--porcelain'], { cwd: work, stdio: 'pipe' }).toString('utf8')
}

export function gitLog(work: string): string {
  return execFileSync('git', ['log', '--oneline', '--all'], { cwd: work, stdio: 'pipe' }).toString('utf8')
}

export function isGitRepo(work: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: work, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

/** 递归把 canary 替换掉，避免写进探针 JSON。 */
export function redactCanary<T>(value: T, canary: string): T {
  const text = JSON.stringify(value)
  if (text === undefined) return value
  return JSON.parse(text.split(canary).join('[canary]')) as T
}

export function containsCanary(value: unknown, canary: string): boolean {
  const text = JSON.stringify(value)
  return typeof text === 'string' && text.includes(canary)
}

/** 探针 JSON 目录：仓库根 `.tmp/engine-probes`（可用 env 覆盖）。 */
export async function writeProbeJson(name: string, payload: unknown, canary: string): Promise<string> {
  const directory = process.env['STARHIVE_ENGINE_PROBE_DIR'] ?? resolve(process.cwd(), '.tmp', 'engine-probes')
  await mkdir(directory, { recursive: true })
  const file = join(directory, `${name}.json`)
  await writeFile(file, `${JSON.stringify(redactCanary(payload, canary), null, 2)}\n`, 'utf8')
  return file
}

/** 把逐帧 JSON 压成可读摘要（保留真实字段名），供主会话阅读。 */
export function digestFrames(frames: readonly unknown[]): unknown[] {
  return frames.map(frame => digestFrame(frame))
}

function digestFrame(frame: unknown): unknown {
  if (!isRecord(frame)) return frame
  const type = stringField(frame['type']) ?? 'unknown'
  if (type === 'stream_event') {
    const event = isRecord(frame['event']) ? frame['event'] : {}
    const eventType = stringField(event['type'])
    const delta = isRecord(event['delta']) ? event['delta'] : undefined
    const block = isRecord(event['content_block']) ? event['content_block'] : undefined
    return {
      type,
      eventType,
      ...(delta !== undefined
        ? {
            deltaType: stringField(delta['type']),
            deltaFields: Object.keys(delta),
            ...(typeof delta['thinking'] === 'string' ? { thinking: truncate(delta['thinking']) } : {}),
            ...(typeof delta['text'] === 'string' ? { text: truncate(delta['text']) } : {}),
            ...(typeof delta['partial_json'] === 'string' ? { partialJson: truncate(delta['partial_json']) } : {}),
          }
        : {}),
      ...(block !== undefined ? { contentBlockType: stringField(block['type']) } : {}),
    }
  }
  if (type === 'assistant') {
    const message = isRecord(frame['message']) ? frame['message'] : {}
    const content = Array.isArray(message['content']) ? message['content'] : []
    return {
      type,
      uuid: stringField(frame['uuid']),
      content: content.map(block => {
        if (!isRecord(block)) return block
        const blockType = stringField(block['type'])
        if (blockType === 'tool_use') {
          return { type: blockType, id: stringField(block['id']), name: stringField(block['name']), input: block['input'] }
        }
        if (blockType === 'thinking') {
          return { type: blockType, thinking: truncate(stringField(block['thinking']) ?? '') }
        }
        if (blockType === 'text') {
          return { type: blockType, text: truncate(stringField(block['text']) ?? '') }
        }
        return { type: blockType }
      }),
    }
  }
  if (type === 'user') {
    const message = isRecord(frame['message']) ? frame['message'] : {}
    const content = Array.isArray(message['content']) ? message['content'] : []
    return {
      type,
      uuid: stringField(frame['uuid']),
      content: content.map(block => {
        if (!isRecord(block)) return block
        const blockType = stringField(block['type'])
        if (blockType === 'tool_result') {
          const raw = block['content']
          return {
            type: blockType,
            toolUseId: stringField(block['tool_use_id']),
            isError: block['is_error'] === true,
            content: truncate(typeof raw === 'string' ? raw : JSON.stringify(raw)),
          }
        }
        return { type: blockType, text: truncate(stringField(block['text']) ?? '') }
      }),
      toolUseResult: frame['tool_use_result'],
      toolResultMeta: frame['tool_result_meta'],
    }
  }
  if (type === 'control_request') {
    return { type, requestId: stringField(frame['request_id']), request: frame['request'] }
  }
  if (type === 'control_response') {
    const response = isRecord(frame['response']) ? frame['response'] : {}
    return {
      type,
      requestId: stringField(response['request_id']),
      subtype: stringField(response['subtype']),
      response: response['response'],
      error: response['error'],
    }
  }
  if (type === 'system') {
    return {
      type,
      subtype: stringField(frame['subtype']),
      sessionId: stringField(frame['session_id']),
      ...(Array.isArray(frame['slash_commands']) ? { slashCommandCount: frame['slash_commands'].length } : {}),
      ...(Array.isArray(frame['terminal_slash_commands'])
        ? { terminalSlashCommandCount: frame['terminal_slash_commands'].length }
        : {}),
      ...(Array.isArray(frame['tools']) ? { toolCount: frame['tools'].length } : {}),
      ...(typeof frame['status'] === 'string' ? { status: frame['status'] } : {}),
      ...(typeof frame['permissionMode'] === 'string' ? { permissionMode: frame['permissionMode'] } : {}),
    }
  }
  if (type === 'command_lifecycle') {
    return {
      type,
      commandUuid: stringField(frame['command_uuid']),
      state: stringField(frame['state']),
      uuid: stringField(frame['uuid']),
    }
  }
  if (type === 'result') {
    return {
      type,
      stopReason: stringField(frame['stop_reason']),
      isError: frame['is_error'] === true,
      result: truncate(stringField(frame['result']) ?? ''),
    }
  }
  if (type === 'tool_progress' || type === 'tool_use_summary') {
    return { type, frame }
  }
  return frame
}

/** 从 digest 后的帧里找出真实字段（测试断言也复用这些真实帧）。 */
export function framesOfType(frames: readonly unknown[], type: string): JsonRecord[] {
  return frames.filter((frame): frame is JsonRecord => isRecord(frame) && frame['type'] === type)
}
