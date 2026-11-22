import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { AdapterEvent, EngineRuntime } from '../contracts.js'
import { createOpenCodeAdapter, OpencodeStartError } from './opencode.js'

/**
 * 用可执行的假 `opencode serve` 验证适配器：v2 HTTP/SSE、Basic Auth、
 * 事件映射、审批回传、模式切换、进程退出与密钥脱敏。
 */

const RUNTIME_SECRET = 'runtime-secret-value'
const CHAT_ID = 'abcdefabcdef'

const FAKE_SOURCE =
  '#!' +
  process.execPath +
  '\n' +
  String.raw`
const http = require('node:http')
const fs = require('node:fs')

const argv = process.argv.slice(2)
const portIndex = argv.indexOf('--port')
const port = portIndex >= 0 ? Number(argv[portIndex + 1]) : 0
const password = process.env.OPENCODE_SERVER_PASSWORD || ''
const logPath = process.env.FAKE_OPENCODE_LOG || ''
const runtimeSecret = process.env.MAGPIE_KEY || ''

function log(entry) {
  if (!logPath) return
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n')
}

log({
  kind: 'argv',
  argv,
  leaksPassword: password.length > 0 && argv.join(' ').includes(password),
  leaksRuntimeSecret: runtimeSecret.length > 0 && argv.join(' ').includes(runtimeSecret),
})
log({
  kind: 'env',
  passwordLength: password.length,
  hasRuntimeSecret: runtimeSecret.length > 0,
  configDir: process.env.OPENCODE_CONFIG_DIR,
  configFile: process.env.OPENCODE_CONFIG,
  home: process.env.HOME,
  data: process.env.XDG_DATA_HOME,
  state: process.env.XDG_STATE_HOME,
  cache: process.env.XDG_CACHE_HOME,
  tmp: process.env.TMPDIR,
  db: process.env.OPENCODE_DB,
})

let sessionId = ''
let sessionSeq = 0
let currentAgent = 'build'
const childSessionId = 'ses_child_1'
const streams = new Set()
let replyHandler = null
let interruptHandler = null

const expectedAuth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')

const shellPayloads = {
  sh_test_1: 'hello\nworld\n',
}

function shellChunk(shellID, cursor) {
  const full = Buffer.from(shellPayloads[shellID] || '')
  const start = Math.max(0, Math.min(cursor, full.length))
  const end = Math.min(start + 6, full.length)
  return {
    output: full.subarray(start, end).toString('utf8'),
    cursor: end,
    size: full.length,
    truncated: end < full.length,
  }
}

function sendSession(sid, type, data) {
  const payload = Object.assign({ sessionID: sid }, data || {})
  const frame = 'data: ' + JSON.stringify({ type, data: payload }) + '\n\n'
  for (const res of streams) {
    try { res.write(frame) } catch {}
  }
}

function send(type, data) {
  sendSession(sessionId, type, data)
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try { resolve(text ? JSON.parse(text) : {}) } catch { resolve({}) }
    })
  })
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': body.length })
  res.end(body)
}

function runScenario(text) {
  if (text === 'hello') {
    send('session.text.delta', { delta: 'Hello' })
    send('session.text.delta', { delta: ' world' })
    send('session.reasoning.delta', { delta: 'Let me think' })
    send('session.tool.input.started', { id: 'tool-1', name: 'edit' })
    send('session.tool.called', { id: 'tool-1', input: { path: 'README.md', oldString: 'a', newString: 'b' } })
    send('session.tool.success', {
      id: 'tool-1',
      content: [{ type: 'text', text: 'Edited README.md' }],
      metadata: {
        files: [
          { file: 'README.md', patch: '@@ -1 +1 @@\n-a\n+b\n', status: 'modified', additions: 1, deletions: 1 },
        ],
      },
    })
    send('session.text.ended', { text: 'Hello world' })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'approve-rules') {
    send('session.text.delta', { delta: 'Checking' })
    let stage = 0
    let activeId = ''
    function handleAnswer(decision) {
      send('permission.replied', { requestID: activeId, reply: decision })
      stage += 1
      if (stage === 1) {
        ask('per-auto-2', 'ls')
      } else if (stage === 2) {
        ask('per-auto-3', 'pwd')
      } else {
        send('session.tool.success', { id: 'tool-1', content: [{ type: 'text', text: 'ok' }] })
        send('session.text.delta', { delta: 'done' })
        send('session.text.ended', { text: 'Checkingdone' })
        send('session.execution.succeeded', {})
      }
    }
    function ask(id, command) {
      activeId = id
      replyHandler = handleAnswer
      send('permission.asked', {
        id,
        action: 'shell',
        resources: [command],
        source: { type: 'tool', messageID: 'msg_x', id: 'tool-1' },
      })
    }
    ask('per-auto-1', 'ls')
    return
  }
  if (text.indexOf('approve-') === 0) {
    send('session.text.delta', { delta: 'Checking' })
    const rid = 'per-' + text.slice('approve-'.length)
    replyHandler = function (decision) {
      send('permission.replied', { requestID: rid, reply: decision })
      if (decision === 'reject') {
        send('session.tool.failed', { id: 'tool-1', error: { message: 'rejected' } })
        send('session.execution.interrupted', {})
      } else {
        send('session.tool.success', { id: 'tool-1', content: [{ type: 'text', text: 'ok' }] })
        send('session.text.delta', { delta: 'done' })
        send('session.text.ended', { text: 'Checkingdone' })
        send('session.execution.succeeded', {})
      }
    }
    send('permission.asked', {
      id: rid,
      action: 'shell',
      resources: [text === 'approve-reject' ? 'false' : 'ls'],
      save: ['ls *'],
      source: { type: 'tool', messageID: 'msg_x', id: 'tool-1' },
    })
    return
  }
  if (text === 'parts') {
    send('session.step.started', {})
    send('session.text.started', { ordinal: 0 })
    send('session.text.delta', { delta: 'Alpha' })
    send('session.text.ended', { text: 'Alpha' })
    send('session.tool.input.started', { id: 'tool-2', name: 'read' })
    send('session.tool.called', { id: 'tool-2', input: { path: 'README.md' } })
    send('session.tool.success', { id: 'tool-2', content: [{ type: 'text', text: 'ok' }] })
    send('session.step.started', {})
    send('session.text.started', { ordinal: 0 })
    send('session.text.delta', { delta: 'Beta' })
    send('session.text.ended', { text: 'Beta' })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'v3-tools') {
    send('session.reasoning.started', { assistantMessageID: 'msg_r', ordinal: 0 })
    send('session.reasoning.delta', { assistantMessageID: 'msg_r', ordinal: 0, delta: '思考中' })
    send('session.reasoning.ended', { assistantMessageID: 'msg_r', ordinal: 0, text: '思考中' })
    send('session.tool.input.started', { id: 'tool-shell', name: 'shell' })
    send('session.tool.called', { id: 'tool-shell', input: { command: 'echo hi', workdir: '/tmp/work' } })
    send('session.tool.success', {
      id: 'tool-shell',
      content: [{ type: 'text', text: 'hi\n' }],
      metadata: { status: 'completed', exit: 0 },
    })
    send('session.tool.input.started', { id: 'tool-edit', name: 'edit' })
    send('session.tool.called', {
      id: 'tool-edit',
      input: { path: 'README.md', oldString: 'a', newString: 'b' },
    })
    send('session.tool.success', {
      id: 'tool-edit',
      content: [{ type: 'text', text: 'Edited README.md' }],
      metadata: {
        files: [
          { file: 'README.md', patch: '@@ -1 +1 @@\n-a\n+b\n', additions: 2, deletions: 1 },
        ],
      },
    })
    send('session.tool.input.started', { id: 'tool-read', name: 'read' })
    send('session.tool.called', { id: 'tool-read', input: { path: 'src/a.ts' } })
    send('session.tool.success', { id: 'tool-read', content: [{ type: 'text', text: 'file' }] })
    send('session.tool.input.started', { id: 'tool-todo', name: 'todowrite' })
    send('session.tool.called', {
      id: 'tool-todo',
      input: {
        todos: [
          { content: '写测试', status: 'in_progress' },
          { content: '跑测试', status: 'pending' },
        ],
      },
    })
    send('session.tool.success', {
      id: 'tool-todo',
      content: [{ type: 'text', text: 'Todos updated' }],
      metadata: {
        todos: [
          { content: '写测试', status: 'completed' },
          { content: '跑测试', status: 'in_progress' },
        ],
      },
    })
    send('session.tool.input.started', { id: 'tool-sub', name: 'subagent' })
    send('session.tool.called', {
      id: 'tool-sub',
      input: { description: '查代码', prompt: 'find foo', agent: 'explore' },
    })
    send('session.tool.progress', {
      id: 'tool-sub',
      metadata: { sessionID: childSessionId, status: 'running' },
    })
    sendSession(childSessionId, 'session.tool.input.started', { id: 'tool-child', name: 'grep' })
    sendSession(childSessionId, 'session.tool.called', { id: 'tool-child', input: { pattern: 'foo' } })
    sendSession(childSessionId, 'session.tool.success', {
      id: 'tool-child',
      content: [{ type: 'text', text: 'match' }],
    })
    send('session.tool.success', {
      id: 'tool-sub',
      content: [{ type: 'text', text: '<subagent sessionID="' + childSessionId + '"/>' }],
      metadata: { sessionID: childSessionId, status: 'completed' },
    })
    send('session.text.delta', { delta: 'done' })
    send('session.text.ended', { text: 'done' })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'v3-shell') {
    send('session.tool.input.started', { id: 'tool-shell', name: 'shell' })
    send('session.tool.called', { id: 'tool-shell', input: { command: 'echo hello' } })
    send('session.tool.progress', { id: 'tool-shell', metadata: { shellID: 'sh_test_1' } })
    setTimeout(function () {
      send('session.tool.success', {
        id: 'tool-shell',
        content: [{ type: 'text', text: 'hello\nworld\n' }],
        metadata: { status: 'completed', exit: 0 },
      })
      send('session.execution.succeeded', {})
    }, 1500)
    return
  }
  if (text === 'v3-usage') {
    send('session.step.started', {
      assistantMessageID: 'msg_u1',
      agent: 'build',
      model: { id: 'group/main', providerID: 'magpie', variant: 'default' },
      started: 1,
    })
    send('session.step.ended', {
      assistantMessageID: 'msg_u1',
      finish: 'stop',
      tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
      cost: 0,
    })
    send('session.step.started', {
      assistantMessageID: 'msg_u2',
      agent: 'build',
      model: { id: 'no-limit', providerID: 'magpie' },
      started: 2,
    })
    send('session.step.ended', {
      assistantMessageID: 'msg_u2',
      finish: 'stop',
      tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
    })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'v3-compaction') {
    send('session.step.started', {
      assistantMessageID: 'msg_c1',
      agent: 'build',
      model: { id: 'group/main', providerID: 'magpie' },
    })
    send('session.step.ended', {
      assistantMessageID: 'msg_c1',
      tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    send('session.compaction.started', { reason: 'auto' })
    send('session.compaction.ended', {
      reason: 'auto',
      model: { id: 'group/main', providerID: 'magpie' },
      text: 'summary',
      cost: 0,
      tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    send('session.compaction.started', { reason: 'manual' })
    send('session.compaction.failed', {
      reason: 'manual',
      error: { message: 'compaction boom' },
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'v3-model') {
    send('session.step.started', {
      assistantMessageID: 'msg_m1',
      agent: 'build',
      model: { id: 'group/main', providerID: 'magpie', variant: 'default' },
    })
    send('session.step.ended', {
      assistantMessageID: 'msg_m1',
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    send('session.model.selected', {
      model: { id: 'other-model', providerID: 'magpie' },
      previous: { id: 'group/main', providerID: 'magpie' },
    })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'catalog-change') {
    send('mcp.status.changed', { server: 'demo' })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'slow') {
    send('session.text.delta', { delta: 'partial' })
    interruptHandler = function () {
      send('session.execution.interrupted', {})
    }
    return
  }
  if (text === 'exit') {
    send('session.text.delta', { delta: 'bye' })
    setTimeout(function () { process.exit(7) }, 100)
    return
  }
  if (text === 'fail') {
    send('session.error', { error: { message: 'boom ' + runtimeSecret } })
    setTimeout(function () { send('session.execution.failed', {}) }, 20)
    return
  }
  send('session.text.delta', { delta: 'ok' })
  send('session.text.ended', { text: 'ok' })
  send('session.execution.succeeded', {})
}

const server = http.createServer(async function (req, res) {
  const url = (req.url || '').split('?')[0]
  const auth = req.headers['authorization']
  const authOk = auth === expectedAuth
  log({
    kind: 'http',
    method: req.method,
    path: url,
    auth: authOk ? 'ok' : 'bad',
    directory: req.headers['x-opencode-directory'],
  })
  if (!authOk) { json(res, 401, { error: 'unauthorized' }); return }
  if (req.method === 'GET' && url === '/api/session') { json(res, 200, { data: [] }); return }
  if (req.method === 'POST' && url === '/api/session') {
    const body = await readBody(req)
    sessionSeq += 1
    sessionId = 'ses_test_' + sessionSeq
    if (body.agent) currentAgent = body.agent
    log({ kind: 'session.create', body })
    json(res, 200, { data: { id: sessionId } })
    return
  }
  if (req.method === 'GET' && url === '/api/event') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'connection': 'keep-alive',
    })
    res.write('data: ' + JSON.stringify({ type: 'server.connected', data: {} }) + '\n\n')
    streams.add(res)
    req.on('close', function () { streams.delete(res) })
    return
  }
  if (req.method === 'GET' && url === '/api/command') {
    json(res, 200, {
      location: { directory: process.cwd() },
      data: [
        { name: 'init', description: '初始化项目' },
        { name: 'review', description: '审阅改动' },
      ],
    })
    return
  }
  if (req.method === 'GET' && url === '/api/agent') {
    json(res, 200, {
      location: { directory: process.cwd() },
      data: [
        { id: 'build', name: 'Build', mode: 'primary', hidden: false, description: '默认代理' },
        { id: 'plan', name: 'Plan', mode: 'primary', hidden: false, description: '计划代理' },
        { id: 'custom', name: '自定义代理', hidden: false, description: '自定义 primary' },
        { id: 'general', name: 'General', mode: 'subagent', hidden: false },
        { id: 'secret', name: 'Secret', mode: 'primary', hidden: true },
      ],
    })
    return
  }
  if (req.method === 'GET' && url === '/api/skill') {
    json(res, 200, {
      location: { directory: process.cwd() },
      data: [{ id: 'skill-1', name: 'Skill One', description: '一个技能' }],
    })
    return
  }
  if (req.method === 'GET' && url === '/api/mcp') {
    json(res, 200, {
      location: { directory: process.cwd() },
      data: [
        { name: 'connected-one', status: 'connected' },
        { name: 'auth-one', status: 'needs_auth', error: 'oauth required' },
        { name: 'failed-one', status: 'failed', error: 'spawn failed' },
        { name: 'off-one', status: 'disabled' },
      ],
    })
    return
  }
  if (req.method === 'GET' && url === '/api/model') {
    json(res, 200, {
      location: { directory: process.cwd() },
      data: [
        { id: 'group/main', providerID: 'magpie', type: 'chat', limit: { context: 1000 } },
        { id: 'no-limit', providerID: 'magpie', type: 'chat', limit: {} },
      ],
    })
    return
  }
  const shellOutputMatch = url.match(/^\/api\/shell\/([^/]+)\/output$/)
  if (req.method === 'GET' && shellOutputMatch) {
    const query = new URLSearchParams((req.url || '').split('?')[1] || '')
    const cursor = Number(query.get('cursor') || '0')
    json(res, 200, {
      data: shellChunk(decodeURIComponent(shellOutputMatch[1]), cursor),
    })
    return
  }
  const match = url.match(/^\/api\/session\/([^/]+)(?:\/(.*))?$/)
  if (match) {
    const sid = decodeURIComponent(match[1])
    if (!sessionId) sessionId = sid
    const rest = match[2] || ''
    if (req.method === 'GET' && rest === '') {
      if (sid.indexOf('gone-') === 0) { json(res, 404, { error: 'not found' }); return }
      if (sid.indexOf('auth-') === 0) { json(res, 401, { error: 'unauthorized' }); return }
      if (sid.indexOf('boom-') === 0) { json(res, 500, { error: 'boom' }); return }
      json(res, 200, {
        data: {
          id: sid,
          agent: currentAgent,
          model: { id: 'group/main', providerID: 'magpie', variant: 'default' },
        },
      }); return
    }
    if (req.method === 'POST' && rest === 'agent') {
      const body = await readBody(req)
      currentAgent = body.agent || currentAgent
      log({ kind: 'agent', agent: currentAgent })
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'POST' && rest === 'interrupt') {
      log({ kind: 'interrupt' })
      res.writeHead(204)
      res.end()
      if (interruptHandler) {
        const handler = interruptHandler
        interruptHandler = null
        handler()
      }
      return
    }
    if (req.method === 'POST' && rest === 'prompt') {
      const body = await readBody(req)
      log({ kind: 'prompt', text: body.text, currentAgent })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { id: 'msg_' + Date.now() } }))
      setTimeout(function () { runScenario(body.text || '') }, 10)
      return
    }
    const replyMatch = rest.match(/^permission\/([^/]+)\/reply$/)
    if (req.method === 'POST' && replyMatch) {
      const body = await readBody(req)
      const rid = decodeURIComponent(replyMatch[1])
      log({ kind: 'reply', requestID: rid, decision: body.decision })
      res.writeHead(204)
      res.end()
      if (replyHandler) {
        const handler = replyHandler
        replyHandler = null
        setTimeout(function () { handler(body.decision) }, 10)
      }
      return
    }
    json(res, 404, { error: 'not found' })
    return
  }
  json(res, 404, { error: 'not found' })
})

server.listen(port, '127.0.0.1')
process.on('SIGTERM', function () { process.exit(0) })
`

interface LogEntry {
  kind: string
  [key: string]: unknown
}

interface Harness {
  adapter: ReturnType<typeof createOpenCodeAdapter>
  items: AdapterEvent[]
  runtime: EngineRuntime
  cwd: string
  controller: AbortController
  readLog: () => Promise<LogEntry[]>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    if (cleanup !== undefined) await cleanup().catch(() => undefined)
  }
})

async function waitFor<T extends AdapterEvent['type']>(
  items: AdapterEvent[],
  type: T,
  predicate: (event: Extract<AdapterEvent, { type: T }>) => boolean = () => true,
  timeoutMs = 8_000,
  start = 0,
): Promise<Extract<AdapterEvent, { type: T }>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (let index = start; index < items.length; index += 1) {
      const event = items[index]
      if (event !== undefined && event.type === type) {
        const typed = event as Extract<AdapterEvent, { type: T }>
        if (predicate(typed)) return typed
      }
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(
    `timed out waiting for ${type}; recent events: ${JSON.stringify(items.slice(-12))}`,
  )
}

async function prepare(): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), 'opencode-adapter-test-'))
  const configDir = join(base, 'managed')
  const cwd = join(base, 'work')
  await mkdir(configDir, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await writeFile(join(configDir, 'opencode.json'), '{}\n', 'utf8')

  const binPath = join(base, 'fake-opencode')
  const logPath = join(base, 'fake.log')
  await writeFile(binPath, FAKE_SOURCE, 'utf8')
  await chmod(binPath, 0o755)

  const runtime: EngineRuntime = {
    engine: 'opencode',
    version: '2.2.1-test',
    binPath,
    configDir,
    configRev: 1,
    env: { MAGPIE_KEY: RUNTIME_SECRET, FAKE_OPENCODE_LOG: logPath },
    model: 'group/main',
  }

  const adapter = createOpenCodeAdapter()
  const items: AdapterEvent[] = []
  const iterator = (async () => {
    for await (const event of adapter.events()) items.push(event)
  })()
  const controller = new AbortController()

  cleanups.push(async () => {
    await adapter.close()
    controller.abort()
    await iterator.catch(() => undefined)
    await rm(base, { recursive: true, force: true })
  })

  return {
    adapter,
    items,
    runtime,
    cwd,
    controller,
    readLog: async () => {
      try {
        const raw = await readFile(logPath, 'utf8')
        return raw
          .split('\n')
          .filter(line => line.length > 0)
          .map(line => JSON.parse(line) as LogEntry)
      } catch {
        return []
      }
    },
  }
}

async function startHarness(
  harness: Harness,
  options: { resumeId?: string; mode?: 'build' | 'plan' } = {},
): Promise<void> {
  await harness.adapter.start({
    chatId: CHAT_ID,
    cwd: harness.cwd,
    mode: options.mode ?? 'build',
    runtime: harness.runtime,
    ...(options.resumeId !== undefined ? { resumeId: options.resumeId } : {}),
    signal: harness.controller.signal,
  })
}

async function setup(options: { resumeId?: string; mode?: 'build' | 'plan' } = {}): Promise<Harness> {
  const harness = await prepare()
  await startHarness(harness, options)
  return harness
}

describe('createOpenCodeAdapter', () => {
  it('启动 serve、Basic Auth、隔离目录并创建会话', async () => {
    const harness = await setup()
    const event = await waitFor(harness.items, 'engine_session')
    expect(event.resumeId).toMatch(/^ses_test_/)

    const log = await harness.readLog()
    const argv = log.find(entry => entry.kind === 'argv')
    expect(argv).toBeDefined()
    expect(argv?.argv).toEqual(['serve', '--hostname', '127.0.0.1', '--port', expect.any(String)])
    expect(Number((argv?.argv as string[])[4])).toBeGreaterThan(0)
    expect(argv?.leaksPassword).toBe(false)
    expect(argv?.leaksRuntimeSecret).toBe(false)

    const env = log.find(entry => entry.kind === 'env')
    expect(env?.passwordLength).toBe(48)
    expect(env?.hasRuntimeSecret).toBe(true)
    expect(env?.configDir).toBe(harness.runtime.configDir)
    expect(env?.configFile).toBe(join(harness.runtime.configDir, 'opencode.json'))
    expect(String(env?.home)).toContain('starhive-opencode-')
    expect(String(env?.data)).toContain('starhive-opencode-')
    expect(env?.home).not.toBe(process.env.HOME)

    const create = log.find(entry => entry.kind === 'session.create')
    const body = create?.body as Record<string, unknown>
    expect((body.location as Record<string, unknown>).directory).toBe(harness.cwd)
    expect(body.agent).toBe('build')
    expect(body.model).toEqual({ id: 'group/main', providerID: 'magpie' })

    const httpEntries = log.filter(entry => entry.kind === 'http')
    expect(httpEntries.length).toBeGreaterThan(0)
    expect(httpEntries.every(entry => entry.auth === 'ok')).toBe(true)
  })

  it('resumeId 有效时沿用会话而不新建', async () => {
    const harness = await setup({ resumeId: 'ses_resume1' })
    const event = await waitFor(harness.items, 'engine_session')
    expect(event.resumeId).toBe('ses_resume1')

    const log = await harness.readLog()
    const gets = log.filter(entry => entry.kind === 'http' && entry.path === '/api/session/ses_resume1')
    expect(gets.length).toBeGreaterThan(0)
    expect(log.some(entry => entry.kind === 'session.create')).toBe(false)
  })

  it('resumeId 在引擎侧不存在（404）时新建会话并发可见 error', async () => {
    const harness = await setup({ resumeId: 'gone-1' })
    const error = await waitFor(harness.items, 'error', event => event.kind === 'engine')
    expect(error.message).toContain('上下文')
    expect(error.message).toContain('新的上下文')

    const session = await waitFor(harness.items, 'engine_session')
    expect(session.resumeId).toMatch(/^ses_test_/)

    const log = await harness.readLog()
    expect(log.some(entry => entry.kind === 'session.create')).toBe(true)
  })

  it('resumeId 鉴权失败（401）时抛出 auth 错误且不新建会话', async () => {
    const harness = await prepare()
    const error = await startHarness(harness, { resumeId: 'auth-1' }).then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(OpencodeStartError)
    expect((error as OpencodeStartError).kind).toBe('auth')
    const log = await harness.readLog()
    expect(log.some(entry => entry.kind === 'session.create')).toBe(false)
  })

  it('resumeId 查询 5xx 时抛出 engine 错误且不新建会话', async () => {
    const harness = await prepare()
    const error = await startHarness(harness, { resumeId: 'boom-1' }).then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(OpencodeStartError)
    expect((error as OpencodeStartError).kind).toBe('engine')
    const log = await harness.readLog()
    expect(log.some(entry => entry.kind === 'session.create')).toBe(false)
  })

  it('映射文本增量、推理、工具调用、文件 diff 与结束事件', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'hello', attachments: [] })

    const started = await waitFor(harness.items, 'turn_started', () => true, 8_000, start)
    expect(started.turnId).toMatch(/^turn-/)

    const finished = await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    expect(finished.state).toBe('completed')

    const deltas = harness.items
      .slice(start)
      .filter((event): event is Extract<AdapterEvent, { type: 'text_delta' }> => event.type === 'text_delta')
    expect(deltas.map(event => event.text).join('')).toBe('Hello world')

    const reasoning = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'reasoning_delta' }> =>
          event.type === 'reasoning_delta',
      )
    expect(reasoning.map(event => event.text).join('')).toBe('Let me think')

    const tools = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
          event.type === 'tool_call' && event.id === 'tool-1',
      )
    expect(tools.map(event => event.status)).toEqual(['started', 'running', 'succeeded'])
    expect(tools[1]?.input).toContain('README.md')
    expect(tools[2]?.output).toBe('Edited README.md')

    const diff = await waitFor(
      harness.items,
      'file_diff',
      event => event.path === 'README.md',
      8_000,
      start,
    )
    expect(diff.added).toBe(1)
    expect(diff.removed).toBe(1)
    expect(diff.patch).toContain('-a')

    const message = await waitFor(harness.items, 'assistant_message', () => true, 8_000, start)
    expect(message.text).toBe('Hello world')
  })

  it('多步文本按 part 对账，不丢失前一步文本', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'parts', attachments: [] })
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    const deltas = harness.items
      .slice(start)
      .filter((event): event is Extract<AdapterEvent, { type: 'text_delta' }> => event.type === 'text_delta')
    expect(deltas.map(event => event.text).join('')).toBe('AlphaBeta')
    const message = await waitFor(harness.items, 'assistant_message', () => true, 8_000, start)
    expect(message.text).toBe('AlphaBeta')
  })

  it('审批请求映射 once/session/reject 并回传原生决定', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')

    // once
    let start = harness.items.length
    await harness.adapter.send({ text: 'approve-once', attachments: [] })
    const once = await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-once',
      8_000,
      start,
    )
    expect(once.kind).toBe('command')
    expect(once.tool).toBe('shell')
    expect(once.command).toBe('ls')
    expect(once.choices).toEqual(['once', 'session', 'reject'])
    await harness.adapter.answer(once.nativeRef, 'once')
    const onceFinished = await waitFor(
      harness.items,
      'turn_finished',
      event => event.state === 'completed',
      8_000,
      start,
    )
    expect(onceFinished.state).toBe('completed')

    // session -> 原生只回 once（绝不回 always）
    start = harness.items.length
    await harness.adapter.send({ text: 'approve-session', attachments: [] })
    const session = await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-session',
      8_000,
      start,
    )
    await harness.adapter.answer(session.nativeRef, 'session')
    await waitFor(
      harness.items,
      'turn_finished',
      event => event.state === 'completed',
      8_000,
      start,
    )

    // reject
    start = harness.items.length
    await harness.adapter.send({ text: 'approve-reject', attachments: [] })
    const reject = await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-reject',
      8_000,
      start,
    )
    await harness.adapter.answer(reject.nativeRef, 'reject')
    const rejected = await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    expect(rejected.state).toBe('failed')
    expect(rejected.reason).toBe('rejected')

    const log = await harness.readLog()
    const replies = log.filter(entry => entry.kind === 'reply')
    expect(replies.map(entry => entry.decision)).toEqual(['once', 'once', 'reject'])
    expect(replies.some(entry => entry.decision === 'always')).toBe(false)
    expect(harness.items.some(event => event.type === 'approval_cancelled')).toBe(false)
  })

  it('session 只记本对话规则：同规则自动 once，不同规则仍询问，从不发送 always', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')

    const start = harness.items.length
    await harness.adapter.send({ text: 'approve-rules', attachments: [] })
    const first = await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-auto-1',
      8_000,
      start,
    )
    expect(first.choices).toEqual(['once', 'session', 'reject'])
    await harness.adapter.answer('per-auto-1', 'session')

    // per-auto-2 与 per-auto-1 规则相同：适配器自动回 once，不产生审批事件。
    // per-auto-3 规则不同（ls -> pwd）：仍要询问用户。
    const third = await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-auto-3',
      8_000,
      start,
    )
    expect(third.command).toBe('pwd')
    const sliced = harness.items.slice(start)
    expect(
      sliced.some(event => event.type === 'approval' && event.nativeRef === 'per-auto-2'),
    ).toBe(false)

    await harness.adapter.answer('per-auto-3', 'once')
    const finished = await waitFor(
      harness.items,
      'turn_finished',
      event => event.state === 'completed',
      8_000,
      start,
    )
    expect(finished.state).toBe('completed')

    const log = await harness.readLog()
    const replies = log.filter(entry => entry.kind === 'reply')
    expect(replies.map(entry => entry.decision)).toEqual(['once', 'once', 'once'])
    expect(replies.some(entry => entry.decision === 'always')).toBe(false)
  })

  it('interrupt 调用原生端点，setMode 切换 primary agent', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')

    let start = harness.items.length
    await harness.adapter.send({ text: 'slow', attachments: [] })
    const partial = await waitFor(
      harness.items,
      'text_delta',
      event => event.text === 'partial',
      8_000,
      start,
    )
    expect(partial.text).toBe('partial')
    await harness.adapter.interrupt()
    const interrupted = await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    expect(interrupted.state).toBe('interrupted')
    expect(interrupted.reason).toBe('user_interrupt')

    await harness.adapter.setMode('plan')
    start = harness.items.length
    await harness.adapter.send({ text: 'hello', attachments: [] })
    const finished = await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    expect(finished.state).toBe('completed')

    const log = await harness.readLog()
    expect(log.some(entry => entry.kind === 'interrupt')).toBe(true)
    expect(log.some(entry => entry.kind === 'agent' && entry.agent === 'plan')).toBe(true)
    const prompts = log.filter(entry => entry.kind === 'prompt')
    expect(prompts[prompts.length - 1]?.currentAgent).toBe('plan')
  })

  it('错误脱敏且进程退出上报 exited', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')

    let start = harness.items.length
    await harness.adapter.send({ text: 'fail', attachments: [] })
    const error = await waitFor(harness.items, 'error', () => true, 8_000, start)
    expect(error.kind).toBe('engine')
    expect(error.message).toContain('boom')
    expect(error.message).toContain('[REDACTED]')
    expect(error.message).not.toContain(RUNTIME_SECRET)
    const failed = await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    expect(failed.state).toBe('failed')

    expect(JSON.stringify(harness.items)).not.toContain(RUNTIME_SECRET)

    start = harness.items.length
    await harness.adapter.send({ text: 'exit', attachments: [] })
    const exited = await waitFor(harness.items, 'exited', () => true, 8_000, start)
    expect(exited.code).toBe(7)
  })

  it('catalog：commands/agents/skills/mcp/current，needs-auth 映射为 failed', async () => {
    const harness = await setup()
    const event = await waitFor(
      harness.items,
      'catalog',
      catalogEvent => catalogEvent.catalog.features?.includes('usage') === true,
    )
    expect(event.catalog.features).toEqual([
      'usage',
      'todo',
      'compaction',
      'toolOutput',
      'reasoningEnd',
      'subagents',
      'mcpStatus',
      'skills',
    ])

    const catalogFn = harness.adapter.catalog
    if (catalogFn === undefined) throw new Error('opencode adapter must expose catalog()')
    const catalog = await catalogFn.call(harness.adapter)
    expect(catalog.commands?.map(command => command.name)).toEqual(['init', 'review'])
    expect(catalog.agents?.map(agent => agent.name)).toEqual(['Build', 'Plan', '自定义代理'])
    expect(catalog.agents?.find(agent => agent.name === 'Build')?.mode).toBe('build')
    expect(catalog.agents?.find(agent => agent.name === 'Plan')?.mode).toBe('plan')
    // 自定义 primary agent 不带 mode。
    expect(catalog.agents?.find(agent => agent.name === '自定义代理')?.mode).toBeUndefined()
    expect(catalog.skills).toEqual([{ name: 'Skill One', description: '一个技能' }])

    const mcp = new Map(catalog.mcp?.map(item => [item.name, item]))
    expect(mcp.get('connected-one')?.state).toBe('connected')
    expect(mcp.get('off-one')?.state).toBe('disabled')
    expect(mcp.get('failed-one')?.state).toBe('failed')
    expect(mcp.get('failed-one')?.error).toContain('spawn failed')
    expect(mcp.get('auth-one')?.state).toBe('failed')
    expect(mcp.get('auth-one')?.error).toContain('不支持')

    expect(catalog.current?.model).toBe('group/main')
    expect(catalog.current?.variant).toBe('default')
    expect(catalog.current?.agent).toBe('build')
    expect(catalog.current?.mode).toBe('build')
  })

  it('tool_call v3：kind/detail/durationMs、待办与子代理父子关联', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-tools', attachments: [] })
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    const events = harness.items.slice(start)

    const reasoning = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'reasoning_delta' }> =>
        event.type === 'reasoning_delta',
    )
    expect(reasoning.map(event => event.text).join('')).toBe('思考中')
    expect(reasoning.every(event => event.blockId !== undefined)).toBe(true)
    const reasoningEnd = await waitFor(harness.items, 'reasoning_end', () => true, 8_000, start)
    expect(reasoningEnd.blockId).toBe(reasoning[0]?.blockId)
    expect(reasoningEnd.durationMs).toBeGreaterThanOrEqual(0)

    const shell = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
        event.type === 'tool_call' && event.id === 'tool-shell',
    )
    const shellDone = shell[shell.length - 1]
    expect(shellDone?.kind).toBe('shell')
    expect(shellDone?.detail).toEqual({ command: 'echo hi', cwd: '/tmp/work', exitCode: 0 })
    expect(shellDone?.durationMs).toBeGreaterThanOrEqual(0)
    expect(shellDone?.output).toBe('hi\n')

    const edit = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
        event.type === 'tool_call' && event.id === 'tool-edit',
    )
    const editDone = edit[edit.length - 1]
    expect(editDone?.kind).toBe('edit')
    expect(editDone?.detail).toEqual({ path: 'README.md', added: 2, removed: 1 })

    const read = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
        event.type === 'tool_call' && event.id === 'tool-read',
    )
    expect(read[read.length - 1]?.kind).toBe('read')
    expect(read[read.length - 1]?.detail).toEqual({ path: 'src/a.ts' })

    const todos = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'todo' }> => event.type === 'todo',
    )
    expect(todos[todos.length - 1]?.items).toEqual([
      { text: '写测试', status: 'completed' },
      { text: '跑测试', status: 'in_progress' },
    ])

    const subagent = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
        event.type === 'tool_call' && event.id === 'tool-sub',
    )
    const subagentDone = subagent[subagent.length - 1]
    expect(subagentDone?.status).toBe('succeeded')
    expect(subagentDone?.kind).toBe('task')
    expect(subagentDone?.childRef).toBe('ses_child_1')
    expect(subagentDone?.detail).toEqual({ description: '查代码', subagentType: 'explore' })
    expect(subagent.some(event => event.childRef === 'ses_child_1')).toBe(true)

    const child = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
        event.type === 'tool_call' && event.id === 'tool-child',
    )
    expect(child.length).toBeGreaterThan(0)
    expect(child.every(event => event.parentId === 'tool-sub')).toBe(true)
    expect(child[child.length - 1]?.kind).toBe('search')
    expect(child[child.length - 1]?.detail).toEqual({ pattern: 'foo' })
  })

  it('shell tool_output：按字节 cursor 增量拉取且不重复', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-shell', attachments: [] })
    await waitFor(
      harness.items,
      'tool_output',
      event => event.cursor === 12,
      8_000,
      start,
    )
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    const outputs = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'tool_output' }> =>
          event.type === 'tool_output',
      )
    expect(outputs.map(event => event.text).join('')).toBe('hello\nworld\n')
    expect(outputs.map(event => event.cursor)).toEqual([6, 12])
  })

  it('usage 取最新 assistant 步骤；模型上限未知时不填 limitTokens', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-usage', attachments: [] })
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    const usage = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'usage' }> => event.type === 'usage',
      )
    expect(usage).toHaveLength(2)
    expect(usage[0]).toMatchObject({
      turn: {
        inputTokens: 10,
        outputTokens: 5,
        thinkingTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
        totalTokens: 21,
      },
      context: { usedTokens: 21, limitTokens: 1000 },
      model: 'group/main',
    })
    expect(usage[1]).toMatchObject({
      turn: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
      context: { usedTokens: 10 },
      model: 'no-limit',
    })
    expect(usage[1]?.context?.limitTokens).toBeUndefined()

    const models = harness.items
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'model_changed' }> =>
          event.type === 'model_changed',
      )
      .map(event => event.model)
    expect(models).toContain('group/main')
    expect(models).toContain('no-limit')
  })

  it('compaction：started/completed/failed 与 trigger、preTokens', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-compaction', attachments: [] })
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    const compactions = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'compaction' }> =>
          event.type === 'compaction',
      )
    expect(compactions.map(event => [event.phase, event.trigger])).toEqual([
      ['started', 'auto'],
      ['completed', 'auto'],
      ['started', 'manual'],
      ['failed', 'manual'],
    ])
    expect(compactions[0]?.preTokens).toBe(110)
  })

  it('模型切换发 model_changed 并刷新 catalog', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-model', attachments: [] })
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    const models = harness.items
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'model_changed' }> =>
          event.type === 'model_changed',
      )
      .map(event => event.model)
    expect(models).toContain('group/main')
    expect(models).toContain('other-model')
  })

  it('catalog/MCP 信号变化时重新推 catalog 事件', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'catalog-change', attachments: [] })
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    await waitFor(harness.items, 'catalog', () => true, 8_000, start)
    const catalogs = harness.items
      .slice(start)
      .filter((event): event is Extract<AdapterEvent, { type: 'catalog' }> => event.type === 'catalog')
    expect(catalogs.length).toBeGreaterThan(0)
    expect(catalogs[0]?.catalog.features).toContain('mcpStatus')
  })
})
