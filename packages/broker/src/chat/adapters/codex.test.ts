import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ChatApprovalDecision, ChatAttachment, ChatMode } from '@starhive/protocol'

import type { AdapterEvent, EngineAdapter, EngineRuntime } from '../contracts.js'
import { createCodexAdapter } from './codex.js'

/**
 * 用 fake node 脚本模拟 Codex 0.162.1 `app-server` 的行分隔 JSON-RPC：
 * 记录客户端消息到 FAKE_CODEX_LOG，并按用户输入里的关键字回放场景。
 */
const FAKE_CODEX_SERVER = String.raw`#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
const readline = require('node:readline')

const logPath = process.env.FAKE_CODEX_LOG
const secret = process.env.MAGPIE_API_KEY || 'missing-secret'
let threadId = 'thr-1'
let turnCounter = 0
let waitingTurn = null

function append(value) {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(value) + '\n')
}
function send(value) {
  process.stdout.write(JSON.stringify(value) + '\n')
}
function complete(turnId) {
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } })
}
function streamTurn(turnId) {
  send({ method: 'item/started', params: { threadId, turnId, startedAtMs: Date.now(), item: { type: 'reasoning', id: 'rs-1', summary: [], content: [] } } })
  send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'rs-1', summaryIndex: 0, delta: '先看看仓库' } })
  send({ method: 'item/reasoning/textDelta', params: { threadId, turnId, itemId: 'rs-1', contentIndex: 0, delta: '内部推理' } })
  send({ method: 'item/started', params: { threadId, turnId, startedAtMs: Date.now(), item: { type: 'agentMessage', id: 'msg-1', text: '' } } })
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: '你好' } })
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: '，世界' } })
  send({ method: 'item/started', params: { threadId, turnId, startedAtMs: Date.now(), item: { type: 'commandExecution', id: 'cmd-1', command: 'echo hi', commandActions: [], cwd: '/tmp/work', status: 'inProgress', aggregatedOutput: null, exitCode: null } } })
  send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: Date.now(), item: { type: 'commandExecution', id: 'cmd-1', command: 'echo hi', commandActions: [], cwd: '/tmp/work', status: 'completed', aggregatedOutput: 'hi\n', exitCode: 0 } } })
  send({ method: 'item/started', params: { threadId, turnId, startedAtMs: Date.now(), item: { type: 'fileChange', id: 'file-1', status: 'inProgress', changes: [] } } })
  send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: Date.now(), item: { type: 'fileChange', id: 'file-1', status: 'completed', changes: [{ path: 'README.md', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-before\n+after' }] } } })
  send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: Date.now(), item: { type: 'agentMessage', id: 'msg-1', text: '你好，世界' } } })
  complete(turnId)
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', function (line) {
  if (!line.trim()) return
  const message = JSON.parse(line)
  append(message)
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake-codex', codexHome: process.env.CODEX_HOME, platformFamily: 'unix', platformOs: 'linux' } })
    return
  }
  if (message.method === 'initialized') return
  if (message.method === 'skills/list') {
    send({
      id: message.id,
      result: {
        data: [
          {
            cwd: (message.params && message.params.cwds && message.params.cwds[0]) || '/tmp/work',
            errors: [],
            skills: [
              {
                name: 'refactor',
                path: '/home/user/.codex/skills/refactor/SKILL.md',
                description: '结构化重构代码',
                enabled: true,
                scope: 'user',
              },
              {
                name: 'disabled-skill',
                path: '/home/user/.codex/skills/disabled/SKILL.md',
                description: '已禁用技能',
                enabled: false,
                scope: 'user',
              },
            ],
          },
        ],
      },
    })
    return
  }
  if (message.method === 'thread/compact/start') {
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'thread/settings/update') {
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'mcpServerStatus/list') {
    send({ id: message.id, result: { data: [] } })
    return
  }
  if (message.method === 'config/mcpServer/reload') {
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'turn/steer') {
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'thread/shellCommand') {
    const turnId = 'turn-shell-' + (++turnCounter)
    send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } })
    return
  }
  if (message.method === 'review/start') {
    const turnId = 'turn-' + (++turnCounter)
    send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
    complete(turnId)
    return
  }
  if (message.method === 'thread/start' || message.method === 'thread/resume') {
    const id = message.method === 'thread/resume' ? message.params.threadId : threadId
    threadId = id
    send({ id: message.id, result: { thread: { id }, approvalPolicy: message.params.approvalPolicy, approvalsReviewer: 'user', cwd: message.params.cwd, model: message.params.model || 'group/main', modelProvider: 'magpie', sandbox: message.params.sandbox } })
    return
  }
  if (message.method === 'thread/read') {
    const reqThreadId = message.params && message.params.threadId
    if (reqThreadId === 'thr-child-rollout') {
      const path = require('node:path')
      const rolloutPath = path.join(process.cwd(), 'child-rollout.jsonl')
      fs.writeFileSync(
        rolloutPath,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: reqThreadId } }),
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: {
                  input_tokens: 600,
                  cached_input_tokens: 200,
                  cache_write_input_tokens: 25,
                  output_tokens: 80,
                  reasoning_output_tokens: 15,
                  total_tokens: 680,
                },
              },
            },
          }),
        ].join('\n') + '\n',
      )
      send({ id: message.id, result: { thread: { id: reqThreadId, model: 'gpt-5-mini', path: rolloutPath } } })
      return
    }
    send({ id: message.id, result: { thread: { id: reqThreadId || threadId } } })
    return
  }
  if (message.method === 'turn/start') {
    const turnId = 'turn-' + (++turnCounter)
    const earlyText = (message.params.input || []).map(function (item) { return item.text || '' }).join('\n')
    if (earlyText.indexOf('early-complete') >= 0) {
      // 模拟本轮通知（含 turn/completed）早于 turn/start 响应到达。
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-e', delta: '早到' } })
      complete(turnId)
      send({ id: message.id, result: { turn: { id: turnId, status: 'completed', items: [] } } })
      return
    }
    send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
    const text = (message.params.input || []).map(function (item) { return item.text || '' }).join('\n')
    if (text.indexOf('crash') >= 0) {
      process.stderr.write('crash ' + secret + '\n')
      process.exit(3)
    }
    if (text.indexOf('fail') >= 0) {
      send({ method: 'error', params: { error: { message: 'unauthorized: ' + secret }, willRetry: false } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', items: [], error: { message: 'unauthorized: ' + secret } } } })
      return
    }
    if (text.indexOf('file-approval') >= 0) {
      waitingTurn = turnId
      send({ id: 7, method: 'item/fileChange/requestApproval', params: { itemId: 'file-1', startedAtMs: Date.now(), threadId, turnId, reason: '需要写入 README.md', grantRoot: null } })
      return
    }
    if (text.indexOf('ask-user') >= 0) {
      waitingTurn = turnId
      send({
        id: 11,
        method: 'item/tool/requestUserInput',
        params: {
          threadId,
          turnId,
          itemId: 'ask-1',
          isBlocking: true,
          questions: [
            {
              id: 'axis_mode',
              header: '纵轴模式',
              question: '希望哪种纵轴方案？',
              isOther: true,
              options: [
                { label: '聚焦阈值', description: '默认聚焦主区间' },
                { label: '分段压缩', description: '保留极值不截断' },
              ],
            },
          ],
        },
      })
      return
    }
    if (text.indexOf('approval') >= 0) {
      waitingTurn = turnId
      send({ id: 0, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId, turnId, itemId: 'cmd-approval', startedAtMs: Date.now(), environmentId: null, command: 'rm -rf build', cwd: '/tmp/work', commandActions: [], proposedExecpolicyAmendment: null, availableDecisions: ['accept', 'acceptForSession', 'decline'] } })
      return
    }
    if (text.indexOf('resolved') >= 0) {
      send({ id: 9, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId, turnId, itemId: 'cmd-approval', startedAtMs: Date.now(), command: 'pnpm test', cwd: '/tmp/work', commandActions: [], availableDecisions: ['accept', 'decline'] } })
      send({ method: 'serverRequest/resolved', params: { requestId: 9, threadId } })
      complete(turnId)
      return
    }
    if (text.indexOf('plan-update') >= 0) {
      send({
        method: 'turn/plan/updated',
        params: {
          threadId,
          turnId,
          plan: [
            { step: '检查协议', status: 'completed' },
            { step: '更新适配器', status: 'inProgress' },
            { step: '跑全量测试', status: 'pending' },
          ],
        },
      })
      complete(turnId)
      return
    }
    if (text.indexOf('usage-turn1') >= 0) {
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, reasoningOutputTokens: 5, totalTokens: 155 },
            total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, reasoningOutputTokens: 5, totalTokens: 155 },
            modelContextWindow: 200000,
          },
        },
      })
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            last: { inputTokens: 200, outputTokens: 40, cachedInputTokens: 50, reasoningOutputTokens: 10, totalTokens: 300 },
            total: { inputTokens: 300, outputTokens: 60, cachedInputTokens: 80, reasoningOutputTokens: 15, totalTokens: 455 },
            modelContextWindow: 200000,
          },
        },
      })
      complete(turnId)
      return
    }
    if (text.indexOf('usage-turn2') >= 0) {
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            last: { inputTokens: 400, outputTokens: 50, cachedInputTokens: 20, reasoningOutputTokens: 5, totalTokens: 475 },
            total: { inputTokens: 700, outputTokens: 110, cachedInputTokens: 100, reasoningOutputTokens: 20, totalTokens: 930 },
            modelContextWindow: 200000,
          },
        },
      })
      complete(turnId)
      return
    }
    if (text.indexOf('usage-subagent-live') >= 0) {
      // 主线程上下文更新
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, reasoningOutputTokens: 0, totalTokens: 120 },
            total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, reasoningOutputTokens: 0, totalTokens: 120 },
            modelContextWindow: 200000,
          },
        },
      })
      // 子线程通知：独立模型 + 两次累计 tokenUsage + 子线程 turn/completed（不得提前结束主轮或覆盖主上下文）
      send({
        method: 'thread/started',
        params: { thread: { id: 'thr-child-live', model: 'gpt-5-mini' } },
      })
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr-child-live',
          turnId: 'child-turn-1',
          tokenUsage: {
            last: { inputTokens: 500, outputTokens: 40, cachedInputTokens: 100, reasoningOutputTokens: 10, totalTokens: 540 },
            total: { inputTokens: 500, outputTokens: 40, cachedInputTokens: 100, reasoningOutputTokens: 10, totalTokens: 540 },
            modelContextWindow: 128000,
          },
        },
      })
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr-child-live',
          turnId: 'child-turn-1',
          tokenUsage: {
            last: { inputTokens: 200, outputTokens: 30, cachedInputTokens: 50, reasoningOutputTokens: 5, totalTokens: 230 },
            total: { inputTokens: 700, outputTokens: 70, cachedInputTokens: 150, reasoningOutputTokens: 15, totalTokens: 770 },
            modelContextWindow: 128000,
          },
        },
      })
      send({
        method: 'turn/completed',
        params: { threadId: 'thr-child-live', turn: { id: 'child-turn-1', status: 'completed', items: [] } },
      })
      // 主线程随后继续完成
      send({
        method: 'item/completed',
        params: { threadId, turnId, item: { id: 'msg-main', type: 'agentMessage', text: '主轮完成' } },
      })
      complete(turnId)
      return
    }
    if (text.indexOf('usage-subagent-rollout') >= 0) {
      send({
        method: 'item/completed',
        params: {
          threadId,
          turnId,
          item: {
            id: 'collab-1',
            type: 'collabAgentToolCall',
            tool: 'wait',
            status: 'completed',
            senderThreadId: threadId,
            receiverThreadIds: ['thr-child-rollout'],
            model: 'gpt-5-mini',
            agentsStates: { 'thr-child-rollout': { status: 'completed', message: 'ok' } },
          },
        },
      })
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            last: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 20, reasoningOutputTokens: 0, totalTokens: 150 },
            total: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 20, reasoningOutputTokens: 0, totalTokens: 150 },
            modelContextWindow: 200000,
          },
        },
      })
      setTimeout(function () {
        complete(turnId)
      }, 60)
      return
    }
    if (text.indexOf('hold') >= 0) {
      waitingTurn = turnId
      return
    }
    if (text.indexOf('stream') >= 0) {
      streamTurn(turnId)
      return
    }
    complete(turnId)
    return
  }
  if (message.method === 'turn/interrupt') {
    send({ id: message.id, result: {} })
    send({ method: 'turn/completed', params: { threadId, turn: { id: message.params.turnId, status: 'interrupted', items: [] } } })
    return
  }
  if (message.id !== undefined && message.method === undefined) {
    if (waitingTurn !== null) {
      const turnId = waitingTurn
      waitingTurn = null
      complete(turnId)
    }
    return
  }
})
`

// 运行时拼出假密钥，避免看起来像真实凭据被扫描器误报。
const SECRET = ['fake', 'codex', 'secret', 'value', '0123456789'].join('-')
const CHAT_ID = 'chat00000001'

interface FakeContext {
  dir: string
  cwd: string
  configDir: string
  binPath: string
  logPath: string
}

interface EventCursor {
  next(): Promise<AdapterEvent>
  until(type: AdapterEvent['type']): Promise<AdapterEvent[]>
}

const dirs: string[] = []
const adapters: EngineAdapter[] = []

async function newFakeContext(): Promise<FakeContext> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-adapter-'))
  dirs.push(dir)
  const cwd = join(dir, 'work')
  const configDir = join(dir, 'config')
  await mkdir(cwd, { recursive: true })
  await mkdir(configDir, { recursive: true })
  const binPath = join(dir, 'fake-codex')
  await writeFile(binPath, FAKE_CODEX_SERVER, { mode: 0o755 })
  await chmod(binPath, 0o755)
  return { dir, cwd, configDir, binPath, logPath: join(dir, 'messages.jsonl') }
}

function runtimeFor(context: FakeContext): EngineRuntime {
  return {
    engine: 'codex',
    version: '0.162.1',
    binPath: context.binPath,
    configDir: context.configDir,
    configRev: 1,
    env: { MAGPIE_API_KEY: SECRET, FAKE_CODEX_LOG: context.logPath },
    model: 'group/main',
  }
}

async function startAdapter(
  context: FakeContext,
  mode: ChatMode,
  resumeId?: string,
): Promise<EngineAdapter> {
  const adapter = createCodexAdapter()
  adapters.push(adapter)
  await adapter.start({
    chatId: CHAT_ID,
    cwd: context.cwd,
    mode,
    runtime: runtimeFor(context),
    ...(resumeId !== undefined ? { resumeId } : {}),
    signal: new AbortController().signal,
  })
  return adapter
}

function eventCursor(adapter: EngineAdapter): EventCursor {
  const iterator = adapter.events()[Symbol.asyncIterator]()
  const next = async (): Promise<AdapterEvent> => {
    const result = await iterator.next()
    if (result.done === true) throw new Error('adapter event stream ended')
    return result.value
  }
  const until = async (type: AdapterEvent['type']): Promise<AdapterEvent[]> => {
    const seen: AdapterEvent[] = []
    for (;;) {
      const event = await next()
      seen.push(event)
      if (event.type === type) return seen
    }
  }
  return { next, until }
}

function findEvent<T extends AdapterEvent['type']>(
  events: readonly AdapterEvent[],
  type: T,
): Extract<AdapterEvent, { type: T }> | undefined {
  return events.find((event): event is Extract<AdapterEvent, { type: T }> => event.type === type)
}

async function readMessages(context: FakeContext): Promise<Record<string, unknown>[]> {
  const text = await readFile(context.logPath, 'utf8')
  return text
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    await adapter.close().catch(() => undefined)
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('codex 引擎适配器', () => {
  it('initialize → thread/start → engine_session，并把配置交给 CODEX_HOME', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const events = await eventCursor(adapter).until('engine_session')
    expect(events).toEqual([{ type: 'engine_session', resumeId: 'thr-1' }])

    const messages = await readMessages(context)
    const initializeIndex = messages.findIndex(message => message.method === 'initialize')
    expect(initializeIndex).toBeGreaterThanOrEqual(0)
    expect(messages[initializeIndex]?.params).toMatchObject({
      clientInfo: { name: 'starhive', version: '0.1.0' },
    })
    expect(messages.findIndex(message => message.method === 'initialized')).toBe(
      initializeIndex + 1,
    )

    const threadStart = messages.find(message => message.method === 'thread/start')
    expect(threadStart?.params).toMatchObject({
      cwd: context.cwd,
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
      model: 'group/main',
    })
  })

  it('resumeId 走 thread/resume，engine_session 回同一 threadId', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'read-only', 'thr-existing')
    const events = await eventCursor(adapter).until('engine_session')
    expect(events).toEqual([{ type: 'engine_session', resumeId: 'thr-existing' }])

    const resume = await readMessages(context)
    const request = resume.find(message => message.method === 'thread/resume')
    expect(request?.params).toMatchObject({
      threadId: 'thr-existing',
      cwd: context.cwd,
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      model: 'group/main',
    })
    expect(resume.some(message => message.method === 'thread/start')).toBe(false)
  })

  it('send：流式文本/推理、工具调用、文件 diff、最终消息与 turn_finished', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const attachments: ChatAttachment[] = [
      { kind: 'file', path: 'src/app.ts' },
      { kind: 'selection', path: 'src/app.ts', startLine: 2, endLine: 4, text: 'const x = 1' },
    ]
    await adapter.send({ text: 'stream', attachments: attachments })
    const events = await eventCursor(adapter).until('turn_finished')

    expect(findEvent(events, 'turn_started')).toEqual({ type: 'turn_started', turnId: 'turn-1' })
    expect(
      events
        .filter((event): event is Extract<AdapterEvent, { type: 'text_delta' }> => event.type === 'text_delta')
        .map(event => event.text)
        .join(''),
    ).toBe('你好，世界')
    expect(
      events
        .filter(
          (event): event is Extract<AdapterEvent, { type: 'reasoning_delta' }> =>
            event.type === 'reasoning_delta',
        )
        .map(event => event.text)
        .join(''),
    ).toBe('先看看仓库内部推理')

    const toolCalls = events.filter(
      (event): event is Extract<AdapterEvent, { type: 'tool_call' }> => event.type === 'tool_call',
    )
    expect(toolCalls.map(event => [event.name, event.status])).toEqual([
      ['exec_command', 'running'],
      ['exec_command', 'succeeded'],
      ['apply_patch', 'running'],
      ['apply_patch', 'succeeded'],
    ])
    expect(toolCalls[1]?.output).toBe('hi\n')
    expect(toolCalls[1]?.summary).toBe('运行命令 echo hi')

    expect(findEvent(events, 'file_diff')).toMatchObject({
      type: 'file_diff',
      path: 'README.md',
      added: 1,
      removed: 1,
    })
    expect(findEvent(events, 'assistant_message')).toEqual({
      type: 'assistant_message',
      text: '你好，世界',
    })
    expect(findEvent(events, 'turn_finished')).toEqual({
      type: 'turn_finished',
      turnId: 'turn-1',
      state: 'completed',
    })

    const messages = await readMessages(context)
    const turnStart = messages.find(message => message.method === 'turn/start')
    const params = turnStart?.params as
      | { input?: Array<{ text?: string }>; approvalPolicy?: string; sandboxPolicy?: unknown }
      | undefined
    expect(params?.approvalPolicy).toBe('never')
    expect(params?.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
    const input = params?.input?.[0]?.text ?? ''
    expect(input).toContain('src/app.ts')
    expect(input).toContain('src/app.ts:2-4')
    expect(input).toContain('const x = 1')
  })

  it('审批：once/session/reject 映射为 accept/acceptForSession/decline', async () => {
    const cases: Array<[ChatApprovalDecision, string]> = [
      ['once', 'accept'],
      ['session', 'acceptForSession'],
      ['reject', 'decline'],
    ]
    for (const [decision, expected] of cases) {
      const context = await newFakeContext()
      const adapter = await startAdapter(context, 'auto')
      await adapter.send({ text: 'approval', attachments: [] })
      const cursor = eventCursor(adapter)
      const events = await cursor.until('approval')
      const approval = findEvent(events, 'approval')
      if (approval === undefined) throw new Error('missing approval event')
      expect(approval).toMatchObject({
        nativeRef: '0',
        kind: 'command',
        tool: 'exec_command',
        command: 'rm -rf build',
        target: '/tmp/work',
      })
      expect(approval.choices).toEqual(['once', 'session', 'reject'])

      await adapter.answer(approval.nativeRef, decision)
      const finished = await cursor.until('turn_finished')
      expect(findEvent(finished, 'turn_finished')?.state).toBe('completed')

      const messages = await readMessages(context)
      const response = messages.find(message => message.id === 0 && message.result !== undefined)
      expect(response?.result).toEqual({ decision: expected })
    }
  })

  it('文件审批：kind=file，session 应答 acceptForSession', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'auto')
    await adapter.send({ text: 'file-approval', attachments: [] })
    const cursor = eventCursor(adapter)
    const events = await cursor.until('approval')
    const approval = findEvent(events, 'approval')
    if (approval === undefined) throw new Error('missing approval event')
    expect(approval).toMatchObject({
      nativeRef: '7',
      kind: 'file',
      tool: 'apply_patch',
      summary: '需要写入 README.md',
    })
    expect(approval.target).toBeUndefined()
    expect(approval.command).toBeUndefined()

    await adapter.answer(approval.nativeRef, 'session')
    await cursor.until('turn_finished')
    const messages = await readMessages(context)
    const response = messages.find(message => message.id === 7 && message.result !== undefined)
    expect(response?.result).toEqual({ decision: 'acceptForSession' })
  })

  it('serverRequest/resolved → approval_cancelled，之后 answer 报错', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'auto')
    await adapter.send({ text: 'resolved', attachments: [] })
    const cursor = eventCursor(adapter)
    const events = await cursor.until('approval_cancelled')
    const approval = findEvent(events, 'approval')
    expect(approval?.nativeRef).toBe('9')
    expect(events).toContainEqual({ type: 'approval_cancelled', nativeRef: '9' })

    await expect(adapter.answer('9', 'once')).rejects.toThrow('no pending approval')
    const finished = await cursor.until('turn_finished')
    expect(findEvent(finished, 'turn_finished')?.state).toBe('completed')
  })

  it('turn/completed 早于 turn/start 响应到达时，本轮不会被误判为仍在进行（回归）', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'early-complete', attachments: [] })
    const first = await cursor.until('turn_finished')
    // turn_started 必须先于本轮其他事件发出（即使通知早于 turn/start 响应）。
    const turnEvents = first.filter(
      event => event.type !== 'engine_session' && event.type !== 'catalog',
    )
    expect(turnEvents[0]).toEqual({ type: 'turn_started', turnId: 'turn-1' })
    expect(first.filter(event => event.type === 'turn_started')).toHaveLength(1)
    expect(findEvent(first, 'turn_finished')).toMatchObject({ state: 'completed', turnId: 'turn-1' })

    // 若残留 activeTurnId，这里会抛出「already has an active turn」。
    await adapter.send({ text: 'stream', attachments: [] })
    const second = await cursor.until('turn_finished')
    expect(findEvent(second, 'turn_finished')).toMatchObject({ state: 'completed', turnId: 'turn-2' })
  })

  it('setMode 在下一轮生效；interrupt 发送 turn/interrupt 并以 interrupted 收尾', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.setMode('read-only')
    await adapter.send({ text: 'stream', attachments: [] })
    await cursor.until('turn_finished')

    await adapter.setMode('auto')
    await adapter.send({ text: 'hold', attachments: [] })
    await cursor.until('turn_started')
    await adapter.interrupt()
    const interrupted = await cursor.until('turn_finished')
    expect(findEvent(interrupted, 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
      turnId: 'turn-2',
    })

    const messages = await readMessages(context)
    const turnStarts = messages.filter(message => message.method === 'turn/start')
    expect(turnStarts).toHaveLength(2)
    const firstParams = turnStarts[0]?.params as { approvalPolicy?: string; sandboxPolicy?: unknown }
    expect(firstParams.approvalPolicy).toBe('on-request')
    expect(firstParams.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false })
    const secondParams = turnStarts[1]?.params as { approvalPolicy?: string; sandboxPolicy?: unknown }
    expect(secondParams.approvalPolicy).toBe('on-request')
    expect(secondParams.sandboxPolicy).toEqual({
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
    })

    const interrupt = messages.find(message => message.method === 'turn/interrupt')
    expect(interrupt?.params).toEqual({ threadId: 'thr-1', turnId: 'turn-2' })
  })

  it('失败轮次先发脱敏 error；进程异常退出先发脱敏 error 再发 exited', async () => {
    const failed = await newFakeContext()
    const failedAdapter = await startAdapter(failed, 'full-access')
    await failedAdapter.send({ text: 'fail', attachments: [] })
    const failedEvents = await eventCursor(failedAdapter).until('turn_finished')
    const error = findEvent(failedEvents, 'error')
    expect(error).toMatchObject({ kind: 'auth' })
    expect(error?.message).toContain('[REDACTED]')
    expect(JSON.stringify(failedEvents)).not.toContain(SECRET)
    expect(findEvent(failedEvents, 'turn_finished')?.state).toBe('failed')

    const crashed = await newFakeContext()
    const crashedAdapter = await startAdapter(crashed, 'full-access')
    await crashedAdapter.send({ text: 'crash', attachments: [] })
    const crashEvents = await eventCursor(crashedAdapter).until('exited')
    const crashError = findEvent(crashEvents, 'error')
    expect(crashError).toMatchObject({ kind: 'engine' })
    expect(crashError?.message).toContain('[REDACTED]')
    expect(JSON.stringify(crashEvents)).not.toContain(SECRET)
    expect(findEvent(crashEvents, 'exited')).toEqual({ type: 'exited', code: 3 })
  })

  it('close 后事件流结束且幂等', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)
    await cursor.until('engine_session')
    await adapter.close()
    await adapter.close()
    const remaining: AdapterEvent[] = []
    for (;;) {
      const result = await adapter.events()[Symbol.asyncIterator]().next()
      if (result.done === true) break
      remaining.push(result.value)
    }
    expect(remaining.some(event => event.type === 'exited')).toBe(true)
  })

  it('catalog 拉取 skills/list 并统一经 / 命令与 $skill 原生执行，支持 /compact 与 /review', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)
    const catalog = await adapter.catalog!()
    expect(catalog.features).toEqual([
      'commands',
      'skills',
      'compact',
      'question',
      'todo',
      'usage',
      'interrupt',
      'setModel',
      'reasoningEnd',
      'steer',
      'queue',
      'queueCancel',
      'mcpStatus',
      'mcpControl',
      'shell',
      'export',
    ])
    expect(catalog.skills).toEqual([
      { name: 'refactor', description: '结构化重构代码', source: 'device' },
    ])
    expect(catalog.commands).toEqual([
      { name: 'compact', description: '压缩当前对话上下文', source: 'builtin' },
      { name: 'review', description: '审查当前工作区改动或指定目标', source: 'builtin', args: '[说明或目标]' },
      { name: 'refactor', description: '结构化重构代码', source: 'skill' },
    ])

    // 1. 统一 `/` 触发 Codex skill → 转为原生 SkillUserInput + 文本
    await adapter.send({ text: '', command: { name: 'refactor', args: '拆分 client.ts' } })
    await cursor.until('turn_finished')

    // 2. 普通文本手写 `$skill` 也自动附带原生 SkillUserInput
    await adapter.send({ text: '请用 $refactor 检查一下' })
    await cursor.until('turn_finished')

    // 3. `/compact` → thread/compact/start；`/review` → review/start
    await adapter.send({ text: '', command: { name: 'compact' } })
    await adapter.send({ text: '', command: { name: 'review', args: '检查鉴权逻辑' } })
    await cursor.until('turn_finished')

    const messages = await readMessages(context)
    const turnStarts = messages.filter(message => message.method === 'turn/start')
    expect(turnStarts[0]?.params).toMatchObject({
      input: [
        { type: 'skill', name: 'refactor', path: '/home/user/.codex/skills/refactor/SKILL.md' },
        { type: 'text', text: '拆分 client.ts' },
      ],
    })
    expect(turnStarts[1]?.params).toMatchObject({
      input: [
        { type: 'skill', name: 'refactor', path: '/home/user/.codex/skills/refactor/SKILL.md' },
        { type: 'text', text: '请用 $refactor 检查一下' },
      ],
    })
    expect(messages.some(message => message.method === 'thread/compact/start')).toBe(true)
    const reviewReq = messages.find(message => message.method === 'review/start')
    expect(reviewReq?.params).toEqual({
      threadId: 'thr-1',
      target: { type: 'custom', instructions: '检查鉴权逻辑' },
      delivery: 'inline',
    })
  })

  it('item/tool/requestUserInput 转为标准问题卡，answerQuestion 按原生格式回传', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'ask-user', attachments: [] })
    const asked = await cursor.until('question')
    const question = findEvent(asked, 'question')
    expect(question).toEqual({
      type: 'question',
      nativeRef: '11',
      ownerRef: 'thr-1',
      questions: [
        {
          key: 'axis_mode',
          header: '纵轴模式',
          question: '希望哪种纵轴方案？',
          multiSelect: false,
          allowOther: true,
          required: true,
          options: [
            { value: '聚焦阈值', label: '聚焦阈值', description: '默认聚焦主区间' },
            { value: '分段压缩', label: '分段压缩', description: '保留极值不截断' },
          ],
        },
      ],
    })

    await adapter.answerQuestion!('11', {
      status: 'answered',
      answers: { axis_mode: ['分段压缩'] },
    })
    await cursor.until('turn_finished')
    const messages = await readMessages(context)
    const reply = messages.find(message => message.id === 11 && message.method === undefined)
    expect(reply).toEqual({
      id: 11,
      result: { answers: { axis_mode: { answers: ['分段压缩'] } } },
    })
  })

  it('turn/plan/updated 转为 todo 事件并归一化 inProgress 状态', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'plan-update', attachments: [] })
    const events = await cursor.until('turn_finished')
    const todo = findEvent(events, 'todo')
    expect(todo).toEqual({
      type: 'todo',
      items: [
        { text: '检查协议', status: 'completed' },
        { text: '更新适配器', status: 'in_progress' },
        { text: '跑全量测试', status: 'pending' },
      ],
    })
  })

  it('thread/tokenUsage/updated 实时更新上下文并在回合结束按累计增量发一条 turn 用量', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'usage-turn1', attachments: [] })
    const t1 = await cursor.until('turn_finished')
    const t1Usages = t1.filter(
      (ev): ev is Extract<AdapterEvent, { type: 'usage' }> => ev.type === 'usage',
    )
    expect(t1Usages).toHaveLength(3)
    expect(t1Usages[0]?.turn).toBeUndefined()
    expect(t1Usages[1]).toMatchObject({
      context: { usedTokens: 300, limitTokens: 200000 },
    })
    expect(t1Usages[1]?.turn).toBeUndefined()
    expect(t1Usages[2]).toEqual({
      type: 'usage',
      turn: {
        inputTokens: 300,
        outputTokens: 60,
        thinkingTokens: 15,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
        totalTokens: 455,
      },
      context: { usedTokens: 300, limitTokens: 200000 },
      model: 'group/main',
    })

    await adapter.send({ text: 'usage-turn2', attachments: [] })
    const t2 = await cursor.until('turn_finished')
    const t2Final = t2
      .filter((ev): ev is Extract<AdapterEvent, { type: 'usage' }> => ev.type === 'usage' && ev.turn !== undefined)
    expect(t2Final).toHaveLength(1)
    expect(t2Final[0]?.turn).toEqual({
      inputTokens: 400,
      outputTokens: 50,
      thinkingTokens: 5,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      totalTokens: 475,
    })

    // 恢复旧线程首轮改用 last，绝不重复计入恢复前历史 total
    const resumed = await startAdapter(context, 'full-access', 'thr-existing')
    const rCursor = eventCursor(resumed)
    await resumed.send({ text: 'usage-turn2', attachments: [] })
    const rt = await rCursor.until('turn_finished')
    const rtFinal = rt.filter(
      (ev): ev is Extract<AdapterEvent, { type: 'usage' }> => ev.type === 'usage' && ev.turn !== undefined,
    )
    expect(rtFinal).toHaveLength(1)
    expect(rtFinal[0]?.turn).toEqual({
      inputTokens: 400,
      outputTokens: 50,
      thinkingTokens: 5,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      totalTokens: 475,
    })
  })

  it('子代理线程通知按增量独立上报用量且不覆盖主线程上下文或提前结束主轮', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'usage-subagent-live', attachments: [] })
    const events = await cursor.until('turn_finished')

    expect(events.some(ev => ev.type === 'assistant_message' && ev.text === '主轮完成')).toBe(true)
    const turnUsages = events.filter(
      (ev): ev is Extract<AdapterEvent, { type: 'usage' }> => ev.type === 'usage' && ev.turn !== undefined,
    )
    expect(turnUsages).toHaveLength(3)
    expect(turnUsages[0]).toEqual({
      type: 'usage',
      model: 'gpt-5-mini',
      turn: {
        inputTokens: 500,
        outputTokens: 40,
        thinkingTokens: 10,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        totalTokens: 540,
      },
    })
    expect(turnUsages[1]).toEqual({
      type: 'usage',
      model: 'gpt-5-mini',
      turn: {
        inputTokens: 200,
        outputTokens: 30,
        thinkingTokens: 5,
        cacheReadTokens: 50,
        cacheWriteTokens: 0,
        totalTokens: 230,
      },
    })
    expect(turnUsages[2]).toEqual({
      type: 'usage',
      model: 'group/main',
      context: { usedTokens: 120, limitTokens: 200000 },
      turn: {
        inputTokens: 100,
        outputTokens: 20,
        thinkingTokens: 0,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        totalTokens: 120,
      },
    })
  })

  it('collabAgentToolCall 完成后通过 thread/read + rollout 兜底采集子代理用量且不重复统计', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'usage-subagent-rollout', attachments: [] })
    const events = await cursor.until('turn_finished')

    const turnUsages = events.filter(
      (ev): ev is Extract<AdapterEvent, { type: 'usage' }> => ev.type === 'usage' && ev.turn !== undefined,
    )
    const childUsage = turnUsages.find(ev => ev.model === 'gpt-5-mini')
    const mainUsage = turnUsages.find(ev => ev.model === 'group/main')
    expect(childUsage).toEqual({
      type: 'usage',
      model: 'gpt-5-mini',
      turn: {
        inputTokens: 600,
        outputTokens: 80,
        thinkingTokens: 15,
        cacheReadTokens: 200,
        cacheWriteTokens: 25,
        totalTokens: 680,
      },
    })
    expect(mainUsage?.turn).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      thinkingTokens: 0,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      totalTokens: 150,
    })
    // 再次发送不带子代理变化的新轮次，已提交过的子代理 rollout 不得重复上报
    await adapter.send({ text: 'usage-turn2', attachments: [] })
    const t2 = await cursor.until('turn_finished')
    const t2Child = t2.filter(
      (ev): ev is Extract<AdapterEvent, { type: 'usage' }> =>
        ev.type === 'usage' && ev.model === 'gpt-5-mini',
    )
    expect(t2Child).toHaveLength(0)
  })

  it('支持 setModel 动态切模型与 reasoningEnd 思考结束事件', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access')
    const cursor = eventCursor(adapter)

    await adapter.setModel!({ model: 'gpt-5.4', effort: 'high' })
    const catalog = await adapter.catalog!()
    expect(catalog.current?.model).toBe('gpt-5.4')

    await adapter.send({ text: 'stream' })
    const events = await cursor.until('turn_finished')
    const modelChanged = events.find(ev => ev.type === 'model_changed')
    expect(modelChanged).toMatchObject({ type: 'model_changed', model: 'gpt-5.4', effort: 'high' })
    const reasoningEnd = events.find(ev => ev.type === 'reasoning_end')
    expect(reasoningEnd).toBeDefined()

    // 显式 shell 与 MCP 状态
    await adapter.send({ text: '', shell: { command: 'echo ok' } })
    await cursor.until('turn_finished')
    expect(await adapter.mcp!({ op: 'status' })).toEqual([])
    expect(await adapter.mcp!({ op: 'reconnect' })).toEqual([])
  })
})
