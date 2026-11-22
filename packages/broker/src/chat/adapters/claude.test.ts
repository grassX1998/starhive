import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import type { ChatMode } from '@starhive/protocol'

import type { AdapterEvent, EngineRuntime } from '../contracts.js'
import { waitFor } from '../../test-helpers.js'
import { createClaudeAdapter } from './claude.js'

const AUTH_SECRET = 'fake-auth-secret-9f3c1a2b'
const PROBE_SECRET = 'fake-probe-secret-74d0'

/**
 * 假 Claude Code：实现适配器依赖的双向 stream-json 协议子集。
 * 场景由 user 文本里的关键字选择：APPROVALS / INTERRUPT / EXIT，其余走 BASIC。
 */
const FAKE_SCRIPT = String.raw`#!/usr/bin/env node
import fs from 'node:fs'

const logPath = process.env.FAKE_CLAUDE_LOG
const record = value => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(value) + '\n')
}
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const session = 'sess-fake-1'

record({
  kind: 'start',
  argv: process.argv.slice(1),
  configDir: process.env.CLAUDE_CONFIG_DIR || null,
  hasToken: typeof process.env.ANTHROPIC_AUTH_TOKEN === 'string',
  nestedClaude: process.env.CLAUDECODE || null,
  nestedEntrypoint: process.env.CLAUDE_CODE_ENTRYPOINT || null,
  modelEnv: process.env.ANTHROPIC_MODEL || null,
})

function result(text, isError) {
  send({
    type: 'result',
    subtype: isError ? 'error_during_execution' : 'success',
    is_error: Boolean(isError),
    result: text,
    session_id: session,
  })
}

const approvalSteps = [
  () =>
    requestApproval('req-1', 'Bash', { command: 'echo one' }, [
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'session',
        rules: [{ toolName: 'Bash', ruleContent: 'echo one' }],
      },
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'localSettings',
        rules: [{ toolName: 'Bash', ruleContent: 'echo one' }],
      },
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'userSettings',
        rules: [{ toolName: 'Bash', ruleContent: 'echo one' }],
      },
    ]),
  () => requestApproval('req-2', 'Bash', { command: 'echo two' }, []),
  () => requestApproval('req-3', 'Bash', { command: 'echo two' }, []),
  () => requestApproval('req-4', 'Write', { file_path: '/tmp/fake/b.ts', content: 'x' }, []),
]
let approvalStep = 0

const scopeSteps = [
  () =>
    requestApproval('req-scope-1', 'Bash', { command: 'echo scope' }, [
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'localSettings',
        rules: [{ toolName: 'Bash', ruleContent: 'echo scope' }],
      },
    ]),
  () => requestApproval('req-scope-2', 'Bash', { command: 'echo scope' }, []),
]
let scopeStep = 0

function requestApproval(id, tool, input, suggestions, extra) {
  send({
    type: 'control_request',
    request_id: id,
    request: {
      subtype: 'can_use_tool',
      tool_name: tool,
      input,
      tool_use_id: 'toolu_' + id,
      permission_suggestions: suggestions,
      ...(extra || {}),
    },
  })
}

function nextApproval() {
  const step = approvalSteps[approvalStep]
  approvalStep += 1
  if (step) step()
  else result('审批完成', false)
}

function nextScope() {
  const step = scopeSteps[scopeStep]
  scopeStep += 1
  if (step) step()
  else result('范围审批完成', false)
}

function suppressFlow() {
  requestApproval(
    'req-suppress',
    'Bash',
    { command: 'echo suppress' },
    [
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'session',
        rules: [{ toolName: 'Bash', ruleContent: 'echo suppress' }],
      },
    ],
    { suppress_always_allow_rule: true },
  )
}

function basicFlow() {
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } },
  })
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想' } },
  })
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_delta', index: 1, delta: { type: 'signature_delta', signature: 'sig-1' } },
  })
  send({
    type: 'assistant',
    session_id: session,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'echo hi' } }],
    },
  })
  send({
    type: 'user',
    session_id: session,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'hi\n', is_error: false }],
    },
  })
  send({
    type: 'assistant',
    session_id: session,
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_edit',
          name: 'Edit',
          input: { file_path: '/tmp/fake/a.ts', old_string: 'old', new_string: 'new\nline2' },
        },
      ],
    },
  })
  send({
    type: 'user',
    session_id: session,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_edit', content: 'ok', is_error: false }],
    },
  })
  result('完成', false)
}

function interruptFlow() {
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '一' } },
  })
}

function exitFlow() {
  process.stderr.write('boom token=' + (process.env.ANTHROPIC_AUTH_TOKEN || '') + '\n')
  setTimeout(() => process.exit(3), 20)
}

function handle(frame) {
  record({ kind: 'frame', frame })

  if (frame.type === 'control_request') {
    const subtype = frame.request && frame.request.subtype
    if (subtype === 'initialize') {
      send({ type: 'system', subtype: 'init', session_id: session, tools: [] })
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: {} },
      })
    } else if (subtype === 'interrupt') {
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: {} },
      })
      result('已中断', false)
    } else if (subtype === 'set_permission_mode') {
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: {} },
      })
    }
    return
  }

  if (frame.type === 'control_response') {
    const id = frame.response && frame.response.request_id
    record({ kind: 'control_response', requestId: id, response: frame.response && frame.response.response })
    if (typeof id === 'string' && id === 'req-suppress') result('抑制审批完成', false)
    else if (typeof id === 'string' && id.startsWith('req-scope-')) nextScope()
    else if (typeof id === 'string' && id.startsWith('req-')) nextApproval()
    return
  }

  if (frame.type === 'user') {
    const content = (frame.message && frame.message.content) || []
    const text = content
      .filter(block => block && block.type === 'text')
      .map(block => block.text)
      .join('\n')
    if (text.includes('APPROVALS')) nextApproval()
    else if (text.includes('SCOPES')) nextScope()
    else if (text.includes('SUPPRESS')) suppressFlow()
    else if (text.includes('INTERRUPT')) interruptFlow()
    else if (text.includes('EXIT')) exitFlow()
    else basicFlow()
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line.length > 0) handle(JSON.parse(line))
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => setTimeout(() => process.exit(0), 0))
`

interface LogEntry {
  kind: string
  argv?: string[]
  configDir?: string | null
  hasToken?: boolean
  nestedClaude?: string | null
  nestedEntrypoint?: string | null
  modelEnv?: string | null
  frame?: Record<string, unknown>
  requestId?: string
  response?: Record<string, unknown>
}

interface Harness {
  dir: string
  configDir: string
  logPath: string
  runtime: EngineRuntime
  adapter: ReturnType<typeof createClaudeAdapter>
  controller: AbortController
}

const harnesses: Harness[] = []

async function createHarness(input: {
  mcp?: boolean
  model?: string
  env?: Record<string, string>
} = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-adapter-'))
  const configDir = join(dir, 'config')
  await mkdir(configDir, { recursive: true })
  const scriptPath = join(dir, 'fake-claude.mjs')
  await writeFile(scriptPath, FAKE_SCRIPT)
  await chmod(scriptPath, 0o755)
  const logPath = join(dir, 'fake.log')
  if (input.mcp === true) {
    await writeFile(
      join(configDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          probe: {
            type: 'stdio',
            command: '/usr/bin/node',
            args: ['server.mjs'],
            env: { PROBE_TOKEN: '${PROBE_TOKEN}' },
          },
        },
      }),
    )
  }
  const runtime: EngineRuntime = {
    engine: 'claude',
    version: '2.1.330',
    binPath: scriptPath,
    configDir,
    configRev: 1,
    env: {
      ANTHROPIC_AUTH_TOKEN: AUTH_SECRET,
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      ...(input.model !== undefined ? { ANTHROPIC_MODEL: input.model } : {}),
      ...(input.env ?? {}),
    },
    ...(input.model !== undefined ? { model: input.model } : {}),
  }
  const adapter = createClaudeAdapter({
    env: {
      ...process.env,
      CLAUDECODE: 'nested',
      CLAUDE_CODE_ENTRYPOINT: 'nested-entry',
      FAKE_CLAUDE_LOG: logPath,
    },
  })
  const harness: Harness = { dir, configDir, logPath, runtime, adapter, controller: new AbortController() }
  harnesses.push(harness)
  return harness
}

async function startAdapter(harness: Harness, mode: ChatMode = 'default', resumeId?: string): Promise<void> {
  await harness.adapter.start({
    chatId: 'abcdefghijkl',
    cwd: harness.dir,
    mode,
    runtime: harness.runtime,
    signal: harness.controller.signal,
    ...(resumeId !== undefined ? { resumeId } : {}),
  })
}

async function readLog(harness: Harness): Promise<LogEntry[]> {
  const text = await readFile(harness.logPath, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as LogEntry)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function collectUntil(
  iterator: AsyncIterator<AdapterEvent>,
  predicate: (event: AdapterEvent) => boolean,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = []
  for (;;) {
    const result = await withTimeout(iterator.next(), 4_000)
    if (result.done === true) {
      throw new Error(`adapter events ended before expected event; got ${JSON.stringify(events)}`)
    }
    events.push(result.value)
    if (predicate(result.value)) return events
  }
}

function byType<T extends AdapterEvent['type']>(
  events: AdapterEvent[],
  type: T,
): Array<Extract<AdapterEvent, { type: T }>> {
  return events.filter((event): event is Extract<AdapterEvent, { type: T }> => event.type === type)
}

afterEach(async () => {
  for (const harness of harnesses) {
    await harness.adapter.close().catch(() => undefined)
    await rm(harness.dir, { recursive: true, force: true })
  }
  harnesses.length = 0
})

/**
 * 假子进程：只实现适配器用到的 stdin/stdout/stderr，可让下一次 control_response
 * 的 write 回调报错，用来验证「写入成功后才消费原生 pending」。
 */
interface FakeChild {
  child: ChildProcessWithoutNullStreams
  /** 真正被 stdin 接受（未模拟失败）的帧。 */
  frames: Record<string, unknown>[]
  failure: { failNextControlResponse: boolean }
  emitFrame: (frame: unknown) => void
}

function createFakeChild(): FakeChild {
  const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const frames: Record<string, unknown>[] = []
  const failure = { failNextControlResponse: false }
  const writable = stdin as unknown as { write: (...args: any[]) => boolean }
  const originalWrite = writable.write.bind(stdin) as (...args: any[]) => boolean
  writable.write = (chunk: unknown, encodingOrCallback?: unknown, callback?: unknown): boolean => {
    const text =
      typeof chunk === 'string'
        ? chunk
        : Buffer.isBuffer(chunk)
          ? chunk.toString('utf8')
          : String(chunk)
    const cb = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
    let frame: Record<string, unknown> | undefined
    try {
      const parsed: unknown = JSON.parse(text.trim())
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        frame = parsed as Record<string, unknown>
      }
    } catch {
      frame = undefined
    }
    if (frame !== undefined) {
      if (failure.failNextControlResponse && frame['type'] === 'control_response') {
        failure.failNextControlResponse = false
        process.nextTick(() => {
          if (typeof cb === 'function') cb(new Error('simulated stdin write failure'))
        })
        return false
      }
      frames.push(frame)
    }
    return originalWrite(chunk, encodingOrCallback, callback)
  }
  Object.assign(child, {
    stdin,
    stdout,
    stderr,
    exitCode: 0,
    signalCode: null,
    kill: () => true,
  })
  return {
    child,
    frames,
    failure,
    emitFrame: frame => {
      stdout.write(`${JSON.stringify(frame)}\n`)
    },
  }
}

function fakeRuntime(configDir: string): EngineRuntime {
  return {
    engine: 'claude',
    version: '2.1.330',
    binPath: '/nonexistent/fake-claude',
    configDir,
    configRev: 1,
    env: {},
  }
}

function emitApproval(fake: FakeChild, requestId: string): void {
  fake.emitFrame({
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      input: { file_path: '/tmp/fake/write.txt', content: 'x' },
      tool_use_id: 'toolu_write',
      permission_suggestions: [],
    },
  })
}

describe('claude adapter', () => {
  it('启动经 initialize 传 MCP，argv 不含密钥，并映射流式/工具/文件变更', async () => {
    const harness = await createHarness({ mcp: true, model: 'group/main', env: { PROBE_TOKEN: PROBE_SECRET } })
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()

    const sessionEvents = await collectUntil(iterator, event => event.type === 'engine_session')
    expect(byType(sessionEvents, 'engine_session')[0]?.resumeId).toBe('sess-fake-1')

    await harness.adapter.send('请处理', [
      { kind: 'selection', path: 'src/app.ts', startLine: 3, endLine: 5, text: 'const value = 1' },
    ])
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    const started = byType(events, 'turn_started')
    expect(started).toHaveLength(1)
    expect(byType(events, 'text_delta').map(event => event.text)).toEqual(['你'])
    expect(byType(events, 'reasoning_delta').map(event => event.text)).toEqual(['想'])

    const toolCalls = byType(events, 'tool_call')
    expect(toolCalls).toHaveLength(4)
    expect(toolCalls[0]).toMatchObject({ id: 'toolu_bash', name: 'Bash', status: 'started' })
    expect(toolCalls[0]?.summary).toContain('echo hi')
    expect(toolCalls[1]).toMatchObject({ id: 'toolu_bash', name: 'Bash', status: 'succeeded', output: 'hi\n' })
    expect(toolCalls[2]).toMatchObject({ id: 'toolu_edit', name: 'Edit', status: 'started' })
    expect(toolCalls[3]).toMatchObject({ id: 'toolu_edit', name: 'Edit', status: 'succeeded' })

    const diffs = byType(events, 'file_diff')
    expect(diffs).toHaveLength(1)
    expect(diffs[0]).toMatchObject({ path: '/tmp/fake/a.ts', added: 2, removed: 1 })
    expect(diffs[0]?.patch).toContain('-old')
    expect(diffs[0]?.patch).toContain('+new')

    expect(byType(events, 'assistant_message').map(event => event.text)).toEqual(['完成'])
    expect(byType(events, 'turn_finished')[0]).toMatchObject({
      turnId: started[0]?.turnId,
      state: 'completed',
    })

    const entries = await readLog(harness)
    const start = entries.find(entry => entry.kind === 'start')
    expect(start).toBeDefined()
    expect(start?.nestedClaude).toBeNull()
    expect(start?.nestedEntrypoint).toBeNull()
    expect(start?.hasToken).toBe(true)
    expect(start?.modelEnv).toBe('group/main')
    expect(start?.argv).toContain('--print')
    expect(start?.argv).toEqual(expect.arrayContaining(['--input-format', 'stream-json']))
    expect(start?.argv).toEqual(expect.arrayContaining(['--output-format', 'stream-json']))
    expect(start?.argv).toContain('--verbose')
    expect(start?.argv).toContain('--include-partial-messages')
    expect(start?.argv).toEqual(expect.arrayContaining(['--permission-prompt-tool', 'stdio']))
    expect(start?.argv).toEqual(expect.arrayContaining(['--permission-mode', 'default']))
    expect(start?.argv).toEqual(expect.arrayContaining(['--model', 'group/main']))
    const argvText = JSON.stringify(start?.argv ?? [])
    expect(argvText).not.toContain(AUTH_SECRET)
    expect(argvText).not.toContain(PROBE_SECRET)
    expect(argvText).not.toContain('--mcp-config')

    const initialize = entries.find(
      entry =>
        entry.kind === 'frame' &&
        entry.frame?.['type'] === 'control_request' &&
        (entry.frame?.['request'] as Record<string, unknown> | undefined)?.['subtype'] === 'initialize',
    )
    expect(initialize).toBeDefined()
    const request = initialize?.frame?.['request'] as Record<string, unknown>
    const mcpServers = request['mcpServers'] as Record<string, Record<string, unknown>>
    const probeEnv = mcpServers['probe']?.['env'] as Record<string, unknown>
    expect(probeEnv['PROBE_TOKEN']).toBe(PROBE_SECRET)
    expect(JSON.stringify(request).match(/\$\{PROBE_TOKEN\}/)).toBeNull()

    const userFrame = entries.find(
      entry => entry.kind === 'frame' && entry.frame?.['type'] === 'user',
    )
    const userText = JSON.stringify(userFrame?.frame)
    expect(userText).toContain('附加选区：src/app.ts（第 3-5 行）')
    expect(userText).toContain('const value = 1')
    expect(userText).toContain('请处理')
  })

  it('审批 once/session/reject 映射正确，session 无建议时自动放行同一操作', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send('APPROVALS', [])

    const first = await collectUntil(iterator, event => event.type === 'approval')
    const approval1 = byType(first, 'approval')[0]
    expect(approval1).toMatchObject({
      nativeRef: 'req-1',
      kind: 'command',
      tool: 'Bash',
      command: 'echo one',
      choices: ['once', 'session', 'reject'],
    })
    expect(approval1?.summary).toContain('echo one')
    await harness.adapter.answer('req-1', 'session')

    const second = await collectUntil(iterator, event => event.type === 'approval')
    const approval2 = byType(second, 'approval')[0]
    expect(approval2).toMatchObject({ nativeRef: 'req-2', tool: 'Bash', command: 'echo two' })
    await harness.adapter.answer('req-2', 'session')

    // req-3 与 req-2 是同一操作，adapter 应自动放行，不发审批事件；下一个事件是 req-4。
    const third = await collectUntil(iterator, event => event.type === 'approval')
    const approval4 = byType(third, 'approval')[0]
    expect(approval4).toMatchObject({ nativeRef: 'req-4', kind: 'file', tool: 'Write', target: '/tmp/fake/b.ts' })
    await harness.adapter.answer('req-4', 'reject')

    const finished = await collectUntil(iterator, event => event.type === 'turn_finished')
    expect(byType(finished, 'turn_finished')[0]?.state).toBe('completed')

    const entries = await readLog(harness)
    const responses = entries.filter(entry => entry.kind === 'control_response')
    const response1 = responses.find(entry => entry.requestId === 'req-1')?.response
    expect(response1).toMatchObject({ behavior: 'allow' })
    expect(response1?.['updatedPermissions']).toEqual([
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'session',
        rules: [{ toolName: 'Bash', ruleContent: 'echo one' }],
      },
    ])
    const response2 = responses.find(entry => entry.requestId === 'req-2')?.response
    expect(response2).toMatchObject({ behavior: 'allow' })
    expect(response2?.['updatedPermissions']).toBeUndefined()
    const response3 = responses.find(entry => entry.requestId === 'req-3')?.response
    expect(response3).toMatchObject({ behavior: 'allow' })
    const response4 = responses.find(entry => entry.requestId === 'req-4')?.response
    expect(response4).toMatchObject({ behavior: 'deny' })
  })

  it('无 session 级建议时只记内存规则，后续同一操作自动放行', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send('SCOPES', [])

    const first = await collectUntil(iterator, event => event.type === 'approval')
    const approval = byType(first, 'approval')[0]
    expect(approval).toMatchObject({ nativeRef: 'req-scope-1', tool: 'Bash', command: 'echo scope' })
    await harness.adapter.answer('req-scope-1', 'session')

    // req-scope-2 与 req-scope-1 是同一操作，应在内存里放行，不再发审批事件。
    const rest = await collectUntil(iterator, event => event.type === 'turn_finished')
    expect(byType(rest, 'approval')).toHaveLength(0)
    expect(byType(rest, 'turn_finished')[0]?.state).toBe('completed')

    const entries = await readLog(harness)
    const responses = entries.filter(entry => entry.kind === 'control_response')
    const response1 = responses.find(entry => entry.requestId === 'req-scope-1')?.response
    expect(response1).toMatchObject({ behavior: 'allow' })
    expect(response1?.['updatedPermissions']).toBeUndefined()
    expect(responses.some(entry => entry.requestId === 'req-scope-2')).toBe(true)
  })

  it('suppress_always_allow_rule=true 的请求不提供 session 选项', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send('SUPPRESS', [])

    const events = await collectUntil(iterator, event => event.type === 'approval')
    const approval = byType(events, 'approval')[0]
    expect(approval).toMatchObject({
      nativeRef: 'req-suppress',
      tool: 'Bash',
      command: 'echo suppress',
      choices: ['once', 'reject'],
    })
    await harness.adapter.answer('req-suppress', 'once')
    const finished = await collectUntil(iterator, event => event.type === 'turn_finished')
    expect(byType(finished, 'turn_finished')[0]?.state).toBe('completed')

    const entries = await readLog(harness)
    const response = entries
      .filter(entry => entry.kind === 'control_response')
      .find(entry => entry.requestId === 'req-suppress')?.response
    expect(response).toMatchObject({ behavior: 'allow' })
    expect(response?.['updatedPermissions']).toBeUndefined()
  })

  it('control_response 写入失败时恢复原生 pending，重试成功后才消费', async () => {
    const fake = createFakeChild()
    const adapter = createClaudeAdapter({ env: process.env, spawn: () => fake.child })
    const controller = new AbortController()
    try {
      await adapter.start({
        chatId: 'abcdefghijkl',
        cwd: process.cwd(),
        mode: 'default',
        runtime: fakeRuntime(join(tmpdir(), 'claude-adapter-missing-config')),
        signal: controller.signal,
      })
      const iterator = adapter.events()[Symbol.asyncIterator]()
      emitApproval(fake, 'req-write')

      const events = await collectUntil(iterator, event => event.type === 'approval')
      expect(byType(events, 'approval')[0]?.nativeRef).toBe('req-write')

      fake.failure.failNextControlResponse = true
      await expect(adapter.answer('req-write', 'once')).rejects.toThrow(
        'simulated stdin write failure',
      )
      // 写入失败 = 确定未发出：不应留下任何已送达的 control_response。
      expect(fake.frames.filter(frame => frame['type'] === 'control_response')).toHaveLength(0)

      // 原生 pending 已恢复：重试成功并真正写出响应。
      await adapter.answer('req-write', 'once')
      const responses = fake.frames.filter(frame => frame['type'] === 'control_response')
      expect(responses).toHaveLength(1)
      expect(responses[0]?.['response']).toMatchObject({
        subtype: 'success',
        request_id: 'req-write',
        response: { behavior: 'allow' },
      })

      // 送达后 pending 才被消费。
      await expect(adapter.answer('req-write', 'once')).rejects.toThrow(/no pending approval/)
    } finally {
      controller.abort()
      await adapter.close().catch(() => undefined)
    }
  })

  it('stdin 已关闭时 answer 按未发出抛错', async () => {
    const fake = createFakeChild()
    const adapter = createClaudeAdapter({ env: process.env, spawn: () => fake.child })
    const controller = new AbortController()
    try {
      await adapter.start({
        chatId: 'abcdefghijkl',
        cwd: process.cwd(),
        mode: 'default',
        runtime: fakeRuntime(join(tmpdir(), 'claude-adapter-missing-config')),
        signal: controller.signal,
      })
      const iterator = adapter.events()[Symbol.asyncIterator]()
      emitApproval(fake, 'req-closed')
      await collectUntil(iterator, event => event.type === 'approval')

      fake.child.stdin.destroy()
      await expect(adapter.answer('req-closed', 'once')).rejects.toThrow(/stdin is not writable/)
    } finally {
      controller.abort()
      await adapter.close().catch(() => undefined)
    }
  })

  it('interrupt 与 setMode 走控制请求，interrupt 结束本轮为 interrupted', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()

    await harness.adapter.setMode('plan')
    await waitFor(
      async () => {
        const entries = await readLog(harness)
        return entries.find(
          entry =>
            entry.kind === 'frame' &&
            entry.frame?.['type'] === 'control_request' &&
            (entry.frame?.['request'] as Record<string, unknown> | undefined)?.['subtype'] ===
              'set_permission_mode',
        )
      },
      3_000,
      'set_permission_mode frame',
    )

    await harness.adapter.send('INTERRUPT', [])
    await collectUntil(iterator, event => event.type === 'text_delta')
    await harness.adapter.interrupt()
    const finished = await collectUntil(iterator, event => event.type === 'turn_finished')
    expect(byType(finished, 'turn_finished')[0]).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })

    const entries = await readLog(harness)
    const setModeFrame = entries
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'control_request')
      .map(entry => entry.frame?.['request'] as Record<string, unknown>)
      .find(request => request['subtype'] === 'set_permission_mode')
    expect(setModeFrame?.['mode']).toBe('plan')
    const interruptFrame = entries
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'control_request')
      .map(entry => entry.frame?.['request'] as Record<string, unknown>)
      .find(request => request['subtype'] === 'interrupt')
    expect(interruptFrame).toBeDefined()
  })

  it('resumeId 传给 --resume 并经任意帧上报 engine_session', async () => {
    const harness = await createHarness()
    await startAdapter(harness, 'default', 'sess-old')
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    const events = await collectUntil(iterator, event => event.type === 'engine_session')
    expect(byType(events, 'engine_session')[0]?.resumeId).toBe('sess-fake-1')

    const entries = await readLog(harness)
    const start = entries.find(entry => entry.kind === 'start')
    expect(start?.argv).toEqual(expect.arrayContaining(['--resume', 'sess-old']))
  })

  it('异常退出发 exited，stderr 中的密钥被脱敏', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send('EXIT', [])
    const events = await collectUntil(iterator, event => event.type === 'exited')

    const errors = byType(events, 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.kind).toBe('engine')
    expect(errors[0]?.message).toContain('[REDACTED]')
    expect(errors[0]?.message).not.toContain(AUTH_SECRET)
    expect(byType(events, 'exited')[0]?.code).toBe(3)
  })
})
