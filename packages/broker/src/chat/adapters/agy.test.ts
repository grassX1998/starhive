import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { CHAT_ATTACHMENT_DIR } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { findLingeringPidsUnderDir } from '../../test-helpers.js'
import type { AdapterEvent, EngineAdapter, EngineRuntime } from '../contracts.js'
import { AdapterConfirmError } from '../contracts.js'
import {
  AGY_SLASH_ESCAPE,
  AgyStartError,
  classifyWarning,
  createAgyAdapter,
  escapeLeadingSlash,
} from './agy.js'
import {
  buildAgyLaunchArgs,
  formatAgyAuthRequiredError,
  resolveAgyAdditionalDirs,
} from './agy/helpers.js'
import { clearAcpModelCatalogCache } from './shared/acp/acpCatalog.js'

/**
 * 用 fake node 脚本模拟 agy 1.5.14 `agy acp`（ACP，按行 JSON-RPC 2.0）：
 * 记录客户端消息到 FAKE_AGY_LOG，并按 prompt 关键字回放场景（形状取自 /tmp/agy-probe 实测日志）。
 */
const FAKE_AGY_SERVER = String.raw`#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
const readline = require('node:readline')

const logPath = process.env.FAKE_AGY_LOG
const secret = process.env.STARHIVE_SECRET_TEST || 'missing-secret'
const models = process.env.FAKE_AGY_EMPTY_MODELS
  ? {
      availableModels: process.env.FAKE_AGY_PLACEHOLDER_MODEL ? [{ modelId: 'None', name: 'None' }] : [],
      currentModelId: process.env.FAKE_AGY_PLACEHOLDER_MODEL || '',
    }
  : process.env.FAKE_AGY_NO_CURRENT_CATALOG
  ? {
      availableModels: [
        { modelId: 'm-high', name: 'M (High)' },
        { modelId: 'm-low', name: 'M (Low)' },
      ],
      currentModelId: 'None',
    }
  : process.env.FAKE_AGY_NEON_CATALOG
  ? {
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
        { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      ],
      currentModelId: 'gemini-4-neon-high',
    }
  : {
      availableModels: [
        { modelId: 'm-high', name: 'M (High)' },
        { modelId: 'm-low', name: 'M (Low)' },
        { modelId: 'flash', name: 'Flash' },
      ],
      currentModelId: 'm-high',
    }
const modes = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept edits' },
    { id: 'plan', name: 'Plan' },
  ],
}
let sessionId = null
let held = null
let waitingPermission = null
const setModelFailures = {}
let transientFailuresLeft = Number(process.env.FAKE_AGY_FAIL_TURNS || '0')
let coldStartFailuresLeft = Number(process.env.FAKE_AGY_COLD_START_FAILS || '0')

function append(value) {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(value) + '\n')
}
function send(value) {
  process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, value)) + '\n')
}
function update(value) {
  send({ method: 'session/update', params: { sessionId, update: value } })
}
function chunk(kind, text) {
  update({ sessionUpdate: kind, content: { type: 'text', text } })
}
const usage = { inputTokens: 10, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 1, totalTokens: 12 }
function endTurn(id, withUsage) {
  send({ id, result: withUsage === false ? { stopReason: 'end_turn' } : { stopReason: 'end_turn', usage } })
}
function tool(kind, id, extra) {
  update(Object.assign({ toolCallId: id, sessionUpdate: kind }, extra))
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', function (line) {
  if (!line.trim()) return
  const message = JSON.parse(line)
  append(message)
  const params = message.params || {}
  if (message.method === 'initialize') {
    const meta = process.env.FAKE_AGY_NO_APPEND ? {} : { antigravity: { systemPrompt: { append: true } } }
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, _meta: meta }, agentInfo: { name: 'fake', version: '1.5.14' } } })
    return
  }
  if (message.method === 'session/new') {
    if (process.env.FAKE_AGY_SESSION_NEW_STDERR) {
      process.stderr.write(process.env.FAKE_AGY_SESSION_NEW_STDERR.replace('__SECRET__', secret) + '\n')
    }
    const delayMs = Number(process.env.FAKE_AGY_SESSION_NEW_DELAY_MS || '0')
    const finish = () => {
      if (process.env.FAKE_AGY_AUTH_REQUIRED) {
        send({ id: message.id, error: { code: -32000, message: 'Authentication required' } })
        return
      }
      sessionId = 'ses-1'
      send({ id: message.id, result: { sessionId, models, modes } })
      if (process.env.FAKE_AGY_ASYNC_CONFIG_MODEL) {
        const parts = /^(.*)-(low|medium|high|xhigh)$/.exec(process.env.FAKE_AGY_ASYNC_CONFIG_MODEL)
        setTimeout(() => {
          update({
            sessionUpdate: 'config_option_update',
            configOptions: [
              { id: 'model', currentValue: parts ? parts[1] : process.env.FAKE_AGY_ASYNC_CONFIG_MODEL },
              ...(parts ? [{ id: 'thought_level', currentValue: parts[2] }] : []),
            ],
          })
        }, 20)
      }
      if (process.env.FAKE_AGY_COMMANDS) {
        update({
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'plan', description: '先制定计划再执行' },
            { name: 'goal', description: '持续执行直到目标完成', input: { hint: '<目标>' } },
            { name: 'compact', description: '压缩上下文' },
          ],
        })
      }
    }
    if (delayMs > 0) setTimeout(finish, delayMs)
    else finish()
    return
  }
  if (message.method === 'session/resume') {
    if (process.env.FAKE_AGY_AUTH_REQUIRED) {
      send({ id: message.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    if (params.sessionId === 'gone') {
      send({ id: message.id, error: { code: -32603, message: 'Failed to read session gone' } })
      return
    }
    sessionId = params.sessionId
    send({ id: message.id, result: { sessionId, models, modes } })
    return
  }
  if (message.method === 'session/set_mode') {
    if (params.modeId === 'auto') {
      send({ id: message.id, error: { code: -32602, message: 'Auto mode is not available' } })
      return
    }
    update({ sessionUpdate: 'current_mode_update', currentModeId: params.modeId })
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'session/set_model') {
    // flaky-<N>-<model>：前 N 次返回 Unknown model ID / HTTP 400 抖动；bogus-*：永远抖动；perm-*：永久性鉴权错误。
    const flaky = /^flaky-(\d+)-(.+)$/.exec(params.modelId)
    if (flaky) {
      setModelFailures[params.modelId] = (setModelFailures[params.modelId] || 0) + 1
      if (setModelFailures[params.modelId] <= Number(flaky[1])) {
        send({ id: message.id, error: { code: -32603, message: 'session/set_model failed: Unknown model ID ' + params.modelId + ' (HTTP 400)' } })
        return
      }
    }
    if (/^bogus-/.test(params.modelId)) {
      send({ id: message.id, error: { code: -32603, message: 'session/set_model failed: Unknown model ID ' + params.modelId + ' (HTTP 400)' } })
      return
    }
    if (/^perm-/.test(params.modelId)) {
      send({ id: message.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    const parts = /^(.*)-(low|medium|high|xhigh)$/.exec(params.modelId)
    update({ sessionUpdate: 'config_option_update', configOptions: [
      { id: 'model', currentValue: parts ? parts[1] : params.modelId },
      { id: 'thought_level', currentValue: parts ? parts[2] : 'medium' },
    ] })
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'session/cancel') {
    if (process.env.FAKE_AGY_IGNORE_CANCEL === '1') return
    const delayMs = Number(process.env.FAKE_AGY_CANCEL_DELAY_MS || '0')
    const finishCancel = () => {
      if (held !== null) {
        send({ id: held, result: { stopReason: 'cancelled' } })
        held = null
      }
    }
    if (delayMs > 0) setTimeout(finishCancel, delayMs)
    else finishCancel()
    return
  }
  if (message.method === 'session/prompt') {
    const text = (params.prompt || []).filter(function (b) { return b.type === 'text' }).map(function (b) { return b.text }).join('\n')
    // 模拟真实 agy acp 1.5.18：运行中收到并发 session/prompt 时立即结束旧请求，把活跃轮所有权转交给新请求。
    if (held !== null) {
      const prevHeld = held
      held = null
      endTurn(prevHeld)
    } else if (waitingPermission !== null) {
      const prevWaiting = waitingPermission
      waitingPermission = message.id
      endTurn(prevWaiting)
      return
    }
    update({ sessionUpdate: 'usage_update', used: 0, size: 1000 })
    if (text.indexOf('steer-done') >= 0) {
      chunk('agent_message_chunk', 'steered-ok')
      endTurn(message.id)
      return
    }
    if (text.indexOf('bg-primitives') >= 0) {
      tool('tool_call', 'wf_1', {
        name: 'run_workflow', kind: 'other', status: 'in_progress',
        title: 'Run fan-out', rawInput: { Description: '批量审计' },
      })
      tool('tool_call_update', 'wf_1', {
        status: 'completed', rawOutput: { taskId: 'wf-task-1', status: 'running', output: 'Workflow running in the background (TaskId: wf-task-1)' },
      })
      tool('tool_call', 'sw_1', {
        name: 'swarm', kind: 'other', status: 'in_progress',
        title: 'Add worker', rawInput: { action: 'add', name: 'worker-1', brief: 'check tests' },
      })
      tool('tool_call_update', 'sw_1', { status: 'completed', rawOutput: { output: 'spawned worker-1' } })
      tool('tool_call', 'sw_status', {
        name: 'swarm', kind: 'other', status: 'in_progress',
        title: 'Swarm status', rawInput: { action: 'status' },
      })
      tool('tool_call_update', 'sw_status', { status: 'completed', rawOutput: { output: 'worker-1: working' } })
      tool('tool_call', 'sch_1', {
        name: 'schedule', kind: 'other', status: 'in_progress',
        title: 'Cron check', rawInput: { CronExpression: '*/5 * * * *', Prompt: 'poll ci' },
      })
      tool('tool_call_update', 'sch_1', { status: 'completed', rawOutput: { taskId: 'sch-task-1', output: 'scheduled' } })
      tool('tool_call', 'cmd_bg_1', {
        name: 'run_command', kind: 'execute', status: 'in_progress',
        title: 'pnpm build', rawInput: { CommandLine: 'pnpm build', WaitMsBeforeAsync: 500 },
      })
      tool('tool_call_update', 'cmd_bg_1', {
        status: 'completed', rawOutput: { taskId: 'bg-cmd-1', output: 'Command is still running in the background (TaskId: bg-cmd-1)' },
      })
      tool('tool_call', 'cmd_sync_1', {
        name: 'run_command', kind: 'execute', status: 'in_progress',
        title: 'echo ok', rawInput: { CommandLine: 'echo ok', WaitMsBeforeAsync: 5000 },
      })
      tool('tool_call_update', 'cmd_sync_1', {
        status: 'completed', rawOutput: { exit_code: 0, output: 'ok' },
      })
      chunk('agent_message_chunk', 'bg-started')
      endTurn(message.id)
      return
    }
    if (text.indexOf('bg-kill') >= 0) {
      tool('tool_call', 'kill_cmd', {
        name: 'manage_task', kind: 'other', status: 'in_progress',
        title: 'Kill bg cmd', rawInput: { Action: 'kill', TaskId: 'bg-cmd-1' },
      })
      tool('tool_call_update', 'kill_cmd', { status: 'completed', rawOutput: { output: 'killed bg-cmd-1' } })
      tool('tool_call', 'kill_sw', {
        name: 'swarm', kind: 'other', status: 'in_progress',
        title: 'Kill worker', rawInput: { action: 'kill', name: 'worker-1' },
      })
      tool('tool_call_update', 'kill_sw', { status: 'completed', rawOutput: { output: 'killed worker-1' } })
      chunk('agent_message_chunk', 'bg-killed')
      endTurn(message.id)
      return
    }
    if (text.indexOf('crash') >= 0) {
      process.stderr.write('crash ' + secret + '\n')
      process.exit(3)
    }
    if (text.indexOf('wakeup-stream') >= 0) {
      chunk('agent_message_chunk', 'initial-done')
      endTurn(message.id)
      setTimeout(() => {
        chunk('agent_thought_chunk', 'wake-think')
        tool('tool_call', 'wake_cmd_1', {
          name: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          title: 'Run wake check',
          rawInput: { CommandLine: 'echo wake' },
        })
        setTimeout(() => {
          tool('tool_call_update', 'wake_cmd_1', { status: 'completed', rawOutput: { output: 'wake', exit_code: 0 } })
          chunk('agent_message_chunk', 'wakeup ')
          chunk('agent_message_chunk', 'persisted')
        }, 120)
      }, 30)
      return
    }
    if (text.indexOf('wakeup-slow') >= 0) {
      chunk('agent_message_chunk', 'initial-slow')
      endTurn(message.id)
      setTimeout(() => {
        chunk('agent_message_chunk', 'partial-wakeup')
      }, 20)
      return
    }
    if (text.indexOf('leak-events') >= 0) {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think ' + secret } })
      update({
        sessionUpdate: 'plan',
        entries: [{ id: 'p-sec', content: 'rotate ' + secret, status: 'inProgress' }],
      })
      tool('tool_call', 'call_ask_sec', {
        name: 'ask_question',
        kind: 'other',
        status: 'in_progress',
        title: 'Ask',
        rawInput: {
          questions: [{ question: 'use ' + secret + '?', options: ['opt ' + secret] }],
        },
      })
      chunk('agent_message_chunk', 'reply ' + secret)
      endTurn(message.id)
      return
    }
    if (text.indexOf('plan-steps') >= 0) {
      update({
        sessionUpdate: 'plan',
        entries: [
          { id: 'p1', content: '检查现状', status: 'completed' },
          { content: '实现修复', status: 'inProgress' },
          { title: '运行验证', status: 'unknown' },
        ],
      })
      tool('tool_call', 'call_plan_1', {
        name: 'exit_plan_mode',
        kind: 'other',
        status: 'in_progress',
        title: 'Run exit_plan_mode',
        rawInput: { plan: '# 修复计划\n\n## Step 1: 修改\n' },
      })
      tool('tool_call_update', 'call_plan_1', {
        name: 'exit_plan_mode',
        kind: 'other',
        status: 'completed',
        title: 'Run exit_plan_mode',
        rawInput: { plan: '# 修复计划\n\n## Step 1: 修改\n' },
      })
      chunk('agent_message_chunk', 'plan ready')
      endTurn(message.id)
      return
    }
    if (text.indexOf('ask-q') >= 0) {
      tool('tool_call', 'call_ask_1', {
        name: 'ask_question',
        kind: 'other',
        status: 'in_progress',
        title: 'Run ask_question',
        rawInput: {
          questions: [
            {
              question: '纵轴希望怎么处理？',
              is_multi_select: false,
              options: ['方案一：聚焦阈值', '方案二：分段压缩'],
            },
          ],
        },
      })
      tool('tool_call_update', 'call_ask_1', {
        name: 'ask_question',
        kind: 'other',
        status: 'pending',
        title: 'Run ask_question',
        rawInput: {
          questions: [
            {
              question: '纵轴希望怎么处理？',
              is_multi_select: false,
              options: ['方案一：聚焦阈值', '方案二：分段压缩'],
            },
          ],
        },
      })
      chunk('agent_message_chunk', '请选择方案')
      endTurn(message.id)
      return
    }
    if (text.indexOf('stream') >= 0) {
      update({ sessionUpdate: 'session_info_update', title: 'Fake Title' })
      chunk('agent_thought_chunk', '先想一想')
      tool('tool_call', 'call_1', { name: 'write_file', kind: 'edit', status: 'in_progress', title: 'File a.txt', locations: [{ path: '/w/a.txt' }], rawInput: { Path: '/w/a.txt', Content: 'x' } })
      tool('tool_call_update', 'call_1', { name: 'write_file', kind: 'edit', status: 'in_progress', title: 'File a.txt' })
      tool('tool_call_update', 'call_1', { name: 'write_file', kind: 'edit', status: 'completed', title: 'File a.txt', rawOutput: {}, content: [{ type: 'diff', path: '/w/a.txt', oldText: 'a\nb\n', newText: 'a\nc\nd\n' }] })
      chunk('agent_message_chunk', '你好')
      chunk('agent_message_chunk', '，世界')
      update({ sessionUpdate: 'usage_update', used: 50, size: 1000 })
      endTurn(message.id)
      return
    }
    if (text.indexOf('permission') >= 0) {
      tool('tool_call', 'call_2', { name: 'run_command', kind: 'execute', status: 'in_progress', title: 'ls -la', rawInput: { CommandLine: 'ls -la ' + secret, Cwd: '/w' } })
      tool('tool_call_update', 'call_2', { name: 'run_command', kind: 'execute', status: 'pending', title: 'ls -la' })
      waitingPermission = message.id
      send({ id: '1', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call_2', name: 'run_command', kind: 'execute', title: 'ls -la', rawInput: { CommandLine: 'ls -la', Cwd: '/w' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
      return
    }
    if (text.indexOf('hold') >= 0) {
      chunk('agent_message_chunk', 'partial')
      held = message.id
      return
    }
    if (text.indexOf('quota') >= 0) {
      chunk('agent_message_chunk', '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 92h9m12s.\n')
      endTurn(message.id, false)
      return
    }
    if (text.indexOf('login') >= 0) {
      chunk('agent_message_chunk', '⚠ You are not logged in. Run agy and sign in again.')
      endTurn(message.id, false)
      return
    }
    if (text.indexOf('mid-quota') >= 0) {
      chunk('agent_message_chunk', '已完成第一步。\n⚠ Individual quota reached. Resets in 1h.\n')
      endTurn(message.id, true)
      return
    }
    if (coldStartFailuresLeft > 0) {
      coldStartFailuresLeft -= 1
      if (process.env.FAKE_AGY_COLD_START_WITH_TOOL === '1') {
        tool('tool_call', 'call_cs_1', { name: 'run_command', kind: 'execute', status: 'in_progress', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } })
        tool('tool_call_update', 'call_cs_1', { name: 'run_command', kind: 'execute', status: 'completed', title: 'echo hi' })
      }
      if (process.env.FAKE_AGY_COLD_START_MODE === 'rpc-error') {
        send({
          id: message.id,
          error: {
            code: -32603,
            message: 'failed to construct executor: plan model not specified; you must specify a valid model',
          },
        })
        return
      }
      chunk('agent_message_chunk', '⚠ failed to construct executor: plan model not specified; you must specify a valid model')
      endTurn(message.id, false)
      return
    }
    if (transientFailuresLeft > 0) {
      transientFailuresLeft -= 1
      const kind = process.env.FAKE_AGY_FAIL_KIND || '404'
      const prefix = process.env.FAKE_AGY_FAIL_PREFIX || ''
      if (process.env.FAKE_AGY_FAIL_WITH_TOOL === '1') {
        tool('tool_call', 'call_tr_1', { name: 'run_command', kind: 'execute', status: 'in_progress', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } })
        tool('tool_call_update', 'call_tr_1', { name: 'run_command', kind: 'execute', status: 'completed', title: 'echo hi' })
      }
      if (kind === 'rpc-stream-timeout') {
        if (prefix) chunk('agent_message_chunk', prefix)
        send({
          id: message.id,
          error: {
            code: -32603,
            message: 'agent executor error: generating and executing: stream reading error: stream idle timeout (5m0s): context deadline exceeded',
          },
        })
        return
      }
      if (kind === 'rpc-401') {
        send({ id: message.id, error: { code: -32000, message: 'HTTP 401 Unauthorized' } })
        return
      }
      const warning = kind === 'network'
        ? '\n⚠ There was a network issue connecting to the server, please try again.\n'
        : '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n'
      if (prefix) chunk('agent_message_chunk', prefix)
      chunk('agent_message_chunk', warning)
      endTurn(message.id, true)
      return
    }
    chunk('agent_message_chunk', 'ok')
    endTurn(message.id)
    return
  }
  if (message.id !== undefined && message.method === undefined && waitingPermission !== null) {
    const outcome = message.result && message.result.outcome
    if (outcome && outcome.outcome === 'cancelled') {
      // 实测：取消的审批让工具失败；随后的 session/cancel 以 cancelled 结束本轮。
      tool('tool_call_update', 'call_2', { name: 'run_command', kind: 'execute', status: 'failed', title: 'ls -la', rawOutput: { output: '' } })
      held = waitingPermission
      waitingPermission = null
      return
    }
    const allowed = outcome && outcome.outcome === 'selected' && outcome.optionId === 'allow'
    tool('tool_call_update', 'call_2', { name: 'run_command', kind: 'execute', status: allowed ? 'completed' : 'failed', title: 'ls -la', rawOutput: { output: allowed ? 'hi\n' : '', exit_code: allowed ? 0 : 1 } })
    chunk('agent_message_chunk', allowed ? 'done' : 'denied')
    endTurn(waitingPermission)
    waitingPermission = null
    return
  }
  if (message.id !== undefined && message.method !== undefined) {
    send({ id: message.id, error: { code: -32601, message: 'unknown method ' + message.method } })
  }
})
`

// 运行时拼出假密钥，避免看起来像真实凭据被扫描器误报。
const SECRET = ['fake', 'agy', 'secret', 'value', '0123456789'].join('-')
const CHAT_ID = 'chat00000001'

interface FakeContext {
  dir: string
  cwd: string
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
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-'))
  dirs.push(dir)
  const cwd = join(dir, 'work')
  await mkdir(cwd, { recursive: true })
  const binPath = join(dir, 'fake-agy')
  await writeFile(binPath, FAKE_AGY_SERVER, { mode: 0o755 })
  await chmod(binPath, 0o755)
  return { dir, cwd, binPath, logPath: join(dir, 'messages.jsonl') }
}

function runtimeFor(context: FakeContext, extra: Partial<EngineRuntime> = {}): EngineRuntime {
  return {
    engine: 'agy',
    version: '1.5.14',
    binPath: context.binPath,
    configDir: '',
    configRev: 1,
    env: { STARHIVE_SECRET_TEST: SECRET, FAKE_AGY_LOG: context.logPath, https_proxy: 'http://proxy.example:1' },
    mcpServers: [{ name: 'files', command: 'mcp-files', args: ['--ro'], env: [{ name: 'TOKEN', value: SECRET }] }],
    instructions: '全局指令',
    ...extra,
  }
}

function createTrackedAgyAdapter(
  options?: Parameters<typeof createAgyAdapter>[0],
): EngineAdapter {
  const adapter = createAgyAdapter(options)
  adapters.push(adapter)
  return adapter
}

async function startAdapter(
  context: FakeContext,
  options: {
    mode?: string
    resumeId?: string
    model?: string
    tainted?: boolean
    runtime?: Partial<EngineRuntime>
    adapterOptions?: Parameters<typeof createAgyAdapter>[0]
  } = {},
): Promise<EngineAdapter> {
  const adapter = createTrackedAgyAdapter(options.adapterOptions)
  await adapter.start({
    chatId: CHAT_ID,
    cwd: context.cwd,
    mode: options.mode ?? 'default',
    runtime: runtimeFor(context, options.runtime),
    ...(options.resumeId !== undefined ? { resumeId: options.resumeId } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.tainted === true ? { tainted: true } : {}),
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

function filterEvents<T extends AdapterEvent['type']>(
  events: readonly AdapterEvent[],
  type: T,
): Array<Extract<AdapterEvent, { type: T }>> {
  return events.filter((event): event is Extract<AdapterEvent, { type: T }> => event.type === type)
}

async function readMessages(context: FakeContext): Promise<Record<string, unknown>[]> {
  const text = await readFile(context.logPath, 'utf8')
  return text
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function paramsOf(messages: readonly Record<string, unknown>[], method: string): Record<string, unknown>[] {
  return messages
    .filter(message => message.method === method)
    .map(message => message.params as Record<string, unknown>)
}

afterEach(async () => {
  clearAcpModelCatalogCache()
  for (const adapter of adapters.splice(0)) {
    await adapter.close().catch(() => undefined)
  }
  const lingering: number[] = []
  for (const dir of dirs.splice(0)) {
    lingering.push(...findLingeringPidsUnderDir(dir))
    await rm(dir, { recursive: true, force: true })
  }
  expect(lingering).toEqual([])
})

describe('agy 引擎适配器', () => {
  it('initialize → session/new（cwd、ACP 形状 MCP、_meta 系统提示）→ engine_session 与 catalog', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const events = await eventCursor(adapter).until('catalog')
    expect(events[0]).toEqual({ type: 'engine_session', resumeId: 'ses-1' })
    const catalog = findEvent(events, 'catalog')?.catalog
    expect(catalog).toEqual({
      features: [
        'usage',
        'toolOutput',
        'reasoningEnd',
        'interrupt',
        'setModel',
        'steer',
        'queue',
        'queueCancel',
        'commands',
        'question',
        'todo',
        'skills',
        'mentions',
        'compact',
        'mcpStatus',
        'subagents',
        'childHistory',
        'stopTask',
        'export',
      ],
      mcp: [{ name: 'files', state: 'connected' }],
      models: [
        { id: 'm-high', label: 'M (High)', default: true },
        { id: 'm-low', label: 'M (Low)' },
        { id: 'flash', label: 'Flash' },
      ],
      current: { model: 'm-high', mode: 'default' },
    })
    expect(catalog?.commands).toBeUndefined()

    const messages = await readMessages(context)
    expect(messages[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
    })
    expect(paramsOf(messages, 'session/new')[0]).toEqual({
      cwd: context.cwd,
      mcpServers: [{ name: 'files', command: 'mcp-files', args: ['--ro'], env: [{ name: 'TOKEN', value: SECRET }] }],
      additionalDirectories: [resolve(process.env.HOME ?? homedir(), CHAT_ATTACHMENT_DIR)],
      _meta: { antigravity: { systemPrompt: { append: '全局指令' } } },
    })
    // 默认模式与当前模型一致时不发 set_mode / set_model。
    expect(paramsOf(messages, 'session/set_mode')).toEqual([])
    expect(paramsOf(messages, 'session/set_model')).toEqual([])
  })

  it('initialize 未公布 systemPrompt.append 时不注入指令', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, {
      runtime: { env: { FAKE_AGY_LOG: context.logPath, FAKE_AGY_NO_APPEND: '1' } },
    })
    await eventCursor(adapter).until('catalog')
    const created = paramsOf(await readMessages(context), 'session/new')[0]
    expect(created).toBeDefined()
    expect('_meta' in (created ?? {})).toBe(false)
  })

  it('resumeId 走 session/resume，并重设非默认模式与最后选中的模型', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, { resumeId: 'ses-old', mode: 'plan', model: 'flash' })
    const events = await eventCursor(adapter).until('catalog')
    expect(events[0]).toEqual({ type: 'engine_session', resumeId: 'ses-old' })
    expect(findEvent(events, 'catalog')?.catalog.current).toEqual({ model: 'flash', mode: 'plan' })

    const messages = await readMessages(context)
    expect(paramsOf(messages, 'session/resume')[0]).toMatchObject({ sessionId: 'ses-old', cwd: context.cwd })
    expect(paramsOf(messages, 'session/new')).toEqual([])
    expect(paramsOf(messages, 'session/set_mode')).toEqual([{ sessionId: 'ses-old', modeId: 'plan' }])
    expect(paramsOf(messages, 'session/set_model')).toEqual([{ sessionId: 'ses-old', modelId: 'flash' }])
  })

  it('session/resume 失败：新建会话并发 agy_resume_failed', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, { resumeId: 'gone' })
    const events = await eventCursor(adapter).until('catalog')
    expect(events[0]).toMatchObject({ type: 'notice', level: 'warn', code: 'agy_resume_failed' })
    expect(findEvent(events, 'engine_session')).toEqual({ type: 'engine_session', resumeId: 'ses-1' })
    expect(paramsOf(await readMessages(context), 'session/new')).toHaveLength(1)
  })

  it('send：流式文本/思考、标题、工具卡与 diff、usage、最终消息与 turn_finished', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')
    await adapter.send({ text: 'stream please' })
    const events = await cursor.until('turn_finished')

    expect(events[0]).toEqual({ type: 'turn_started', turnId: 'turn-1' })
    expect(findEvent(events, 'title')).toEqual({ type: 'title', title: 'Fake Title' })
    expect(findEvent(events, 'reasoning_delta')).toEqual({
      type: 'reasoning_delta',
      text: '先想一想',
      blockId: 'think-1',
    })
    expect(findEvent(events, 'reasoning_end')).toMatchObject({
      type: 'reasoning_end',
      blockId: 'think-1',
    })
    expect(filterEvents(events, 'text_delta').map(event => event.text)).toEqual(['你好', '，世界'])

    const tools = filterEvents(events, 'tool_call')
    // 同状态的重复 update 不再发工具卡。
    expect(tools.map(event => event.status)).toEqual(['running', 'succeeded'])
    expect(tools[1]).toMatchObject({
      id: 'call_1',
      name: 'write_file',
      kind: 'write',
      summary: '写入文件 /w/a.txt',
      detail: { path: '/w/a.txt', added: 2, removed: 1 },
    })
    const diff = findEvent(events, 'file_diff')
    expect(diff).toMatchObject({ path: '/w/a.txt', added: 2, removed: 1 })
    expect(diff?.patch).toContain('-b\n+c\n+d\n')

    const usages = filterEvents(events, 'usage')
    expect(usages[0]).toEqual({ type: 'usage', context: { usedTokens: 0, limitTokens: 1000 }, model: 'm-high' })
    expect(usages.at(-1)).toEqual({
      type: 'usage',
      turn: {
        inputTokens: 10,
        outputTokens: 2,
        thinkingTokens: 1,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
        totalTokens: 12,
      },
      model: 'm-high',
    })
    expect(findEvent(events, 'assistant_message')).toEqual({ type: 'assistant_message', text: '你好，世界' })
    expect(events.at(-1)).toEqual({ type: 'turn_finished', turnId: 'turn-1', state: 'completed' })
  })

  it('图片附件以 base64 image 块发送，通用附件与非图片上下文拼进正文且不内联大文件', async () => {
    const context = await newFakeContext()
    const imagePath = join(context.dir, 'shot.png')
    await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]))
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')
    await adapter.send({
      text: '看图',
      attachments: [
        { kind: 'image', path: imagePath, mimeType: 'image/png' },
        { kind: 'selection', path: '/w/a.ts', startLine: 2, endLine: 3, text: 'const a = 1' },
        {
          kind: 'attachment',
          path: '/home/u/.cache/starhive/chat-attachments/s1/spec.pdf',
          name: 'spec.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 2048,
        },
      ],
    })
    await cursor.until('turn_finished')
    const prompt = paramsOf(await readMessages(context), 'session/prompt')[0]?.prompt as unknown[]
    expect(prompt).toEqual([
      {
        type: 'text',
        text:
          '看图\n\n附加的上下文：\n- /w/a.ts:2-3\n```\nconst a = 1\n```\n\n' +
          '附加的用户上传文件（已落盘，可直接读取或使用工具处理）：\n' +
          '- spec.pdf | application/pdf | 2 KiB | /home/u/.cache/starhive/chat-attachments/s1/spec.pdf',
      },
      { type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]).toString('base64') },
    ])
  })

  it('沙箱放行参数自动纳入 ~/.cache/starhive/chat-attachments 且绝不包含 state 目录', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-agy-sandbox-'))
    try {
      const cfgDir = join(dir, 'cfg')
      const fakeHome = join(dir, 'home')
      const expectedAttachDir = resolve(fakeHome, CHAT_ATTACHMENT_DIR)

      const args = await buildAgyLaunchArgs(cfgDir, fakeHome)
      expect(args).toEqual([
        'acp',
        '--disable-telemetry',
        '--add-dir',
        resolve(cfgDir),
        '--add-dir',
        expectedAttachDir,
      ])
      expect((await stat(expectedAttachDir)).isDirectory()).toBe(true)
      expect(resolveAgyAdditionalDirs('', fakeHome)).toEqual([expectedAttachDir])
      expect(args.join(' ')).not.toContain('/state')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('审批：字符串 id 原样回传，once → allow、reject → deny，只公布 once|reject', async () => {
    for (const [decision, optionId, status] of [
      ['once', 'allow', 'succeeded'],
      ['reject', 'deny', 'failed'],
    ] as const) {
      const context = await newFakeContext()
      const adapter = await startAdapter(context)
      const cursor = eventCursor(adapter)
      await cursor.until('catalog')
      await adapter.send({ text: 'permission' })
      const before = await cursor.until('approval')
      const approval = findEvent(before, 'approval')
      expect(approval).toMatchObject({
        kind: 'command',
        tool: 'run_command',
        command: 'ls -la',
        target: '/w',
        choices: ['once', 'reject'],
      })
      // 工具卡输入里的密钥值被脱敏。
      const running = findEvent(before, 'tool_call')
      expect(running?.input).toContain('[REDACTED]')
      expect(running?.input).not.toContain(SECRET)
      await expect(adapter.answer(approval!.nativeRef, 'session')).rejects.toBeInstanceOf(AdapterConfirmError)
      await adapter.answer(approval!.nativeRef, decision)
      const after = await cursor.until('turn_finished')
      expect(findEvent(after, 'tool_call')).toMatchObject({ id: 'call_2', status, kind: 'shell' })
      expect(after.at(-1)).toMatchObject({ type: 'turn_finished', state: 'completed' })
      const reply = (await readMessages(context)).find(message => message.id === '1' && message.method === undefined)
      expect(reply).toEqual({ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId } } })
      await expect(adapter.answer(approval!.nativeRef, decision)).rejects.toMatchObject({ delivery: 'not-sent' })
      if (decision === 'once') {
        expect(findEvent(after, 'tool_call')?.output).toBe('hi\n')
        expect(findEvent(after, 'tool_call')?.detail).toEqual({ command: 'ls -la [REDACTED]', cwd: '/w', exitCode: 0 })
      }
    }
  })

  it('bypassPermissions（适配层）：不弹审批直接放行，且不向引擎发 set_mode', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, { mode: 'bypassPermissions' })
    const cursor = eventCursor(adapter)
    const start = await cursor.until('catalog')
    expect(findEvent(start, 'catalog')?.catalog.current).toMatchObject({ mode: 'bypassPermissions' })

    await adapter.send({ text: 'permission' })
    const events = await cursor.until('turn_finished')
    expect(findEvent(events, 'approval')).toBeUndefined()
    expect(events.filter(event => event.type === 'tool_call').at(-1)).toMatchObject({
      id: 'call_2',
      status: 'succeeded',
      kind: 'shell',
    })
    expect(events.at(-1)).toMatchObject({ type: 'turn_finished', state: 'completed' })
    const messages = await readMessages(context)
    expect(paramsOf(messages, 'session/set_mode')).toEqual([])
    expect(messages.find(message => message.id === '1' && message.method === undefined)).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    })
  })

  it('bypassPermissions 切换：进入不发 set_mode，切回原生模式按引擎实际模式补发', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.setMode('bypassPermissions')
    expect(findEvent(await cursor.until('catalog'), 'catalog')?.catalog.current).toMatchObject({
      mode: 'bypassPermissions',
    })
    await adapter.send({ text: 'permission' })
    const events = await cursor.until('turn_finished')
    expect(findEvent(events, 'approval')).toBeUndefined()

    // 引擎仍处于 default：切到 accept-edits 需要补发一次 set_mode。
    await adapter.setMode('accept-edits')
    expect(paramsOf(await readMessages(context), 'session/set_mode')).toEqual([
      { sessionId: 'ses-1', modeId: 'accept-edits' },
    ])
  })

  it('resume 逻辑模式 bypassPermissions：不重设引擎模式，引擎回执不覆盖', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, { resumeId: 'ses-old', mode: 'bypassPermissions' })
    const events = await eventCursor(adapter).until('catalog')
    expect(findEvent(events, 'catalog')?.catalog.current).toMatchObject({ mode: 'bypassPermissions' })
    expect(paramsOf(await readMessages(context), 'session/set_mode')).toEqual([])
  })

  it('中断：未答复的审批回 cancelled 并失效，session/cancel 结束本轮为 interrupted', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')
    await adapter.send({ text: 'permission' })
    const approval = findEvent(await cursor.until('approval'), 'approval')
    await adapter.interrupt()
    const events = await cursor.until('turn_finished')
    expect(events[0]).toEqual({ type: 'approval_cancelled', nativeRef: approval!.nativeRef })
    const messages = await readMessages(context)
    expect(messages.find(message => message.id === '1' && message.method === undefined)).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'cancelled' } },
    })
    expect(messages.some(message => message.method === 'session/cancel' && message.id === undefined)).toBe(true)

    // 无审批的长轮次：cancel → stopReason cancelled → interrupted；进程与会话继续可用。
    await adapter.send({ text: 'hold' })
    await cursor.until('text_delta')
    await adapter.interrupt()
    const held = await cursor.until('turn_finished')
    expect(findEvent(held, 'assistant_message')).toEqual({ type: 'assistant_message', text: 'partial' })
    expect(held.at(-1)).toEqual({ type: 'turn_finished', turnId: 'turn-2', state: 'interrupted', reason: 'user_interrupt' })
    await adapter.send({ text: 'again' })
    expect((await cursor.until('turn_finished')).at(-1)).toMatchObject({ turnId: 'turn-3', state: 'completed' })
  })

  it('空闲时 interrupt 不发 session/cancel；运行中再次 send 报错', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')
    await adapter.interrupt()
    await adapter.send({ text: 'hold' })
    await expect(adapter.send({ text: 'second' })).rejects.toThrow(/active turn/)
    await adapter.interrupt()
    await cursor.until('turn_finished')
    expect(paramsOf(await readMessages(context), 'session/cancel')).toHaveLength(1)
  })

  it('运行中支持排队（FIFO 自动出队）与 queueEdit（替换 / 取消）', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    // 用 permission 卡住第一轮，方便排队后再正常完成第一轮触发自动出队。
    await adapter.send({ text: 'permission' })
    const before = await cursor.until('approval')
    const approval = findEvent(before, 'approval')!

    await adapter.send({ text: 'first-queued', delivery: 'queue', clientMessageId: 'q-1' })
    const q1 = findEvent(await cursor.until('queue'), 'queue')
    expect(q1?.items).toEqual([
      {
        clientMessageId: 'q-1',
        preview: 'first-queued',
        delivery: 'queue',
        state: 'queued',
        version: 1,
        actions: ['cancel', 'replace', 'steer'],
      },
    ])

    await adapter.send({ text: 'second-queued', delivery: 'queue', clientMessageId: 'q-2' })
    const q2 = findEvent(await cursor.until('queue'), 'queue')
    expect(q2?.items.map(item => item.clientMessageId)).toEqual(['q-1', 'q-2'])

    await adapter.queueEdit!({ clientMessageId: 'q-1', version: 1, op: 'replace', text: 'edited-queued' })
    const qReplaced = findEvent(await cursor.until('queue'), 'queue')
    expect(qReplaced?.items[0]).toMatchObject({
      clientMessageId: 'q-1',
      preview: 'edited-queued',
      version: 2,
    })

    await adapter.queueEdit!({ clientMessageId: 'q-2', version: 1, op: 'cancel' })
    const qCancelled = findEvent(await cursor.until('queue'), 'queue')
    expect(qCancelled?.items.map(item => item.clientMessageId)).toEqual(['q-1'])

    // 批准第一轮，完成后自动发送排队中的 q-1 并清空队列。
    await adapter.answer(approval.nativeRef, 'once')
    const turn1 = await cursor.until('turn_finished')
    expect(turn1.at(-1)).toMatchObject({ turnId: 'turn-1', state: 'completed' })

    const turn2 = await cursor.until('turn_finished')
    expect(turn2.at(-1)).toMatchObject({ turnId: 'turn-2', state: 'completed' })
    const prompts = paramsOf(await readMessages(context), 'session/prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.prompt).toEqual([{ type: 'text', text: 'edited-queued' }])
  })

  it('运行中立即发送（delivery=interrupt）先取消当前轮，再插队立即执行', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'hold' })
    await cursor.until('text_delta')

    await adapter.send({ text: 'normal-queued', delivery: 'queue', clientMessageId: 'q-normal' })
    await cursor.until('queue')

    await adapter.send({ text: 'urgent-now', delivery: 'interrupt', clientMessageId: 'q-urgent' })
    const interrupted = await cursor.until('turn_finished')
    expect(interrupted.at(-1)).toMatchObject({ turnId: 'turn-1', state: 'interrupted' })

    // 取消完成后立即发送 urgent-now，再顺序执行 normal-queued。
    const turn2 = await cursor.until('turn_finished')
    expect(turn2.at(-1)).toMatchObject({ turnId: 'turn-2', state: 'completed' })
    const turn3 = await cursor.until('turn_finished')
    expect(turn3.at(-1)).toMatchObject({ turnId: 'turn-3', state: 'completed' })

    const prompts = paramsOf(await readMessages(context), 'session/prompt')
    expect(prompts.map(p => (p.prompt as Array<{ text: string }>)[0]?.text)).toEqual([
      'hold',
      'urgent-now',
      'normal-queued',
    ])
  })

  it('用户主动 interrupt 暂停剩余队列自动出队，直到下次发送恢复', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'hold' })
    await cursor.until('text_delta')
    await adapter.send({ text: 'later', delivery: 'queue', clientMessageId: 'q-later' })
    await cursor.until('queue')

    await adapter.interrupt()
    const finished = await cursor.until('turn_finished')
    expect(finished.at(-1)).toMatchObject({ turnId: 'turn-1', state: 'interrupted' })
    await new Promise(resolve => setTimeout(resolve, 40))
    const prompts = paramsOf(await readMessages(context), 'session/prompt')
    expect(prompts).toHaveLength(1)
  })

  it('运行中原地插话（delivery=steer）：吸收旧请求早退、先刷出前半段回复再送达用户消息、不抢发排队项', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'hold' })
    await cursor.until('text_delta')

    // 预排一条普通队列项：steer 时旧请求会提前 end_turn，但不能误触发队列出队。
    await adapter.send({ text: 'after-steer', delivery: 'queue', clientMessageId: 'q-after' })
    await cursor.until('queue')

    await adapter.send({ text: 'steer-done', delivery: 'steer', clientMessageId: 's-1' })
    const turn1 = await cursor.until('turn_finished')

    expect(filterEvents(turn1, 'turn_started')).toHaveLength(0)
    const assistantIndex = turn1.findIndex(
      item => item.type === 'assistant_message' && item.text === 'partial',
    )
    const deliveredIndex = turn1.findIndex(
      item => item.type === 'user_message_delivered' && item.clientMessageId === 's-1',
    )
    const steeredAssistantIndex = turn1.findIndex(
      item => item.type === 'assistant_message' && item.text === 'steered-ok',
    )
    expect(assistantIndex).toBeGreaterThanOrEqual(0)
    expect(deliveredIndex).toBeGreaterThan(assistantIndex)
    expect(steeredAssistantIndex).toBeGreaterThan(deliveredIndex)
    expect(turn1.at(-1)).toMatchObject({ turnId: 'turn-1', state: 'completed' })

    // 整轮结束后，排队项 q-after 才作为 turn-2 自动出队执行。
    const turn2 = await cursor.until('turn_finished')
    expect(turn2.at(-1)).toMatchObject({ turnId: 'turn-2', state: 'completed' })

    const prompts = paramsOf(await readMessages(context), 'session/prompt')
    expect(prompts.map(p => (p.prompt as Array<{ text: string }>)[0]?.text)).toEqual([
      'hold',
      'steer-done',
      'after-steer',
    ])
  })

  it('挂起审批期间连续 steer：保留审批不取消，仅最终接管请求结束本轮', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'permission' })
    const approval = findEvent(await cursor.until('approval'), 'approval')!

    await adapter.send({ text: 'first-steer', delivery: 'steer', clientMessageId: 's-1' })
    await adapter.send({ text: 'second-steer', delivery: 'steer', clientMessageId: 's-2' })

    // 两次 steer 接管均不取消挂起审批；批准后由最终接管请求收尾 turn-1。
    await adapter.answer(approval.nativeRef, 'once')
    const events = await cursor.until('turn_finished')
    expect(findEvent(events, 'approval_cancelled')).toBeUndefined()
    expect(filterEvents(events, 'user_message_delivered').map(item => item.clientMessageId)).toEqual([
      's-1',
      's-2',
    ])
    expect(events.at(-1)).toMatchObject({ turnId: 'turn-1', state: 'completed' })
  })

  it('queueEdit(op=steer) 将排队项转为插话，先发 user_message_delivered 再移除队列项', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'hold' })
    await cursor.until('text_delta')

    await adapter.send({ text: 'steer-done', delivery: 'queue', clientMessageId: 'q-promote' })
    await cursor.until('queue')

    await adapter.queueEdit!({ clientMessageId: 'q-promote', version: 1, op: 'steer' })
    const events = await cursor.until('turn_finished')
    const deliveredIdx = events.findIndex(
      item => item.type === 'user_message_delivered' && item.clientMessageId === 'q-promote',
    )
    const emptiedIdx = events.findIndex(item => item.type === 'queue' && item.items.length === 0)
    expect(deliveredIdx).toBeGreaterThanOrEqual(0)
    expect(emptiedIdx).toBeGreaterThan(deliveredIdx)
    expect(events.at(-1)).toMatchObject({ turnId: 'turn-1', state: 'completed' })
  })

  it('steer 接管后调用 interrupt 可正常中断最新请求；空闲时 steer 开启新轮次；next 仍被拒绝', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'hold' })
    await cursor.until('text_delta')

    // 用第二个 hold 接管，再执行 interrupt 验证最新世代能被 session/cancel 正常中断。
    await adapter.send({ text: 'hold again', delivery: 'steer', clientMessageId: 's-hold' })
    await cursor.until('user_message_delivered')
    await adapter.interrupt()
    const interrupted = await cursor.until('turn_finished')
    expect(interrupted.at(-1)).toMatchObject({
      turnId: 'turn-1',
      state: 'interrupted',
      reason: 'user_interrupt',
    })

    // 空闲时带 delivery=steer 退化为正常开启新轮次。
    await adapter.send({ text: 'idle-steer', delivery: 'steer', clientMessageId: 's-idle' })
    const idleTurn = await cursor.until('turn_finished')
    expect(idleTurn.at(-1)).toMatchObject({ turnId: 'turn-2', state: 'completed' })

    await expect(adapter.send({ text: 'x', delivery: 'next' })).rejects.toThrow(/does not support delivery next/)
  })

  it('setMode → session/set_mode（auto 不公布）；setModel → session/set_model 并推 catalog', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.setMode('plan')
    expect(findEvent(await cursor.until('catalog'), 'catalog')?.catalog.current).toEqual({ model: 'm-high', mode: 'plan' })
    await expect(adapter.setMode('auto')).rejects.toThrow(/not supported/)
    await expect(adapter.setMode('read-only')).rejects.toThrow(/not supported/)
    await adapter.setModel!({ model: 'm-low' })
    const events = await cursor.until('catalog')
    expect(findEvent(events, 'catalog')?.catalog.current).toEqual({ model: 'm-low', mode: 'plan' })
    expect(await adapter.catalog!()).toMatchObject({ current: { model: 'm-low', mode: 'plan' } })

    const messages = await readMessages(context)
    expect(paramsOf(messages, 'session/set_mode')).toEqual([{ sessionId: 'ses-1', modeId: 'plan' }])
    expect(paramsOf(messages, 'session/set_model')).toEqual([{ sessionId: 'ses-1', modelId: 'm-low' }])
  })

  it('setModel 遇 Unknown model ID / HTTP 400 抖动：有界重试后成功并推送重试提示', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, { adapterOptions: { retryDelaysMs: [5, 10] } })
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.setModel!({ model: 'flaky-2-m-low' })
    const events = await cursor.until('catalog')
    const notices = filterEvents(events, 'notice').filter(event => event.code === 'agy_set_model_retry')
    expect(notices.map(event => event.message)).toEqual([
      expect.stringContaining('正在自动重试 (1/2)'),
      expect.stringContaining('正在自动重试 (2/2)'),
    ])
    expect(notices[0]).toMatchObject({ level: 'info' })
    expect(findEvent(events, 'catalog')?.catalog.current?.model).toBe('flaky-2-m-low')
    const messages = await readMessages(context)
    expect(paramsOf(messages, 'session/set_model')).toHaveLength(3)
  })

  it('setModel 抖动超出重试上限 / 永久性错误：有界失败，不死循环', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, { adapterOptions: { retryDelaysMs: [5, 10] } })
    await eventCursor(adapter).until('catalog')

    await expect(adapter.setModel!({ model: 'bogus-x' })).rejects.toThrow(/Unknown model ID bogus-x/)
    await expect(adapter.setModel!({ model: 'perm-x' })).rejects.toThrow(/Authentication required/)
    const messages = await readMessages(context)
    const calls = paramsOf(messages, 'session/set_model').map(params => params.modelId)
    expect(calls.filter(id => id === 'bogus-x')).toHaveLength(3)
    expect(calls.filter(id => id === 'perm-x')).toHaveLength(1)
    expect(await adapter.catalog!()).toMatchObject({ current: { model: 'm-high' } })
  })

  it('setModel 重试退避期间切换到新模型：立即取消旧切换的后续重试，旧切换以「被取代」失败（上层不记录 model_changed）', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, { adapterOptions: { retryDelaysMs: [200, 200] } })
    await eventCursor(adapter).until('catalog')

    const stale = adapter.setModel!({ model: 'bogus-old' })
    await new Promise(resolve => setTimeout(resolve, 50))
    await adapter.setModel!({ model: 'm-low' })
    await expect(stale).rejects.toThrow(/已被更新的切换取代/)
    const messages = await readMessages(context)
    const calls = paramsOf(messages, 'session/set_model').map(params => params.modelId)
    expect(calls).toEqual(['bogus-old', 'm-low'])
    expect(await adapter.catalog!()).toMatchObject({ current: { model: 'm-low' } })
  })

  it('启动时恢复模型遇抖动：自动重试后恢复成功', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, {
      model: 'flaky-1-flash',
      adapterOptions: { retryDelaysMs: [5, 10] },
    })
    const events = await eventCursor(adapter).until('catalog')
    expect(filterEvents(events, 'notice').map(event => event.code)).toEqual(['agy_set_model_retry'])
    expect(findEvent(events, 'catalog')?.catalog.current?.model).toBe('flaky-1-flash')
  })

  it('⚠ 配额文本：保留为助手消息，error{engine} + notice{agy_quota}；未登录 → error{auth}', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'quota' })
    const quota = await cursor.until('turn_finished')
    expect(findEvent(quota, 'assistant_message')?.text).toContain('Individual quota reached')
    expect(findEvent(quota, 'error')).toMatchObject({ kind: 'engine' })
    expect(findEvent(quota, 'notice')).toMatchObject({ level: 'warn', code: 'agy_quota' })
    expect(quota.at(-1)).toMatchObject({ type: 'turn_finished', state: 'failed' })

    await adapter.send({ text: 'login' })
    const auth = await cursor.until('turn_finished')
    expect(findEvent(auth, 'assistant_message')?.text).toContain('not logged in')
    expect(findEvent(auth, 'error')).toMatchObject({ kind: 'auth' })
    expect(findEvent(auth, 'notice')).toBeUndefined()

    // 普通 ⚠ 以外的文本 + 有 usage 不当作错误。
    await adapter.send({ text: 'plain' })
    const plain = await cursor.until('turn_finished')
    expect(findEvent(plain, 'error')).toBeUndefined()
  })

  it('首个非空白字符为 / 的 prompt 在 / 前插入 U+200B 按纯文本送达', async () => {
    expect(AGY_SLASH_ESCAPE).toBe('​')
    expect(escapeLeadingSlash('/plan x')).toBe('​/plan x')
    expect(escapeLeadingSlash('  \n/compact')).toBe('  \n​/compact')
    expect(escapeLeadingSlash('a /b')).toBe('a /b')
    expect(escapeLeadingSlash('')).toBe('')

    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')
    await adapter.send({ text: ' /plan reply ok' })
    await cursor.until('turn_finished')
    const prompt = paramsOf(await readMessages(context), 'session/prompt')[0]?.prompt
    expect(prompt).toEqual([{ type: 'text', text: ' ​/plan reply ok' }])
  })

  it('available_commands_update 写入 catalog.commands，且显式 command 不转义前导 /', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, {
      runtime: { env: { FAKE_AGY_LOG: context.logPath, FAKE_AGY_COMMANDS: '1' } },
    })
    const cursor = eventCursor(adapter)
    const initial = await cursor.until('catalog')
    const catalog =
      findEvent(initial, 'catalog')?.catalog.commands !== undefined
        ? findEvent(initial, 'catalog')?.catalog
        : findEvent(await cursor.until('catalog'), 'catalog')?.catalog
    expect(catalog?.features).toContain('commands')
    expect(catalog?.commands).toEqual([
      { name: 'plan', description: '先制定计划再执行' },
      { name: 'goal', description: '持续执行直到目标完成', args: '<目标>' },
      { name: 'compact', description: '压缩上下文' },
    ])

    await adapter.send({ text: '', command: { name: 'goal', args: 'fix all tests' } })
    await cursor.until('turn_finished')
    const prompt = paramsOf(await readMessages(context), 'session/prompt')[0]?.prompt
    expect(prompt).toEqual([{ type: 'text', text: '/goal fix all tests' }])
  })

  it('ask_question 转为标准问题卡，不卡在 running，回答后经下一轮 session/prompt 提交', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'ask-q' })
    const events = await cursor.until('turn_finished')
    const question = findEvent(events, 'question')
    expect(question).toEqual({
      type: 'question',
      nativeRef: 'call_ask_1',
      ownerRef: 'ses-1',
      questions: [
        {
          key: 'q1',
          question: '纵轴希望怎么处理？',
          multiSelect: false,
          allowOther: true,
          required: true,
          options: [
            { value: '方案一：聚焦阈值', label: '方案一：聚焦阈值' },
            { value: '方案二：分段压缩', label: '方案二：分段压缩' },
          ],
        },
      ],
    })
    // ask_question 工具卡不应停留在 running，避免触发后台任务误报。
    const toolEvents = filterEvents(events, 'tool_call').filter(item => item.id === 'call_ask_1')
    expect(toolEvents.every(item => item.status === 'succeeded')).toBe(true)

    await adapter.answerQuestion!('call_ask_1', {
      status: 'answered',
      answers: { q1: ['方案一：聚焦阈值'] },
    })
    await cursor.until('turn_finished')
    const prompts = paramsOf(await readMessages(context), 'session/prompt')
    expect(prompts[1]?.prompt).toEqual([{ type: 'text', text: '方案一：聚焦阈值' }])
  })

  it('session/update plan 转为 todo 事件，exit_plan_mode 摘要提取计划标题', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'plan-steps' })
    const events = await cursor.until('turn_finished')
    expect(findEvent(events, 'todo')).toEqual({
      type: 'todo',
      items: [
        { id: 'p1', text: '检查现状', status: 'completed' },
        { text: '实现修复', status: 'in_progress' },
        { text: '运行验证', status: 'pending' },
      ],
    })
    const exitPlanCalls = filterEvents(events, 'tool_call').filter(item => item.id === 'call_plan_1')
    expect(exitPlanCalls.at(-1)).toMatchObject({
      status: 'succeeded',
      summary: '提交执行计划：修复计划',
      kind: 'plan',
    })
  })

  it('⚠ 文本分类：配额优先于登录', () => {
    expect(classifyWarning('⚠ Individual quota reached. Please upgrade your subscription. Resets in 1h.')).toBe('quota')
    expect(classifyWarning('⚠ Please sign in again')).toBe('auth')
    expect(classifyWarning('⚠ something else')).toBe('other')
  })

  it('进程异常退出：先发脱敏 error 再发 exited；close 幂等', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')
    await adapter.send({ text: 'crash' })
    const events = await cursor.until('exited')
    const error = filterEvents(events, 'error').at(-1)
    expect(error?.kind).toBe('engine')
    expect(error?.message).toContain('[REDACTED]')
    expect(error?.message).not.toContain(SECRET)
    expect(events.at(-1)).toEqual({ type: 'exited', code: 3 })
    await adapter.close()
    await adapter.close()
    await expect(adapter.send({ text: 'after' })).rejects.toThrow(/closed/)
  })

  it('close：stdin 结束后进程退出，事件流以 exited 结束', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')
    await adapter.close()
    expect(await cursor.until('exited')).toEqual([{ type: 'exited', code: 0 }])
    await expect(cursor.next()).rejects.toThrow(/ended/)
  })

  it('扩展能力：隔离目录 Skills 扫描、mentions 格式化、mcp status、compact 与 childHistory 分页', async () => {
    const context = await newFakeContext()
    const cfgDir = join(context.dir, 'agy-cfg')
    await mkdir(join(cfgDir, '.agents', 'skills', 'deploy-guide'), { recursive: true })
    await writeFile(
      join(cfgDir, '.agents', 'skills', 'deploy-guide', 'SKILL.md'),
      '---\nname: deploy-guide\ndescription: 部署指南\n---\n\n# Deploy\n',
      'utf8',
    )
    const brainRoot = join(context.dir, 'brain')
    await mkdir(join(brainRoot, 'subconv-1234', '.system_generated', 'logs'), { recursive: true })
    await writeFile(
      join(brainRoot, 'subconv-1234', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({ id: 'u1', role: 'user', text: '分析模块结构', timestamp: '2026-11-26T00:00:00.000Z' }),
        JSON.stringify({ id: 'a1', role: 'assistant', text: '已完成分析', timestamp: '2026-11-26T00:00:02.000Z' }),
      ].join('\n'),
      'utf8',
    )

    const prevBrain = process.env.STARHIVE_AGY_BRAIN_ROOT
    process.env.STARHIVE_AGY_BRAIN_ROOT = brainRoot
    try {
      const adapter = await startAdapter(context, {
        runtime: { configDir: cfgDir },
      })
      const cursor = eventCursor(adapter)
      await cursor.until('catalog')
      const catalog = await adapter.catalog!()
      expect(catalog.skills).toEqual([
        { name: 'deploy-guide', description: '部署指南', source: 'global' },
      ])
      expect(await adapter.mcp!({ op: 'status' })).toEqual([{ name: 'files', state: 'connected' }])

      const child = await adapter.childHistory!({ childRef: 'subconv-1234' })
      expect(child.messages.map(m => ({ role: m.role, text: m.text }))).toEqual([
        { role: 'user', text: '分析模块结构' },
        { role: 'assistant', text: '已完成分析' },
      ])

      await adapter.send({
        text: '请检查',
        mentions: [{ path: 'src/app.ts', startLine: 10, endLine: 20 }],
      })
      await cursor.until('turn_finished')
      await adapter.compact!()
      await cursor.until('turn_finished')

      const messages = await readMessages(context)
      const sessionNew = paramsOf(messages, 'session/new')[0] as Record<string, unknown>
      expect(sessionNew.additionalDirectories).toEqual([
        resolve(cfgDir),
        resolve(process.env.HOME ?? homedir(), CHAT_ATTACHMENT_DIR),
      ])
      const prompts = paramsOf(messages, 'session/prompt') as Array<{ prompt: Array<{ text?: string }> }>
      expect(prompts[0]?.prompt[0]?.text).toContain('@src/app.ts:10-20')
      expect(prompts[1]?.prompt[0]?.text).toBe('/compact')
    } finally {
      if (prevBrain === undefined) delete process.env.STARHIVE_AGY_BRAIN_ROOT
      else process.env.STARHIVE_AGY_BRAIN_ROOT = prevBrain
    }
  })

  it('ACP 返回 -32000 Authentication required 时分类为 auth 错误并给出可操作指引', async () => {
    const context = await newFakeContext()
    const freshErr = await startAdapter(context, {
      runtime: { env: { FAKE_AGY_AUTH_REQUIRED: '1' } },
    }).catch((err: unknown) => err)
    expect(freshErr).toBeInstanceOf(AgyStartError)
    expect((freshErr as AgyStartError).kind).toBe('auth')
    expect((freshErr as AgyStartError).message).toContain('Antigravity')

    const resumeContext = await newFakeContext()
    const resumeErr = await startAdapter(resumeContext, {
      resumeId: 'ses-prev',
      runtime: { env: { FAKE_AGY_LOG: resumeContext.logPath, FAKE_AGY_AUTH_REQUIRED: '1' } },
    }).catch((err: unknown) => err)
    expect(resumeErr).toBeInstanceOf(AgyStartError)
    expect((resumeErr as AgyStartError).kind).toBe('auth')
    const resumeMessages = await readMessages(resumeContext)
    expect(resumeMessages.map(m => m.method)).toEqual(['initialize', 'session/resume'])

    const macHint = formatAgyAuthRequiredError('darwin')
    expect(macHint).toContain('macOS 登录钥匙串')
    expect(macHint).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login')
  })

  it('session/new 使用独立的宽限超时，慢于普通 RPC 超时仍可完成启动；真正超时时附带脱敏 stderr 诊断', async () => {
    // 1. session/new 耗时超过普通 requestTimeoutMs，但仍在 sessionInitTimeoutMs 之内 → 正常成功。
    const slowContext = await newFakeContext()
    const slowAdapter = await startAdapter(slowContext, {
      runtime: {
        env: {
          STARHIVE_SECRET_TEST: SECRET,
          FAKE_AGY_LOG: slowContext.logPath,
          FAKE_AGY_SESSION_NEW_DELAY_MS: '140',
        },
      },
      adapterOptions: { requestTimeoutMs: 60, sessionInitTimeoutMs: 1_000 },
    })
    const slowCursor = eventCursor(slowAdapter)
    const events = await slowCursor.until('catalog')
    expect(events.some(event => event.type === 'engine_session' && event.resumeId === 'ses-1')).toBe(true)

    // 2. session/new 超过 sessionInitTimeoutMs → 抛出超时错误，附带脱敏后的 stderr 尾部。
    const timeoutContext = await newFakeContext()
    const timeoutErr = await startAdapter(timeoutContext, {
      runtime: {
        env: {
          STARHIVE_SECRET_TEST: SECRET,
          FAKE_AGY_LOG: timeoutContext.logPath,
          FAKE_AGY_SESSION_NEW_DELAY_MS: '2000',
          FAKE_AGY_SESSION_NEW_STDERR: 'proxy CONNECT timeout with token=__SECRET__',
        },
      },
      adapterOptions: { requestTimeoutMs: 500, sessionInitTimeoutMs: 120 },
    }).catch((err: unknown) => err)

    expect(timeoutErr).toBeInstanceOf(Error)
    const msg = (timeoutErr as Error).message
    expect(msg).toContain('agy session/new 超时')
    expect(msg).toContain('proxy CONNECT timeout')
    expect(msg).not.toContain(SECRET)
  })

  it('新建会话默认沿用 agy 探活返回的 currentModelId，不静态硬编码模型；显式指定模型时优先采用显式模型', async () => {
    // 1. 新建会话：上游返回 gemini-4-neon-high → 直接沿用，不发多余 session/set_model
    const freshCtx = await newFakeContext()
    const freshAdapter = await startAdapter(freshCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: freshCtx.logPath,
          FAKE_AGY_NEON_CATALOG: '1',
        },
      },
    })
    const freshEvents = await eventCursor(freshAdapter).until('catalog')
    const freshCatalog = findEvent(freshEvents, 'catalog')?.catalog
    expect(freshCatalog?.current).toEqual({ model: 'gemini-4-neon-high', mode: 'default' })
    expect(freshCatalog?.models?.find(m => m.id === 'gemini-4-neon-high')).toMatchObject({
      id: 'gemini-4-neon-high',
      default: true,
    })
    expect(paramsOf(await readMessages(freshCtx), 'session/set_model')).toEqual([])

    // 2. 恢复已有会话（未指定 options.model）：尊重原会话的 currentModelId，不强制重置
    const resumeCtx = await newFakeContext()
    const resumeAdapter = await startAdapter(resumeCtx, {
      resumeId: 'ses-prev',
      runtime: {
        env: {
          FAKE_AGY_LOG: resumeCtx.logPath,
          FAKE_AGY_NEON_CATALOG: '1',
        },
      },
    })
    const resumeEvents = await eventCursor(resumeAdapter).until('catalog')
    expect(findEvent(resumeEvents, 'catalog')?.catalog.current).toEqual({
      model: 'gemini-4-neon-high',
      mode: 'default',
    })
    expect(paramsOf(await readMessages(resumeCtx), 'session/set_model')).toEqual([])

    // 3. 显式指定 options.model：优先采用显式模型
    const explicitCtx = await newFakeContext()
    const explicitAdapter = await startAdapter(explicitCtx, {
      model: 'gemini-4-neon-low',
      runtime: {
        env: {
          FAKE_AGY_LOG: explicitCtx.logPath,
          FAKE_AGY_NEON_CATALOG: '1',
        },
      },
    })
    const explicitEvents = await eventCursor(explicitAdapter).until('catalog')
    expect(findEvent(explicitEvents, 'catalog')?.catalog.current).toEqual({
      model: 'gemini-4-neon-low',
      mode: 'default',
    })
    expect(paramsOf(await readMessages(explicitCtx), 'session/set_model')).toEqual([
      { sessionId: 'ses-1', modelId: 'gemini-4-neon-low' },
    ])

    // 4. session/resume 失败回落新建会话时，同样沿用探活返回的 currentModelId
    const fallbackCtx = await newFakeContext()
    const fallbackAdapter = await startAdapter(fallbackCtx, {
      resumeId: 'gone',
      runtime: {
        env: {
          FAKE_AGY_LOG: fallbackCtx.logPath,
          FAKE_AGY_NEON_CATALOG: '1',
        },
      },
    })
    const fallbackEvents = await eventCursor(fallbackAdapter).until('catalog')
    expect(findEvent(fallbackEvents, 'catalog')?.catalog.current).toEqual({
      model: 'gemini-4-neon-high',
      mode: 'default',
    })
    expect(paramsOf(await readMessages(fallbackCtx), 'session/set_model')).toEqual([])
  })

  it('start() 异步前置阶段被 close() 抢占时，绝不继续 spawn 孤儿子进程', async () => {
    const context = await newFakeContext()
    const marker = join(context.cwd, 'agy-spawned.txt')
    const fakeBin = join(context.cwd, 'fake-agy-preclose.sh')
    await writeFile(fakeBin, `#!/bin/sh\necho spawned > "${marker}"\nsleep 30\n`, 'utf8')
    await chmod(fakeBin, 0o755)

    const adapter = createTrackedAgyAdapter()
    const controller = new AbortController()
    const startPromise = adapter.start({
      chatId: 'agy-preclose',
      cwd: context.cwd,
      mode: 'default',
      runtime: {
        engine: 'agy',
        version: '1.0.0',
        binPath: fakeBin,
        configDir: context.cwd,
        configRev: 1,
        env: {},
      },
      signal: controller.signal,
    })
    await adapter.close()
    await expect(startPromise).rejects.toThrow(/closed|aborted/i)
    await new Promise(resolve => setTimeout(resolve, 60))
    await expect(readFile(marker, 'utf8')).rejects.toThrow()
  })

  it('上游瞬时 404（带 usage 与前置正文）自动续跑恢复，不重放写操作且保留前置正文', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, {
      runtime: {
        env: {
          FAKE_AGY_LOG: context.logPath,
          FAKE_AGY_FAIL_TURNS: '1',
          FAKE_AGY_FAIL_PREFIX: '已完成前半段。',
        },
      },
      adapterOptions: { turnRetryDelaysMs: [10, 20] },
    })
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'work' })
    const events = await cursor.until('turn_finished')
    expect(findEvent(events, 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(filterEvents(events, 'error')).toEqual([])
    expect(filterEvents(events, 'notice').some(n => n.code === 'agy_turn_retry' && n.message.includes('(1/2)'))).toBe(true)
    expect(filterEvents(events, 'assistant_message').map(m => m.text)).toEqual(['已完成前半段。', 'ok'])

    const prompts = paramsOf(await readMessages(context), 'session/prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[0]?.sessionId).toBe('ses-1')
    expect(prompts[1]?.sessionId).toBe('ses-1')
  })

  it('上游瞬时 404 连续超过 2 次续跑仍失败：彻底标 failed、上报 network error 并暂停队列 drain', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, {
      runtime: {
        env: {
          FAKE_AGY_LOG: context.logPath,
          FAKE_AGY_FAIL_TURNS: '5',
        },
      },
      adapterOptions: { turnRetryDelaysMs: [10, 10] },
    })
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'work' })
    await adapter.send({ text: 'queued-after', delivery: 'queue', clientMessageId: 'q-404' })
    const events = await cursor.until('turn_finished')
    expect(findEvent(events, 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(filterEvents(events, 'notice').filter(n => n.code === 'agy_turn_retry')).toHaveLength(2)
    expect(filterEvents(events, 'error').at(-1)).toMatchObject({
      kind: 'network',
      message: expect.stringContaining('NOT_FOUND (code 404)'),
    })
    // 初始 1 次 + 最多 2 次自动续跑 = 共 3 次，且排队消息未被自动 drain
    expect(paramsOf(await readMessages(context), 'session/prompt')).toHaveLength(3)
  })

  it('退避等待期间 interrupt 立即取消自动续跑并结束为 interrupted；不可恢复 mid-quota 绝不续跑', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, {
      runtime: {
        env: {
          FAKE_AGY_LOG: context.logPath,
          FAKE_AGY_FAIL_TURNS: '1',
          FAKE_AGY_FAIL_KIND: 'network',
        },
      },
      adapterOptions: { turnRetryDelaysMs: [5_000, 5_000] },
    })
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'work' })
    await cursor.until('notice')
    await adapter.interrupt()
    const interrupted = await cursor.until('turn_finished')
    expect(findEvent(interrupted, 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })
    expect(paramsOf(await readMessages(context), 'session/prompt')).toHaveLength(1)

    // 不可恢复的带 usage 配额告警：不触发自动续跑，直接 failed + error
    await adapter.send({ text: 'mid-quota' })
    const quotaEvents = await cursor.until('turn_finished')
    expect(findEvent(quotaEvents, 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(filterEvents(quotaEvents, 'notice').some(n => n.code === 'agy_turn_retry')).toBe(false)
    expect(filterEvents(quotaEvents, 'notice').some(n => n.code === 'agy_quota')).toBe(true)
    expect(filterEvents(quotaEvents, 'error').at(-1)?.message).toContain('quota')
  })

  it('退避等待期间 steer 立即取消自动续跑并由用户插话接管本轮', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, {
      runtime: {
        env: {
          FAKE_AGY_LOG: context.logPath,
          FAKE_AGY_FAIL_TURNS: '1',
        },
      },
      adapterOptions: { turnRetryDelaysMs: [5_000, 5_000] },
    })
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'work' })
    await cursor.until('notice')
    await adapter.send({ text: 'user-steer', delivery: 'steer', clientMessageId: 's-1' })
    const events = await cursor.until('turn_finished')
    expect(findEvent(events, 'turn_finished')).toMatchObject({ state: 'completed' })
    const prompts = paramsOf(await readMessages(context), 'session/prompt')
    expect(prompts).toHaveLength(2)
    expect(JSON.stringify(prompts[1]?.prompt)).toContain('user-steer')
  })

  it('JSON-RPC stream idle timeout：零副作用原样重发，有工具活动改发带幂等约束续跑提示词；黑名单/污点/滑窗上限严格拦截', async () => {
    // 1) 零副作用阶段 JSON-RPC stream idle timeout → 原样重发原始 promptBlocks，无 error 事件
    const zeroCtx = await newFakeContext()
    const zeroAdapter = await startAdapter(zeroCtx, {
      runtime: {
        env: { FAKE_AGY_LOG: zeroCtx.logPath, FAKE_AGY_FAIL_TURNS: '1', FAKE_AGY_FAIL_KIND: 'rpc-stream-timeout' },
      },
      adapterOptions: { turnRetryDelaysMs: [10, 20] },
    })
    const zeroCursor = eventCursor(zeroAdapter)
    await zeroCursor.until('catalog')
    await zeroAdapter.send({ text: 'zero-side-effect-task' })
    const zeroEvents = await zeroCursor.until('turn_finished')
    expect(findEvent(zeroEvents, 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(filterEvents(zeroEvents, 'error')).toEqual([])
    expect(filterEvents(zeroEvents, 'notice').filter(n => n.code === 'agy_turn_retry')).toHaveLength(1)
    const zeroPrompts = paramsOf(await readMessages(zeroCtx), 'session/prompt')
    expect(zeroPrompts).toHaveLength(2)
    expect(zeroPrompts[1]?.prompt).toEqual(zeroPrompts[0]?.prompt)

    // 2) 有工具活动阶段 JSON-RPC stream idle timeout → 带幂等约束续跑提示词
    const toolCtx = await newFakeContext()
    const toolAdapter = await startAdapter(toolCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: toolCtx.logPath,
          FAKE_AGY_FAIL_TURNS: '1',
          FAKE_AGY_FAIL_KIND: 'rpc-stream-timeout',
          FAKE_AGY_FAIL_WITH_TOOL: '1',
        },
      },
      adapterOptions: { turnRetryDelaysMs: [10, 20] },
    })
    const toolCursor = eventCursor(toolAdapter)
    await toolCursor.until('catalog')
    await toolAdapter.send({ text: 'tool-side-effect-task' })
    const toolEvents = await toolCursor.until('turn_finished')
    expect(findEvent(toolEvents, 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(filterEvents(toolEvents, 'error')).toEqual([])
    const toolPrompts = paramsOf(await readMessages(toolCtx), 'session/prompt')
    expect(toolPrompts).toHaveLength(2)
    const retryText = JSON.stringify(toolPrompts[1]?.prompt)
    expect(retryText).not.toContain('tool-side-effect-task')
    expect(retryText).toContain('核查')
    expect(retryText).toContain('切勿重复')

    // 3) 外部污点任务（tainted: true）Fail-Closed：0 次重试直接失败
    const taintedCtx = await newFakeContext()
    const taintedAdapter = await startAdapter(taintedCtx, {
      tainted: true,
      runtime: {
        env: { FAKE_AGY_LOG: taintedCtx.logPath, FAKE_AGY_FAIL_TURNS: '1', FAKE_AGY_FAIL_KIND: 'rpc-stream-timeout' },
      },
      adapterOptions: { turnRetryDelaysMs: [10, 20] },
    })
    const taintedCursor = eventCursor(taintedAdapter)
    await taintedCursor.until('catalog')
    await taintedAdapter.send({ text: 'untrusted-work' })
    const taintedEvents = await taintedCursor.until('turn_finished')
    expect(findEvent(taintedEvents, 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(filterEvents(taintedEvents, 'notice').filter(n => n.code === 'agy_turn_retry')).toEqual([])
    expect(paramsOf(await readMessages(taintedCtx), 'session/prompt')).toHaveLength(1)

    // 4) 黑名单错误（401）不重试；会话级滑窗上限耗尽后停止重试
    const authCtx = await newFakeContext()
    const authAdapter = await startAdapter(authCtx, {
      runtime: {
        env: { FAKE_AGY_LOG: authCtx.logPath, FAKE_AGY_FAIL_TURNS: '1', FAKE_AGY_FAIL_KIND: 'rpc-401' },
      },
      adapterOptions: { turnRetryDelaysMs: [10, 20] },
    })
    const authCursor = eventCursor(authAdapter)
    await authCursor.until('catalog')
    await authAdapter.send({ text: 'auth-fail' })
    const authEvents = await authCursor.until('turn_finished')
    expect(findEvent(authEvents, 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(paramsOf(await readMessages(authCtx), 'session/prompt')).toHaveLength(1)

    const budgetCtx = await newFakeContext()
    const budgetAdapter = await startAdapter(budgetCtx, {
      runtime: {
        env: { FAKE_AGY_LOG: budgetCtx.logPath, FAKE_AGY_FAIL_TURNS: '5', FAKE_AGY_FAIL_KIND: 'rpc-stream-timeout' },
      },
      adapterOptions: { turnRetryDelaysMs: [10, 10], turnRetryBudget: { maxSessionRetries: 1 } },
    })
    const budgetCursor = eventCursor(budgetAdapter)
    await budgetCursor.until('catalog')
    await budgetAdapter.send({ text: 'budget-capped' })
    const budgetEvents = await budgetCursor.until('turn_finished')
    expect(findEvent(budgetEvents, 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(filterEvents(budgetEvents, 'notice').filter(n => n.code === 'agy_turn_retry')).toHaveLength(1)
    expect(paramsOf(await readMessages(budgetCtx), 'session/prompt')).toHaveLength(2)
  })

  it('interrupt 超时无响应时强制收尾并回收假死子进程；正常及时响应时不误杀后续轮次', async () => {
    // 1. 假死子进程忽略 session/cancel：超时后强制发出 interrupted + exited
    const hungCtx = await newFakeContext()
    const hungAdapter = await startAdapter(hungCtx, {
      runtime: { env: { FAKE_AGY_LOG: hungCtx.logPath, FAKE_AGY_IGNORE_CANCEL: '1' } },
      adapterOptions: { interruptTimeoutMs: 80 },
    })
    const hungCursor = eventCursor(hungAdapter)
    await hungCursor.until('catalog')

    await hungAdapter.send({ text: 'hold' })
    await hungCursor.until('turn_started')
    await hungAdapter.interrupt()

    const finishedEvents = await hungCursor.until('turn_finished')
    expect(findEvent(finishedEvents, 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })
    const exitedEvents = await hungCursor.until('exited')
    expect(findEvent(exitedEvents, 'exited')).toBeDefined()
    expect(filterEvents([...finishedEvents, ...exitedEvents], 'error')).toHaveLength(0)

    // 2. 正常及时响应 session/cancel：清理定时器，后续轮次不被误杀
    const okCtx = await newFakeContext()
    const okAdapter = await startAdapter(okCtx, {
      runtime: { env: { FAKE_AGY_LOG: okCtx.logPath } },
      adapterOptions: { interruptTimeoutMs: 80 },
    })
    const okCursor = eventCursor(okAdapter)
    await okCursor.until('catalog')

    await okAdapter.send({ text: 'hold' })
    await okCursor.until('turn_started')
    await okAdapter.interrupt()
    const firstTurn = await okCursor.until('turn_finished')
    expect(findEvent(firstTurn, 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })

    // 超过 interruptTimeoutMs 后再发下一轮，引擎仍存活且正常完成
    await new Promise(resolve => setTimeout(resolve, 130))
    await okAdapter.send({ text: 'hello' })
    const secondTurn = await okCursor.until('turn_finished')
    expect(findEvent(secondTurn, 'turn_finished')).toMatchObject({ state: 'completed' })
  })

  it('握手返回空模型目录时不覆盖本机默认模型；未指定 model 冷启动重试期间不硬编码静态模型', async () => {
    clearAcpModelCatalogCache()
    // 1. 第 1 次重试即成功：绝不调用 session/set_model（保留本机默认）
    const firstRetryCtx = await newFakeContext()
    const firstRetryAdapter = await startAdapter(firstRetryCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: firstRetryCtx.logPath,
          FAKE_AGY_EMPTY_MODELS: '1',
          FAKE_AGY_COLD_START_FAILS: '1',
        },
      },
      adapterOptions: { coldStartRetryDelaysMs: [10, 10, 10] },
    })
    const firstCursor = eventCursor(firstRetryAdapter)
    const initEvents = await firstCursor.until('catalog')
    expect(filterEvents(initEvents, 'notice').some(n => n.code === 'agy_model_catalog_empty')).toBe(true)
    expect(paramsOf(await readMessages(firstRetryCtx), 'session/set_model')).toEqual([])

    const originalPrompt = '请检查冷启动后的原始用户指令'
    await firstRetryAdapter.send({ text: originalPrompt })
    const firstTurnEvents = await firstCursor.until('turn_finished')
    expect(findEvent(firstTurnEvents, 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(filterEvents(firstTurnEvents, 'error')).toEqual([])
    expect(filterEvents(firstTurnEvents, 'notice').filter(n => n.code === 'agy_cold_start_model_retry')).toHaveLength(1)
    expect(filterEvents(firstTurnEvents, 'assistant_message').map(m => m.text)).toEqual(['ok'])

    const firstMessages = await readMessages(firstRetryCtx)
    expect(paramsOf(firstMessages, 'session/set_model')).toEqual([])
    const firstPrompts = paramsOf(firstMessages, 'session/prompt')
    expect(firstPrompts).toHaveLength(2)
    for (const p of firstPrompts) {
      expect(p.prompt).toEqual([{ type: 'text', text: originalPrompt }])
    }

    // 2. 第 1 次重试仍失败 → 空目录无静态硬编码模型时继续退避重试直至上游就绪
    clearAcpModelCatalogCache()
    const secondRetryCtx = await newFakeContext()
    const secondRetryAdapter = await startAdapter(secondRetryCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: secondRetryCtx.logPath,
          FAKE_AGY_EMPTY_MODELS: '1',
          FAKE_AGY_COLD_START_FAILS: '2',
        },
      },
      adapterOptions: { coldStartRetryDelaysMs: [10, 10, 10] },
    })
    const secondCursor = eventCursor(secondRetryAdapter)
    await secondCursor.until('catalog')

    await secondRetryAdapter.send({ text: originalPrompt })
    const secondTurnEvents = await secondCursor.until('turn_finished')
    expect(findEvent(secondTurnEvents, 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(filterEvents(secondTurnEvents, 'notice').filter(n => n.code === 'agy_cold_start_model_retry')).toHaveLength(2)
    const secondMessages = await readMessages(secondRetryCtx)
    expect(paramsOf(secondMessages, 'session/set_model')).toEqual([])
  })

  it('占位值 None 过滤、空目录异步 config_option_update 补录、非空目录无默认模型回退 models[0] 与 JSON-RPC 错误形态重试', async () => {
    // 1. 占位值 None 过滤 + 异步 config_option_update 补录 catalog
    const placeholderCtx = await newFakeContext()
    const placeholderAdapter = await startAdapter(placeholderCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: placeholderCtx.logPath,
          FAKE_AGY_EMPTY_MODELS: '1',
          FAKE_AGY_PLACEHOLDER_MODEL: 'None',
          FAKE_AGY_ASYNC_CONFIG_MODEL: 'gemini-4-neon-medium',
        },
      },
    })
    const placeholderCursor = eventCursor(placeholderAdapter)
    const initEvents = await placeholderCursor.until('catalog')
    expect(filterEvents(initEvents, 'notice').some(n => n.code === 'agy_model_catalog_empty')).toBe(true)
    expect(findEvent(initEvents, 'catalog')?.catalog.current).toBeUndefined()
    expect(findEvent(initEvents, 'catalog')?.catalog.models).toEqual([])
    const asyncCatalogEvents = await placeholderCursor.until('catalog')
    expect(findEvent(asyncCatalogEvents, 'catalog')?.catalog.current?.model).toBe('gemini-4-neon-medium')

    // 2. 非空目录不含 DEFAULT_AGY_MODEL 且 currentModelId 为 None（含 resume 场景）→ 初始化回退 models[0].id
    const fallbackCtx = await newFakeContext()
    const fallbackAdapter = await startAdapter(fallbackCtx, {
      resumeId: 'ses-resume-1',
      runtime: {
        env: {
          FAKE_AGY_LOG: fallbackCtx.logPath,
          FAKE_AGY_NO_CURRENT_CATALOG: '1',
        },
      },
    })
    const fallbackCursor = eventCursor(fallbackAdapter)
    await fallbackCursor.until('catalog')
    expect(paramsOf(await readMessages(fallbackCtx), 'session/set_model')).toEqual([
      { sessionId: 'ses-resume-1', modelId: 'm-high' },
    ])
    expect((await fallbackAdapter.catalog?.())?.current?.model).toBe('m-high')

    // 3. JSON-RPC error 形态的 plan model not specified 零副作用下同样触发冷启动重试
    const rpcErrCtx = await newFakeContext()
    const rpcErrAdapter = await startAdapter(rpcErrCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: rpcErrCtx.logPath,
          FAKE_AGY_EMPTY_MODELS: '1',
          FAKE_AGY_COLD_START_FAILS: '1',
          FAKE_AGY_COLD_START_MODE: 'rpc-error',
        },
      },
      adapterOptions: { coldStartRetryDelaysMs: [10, 10] },
    })
    const rpcErrCursor = eventCursor(rpcErrAdapter)
    await rpcErrCursor.until('catalog')
    await rpcErrAdapter.send({ text: 'rpc-error-cold-start' })
    const rpcErrEvents = await rpcErrCursor.until('turn_finished')
    expect(findEvent(rpcErrEvents, 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(filterEvents(rpcErrEvents, 'notice').filter(n => n.code === 'agy_cold_start_model_retry')).toHaveLength(1)
  })

  it('显式指定 model 握手失败时区分降级与无有效模型，并在冷启动重试前同步恢复指定模型', async () => {
    // 1. 空模型目录 + 显式 model 握手 3 次失败（无有效模型），冷启动重试前同步恢复模型成功
    const emptyCtx = await newFakeContext()
    const emptyAdapter = await startAdapter(emptyCtx, {
      model: 'flaky-3-gemini-4-neon-high',
      runtime: {
        env: {
          FAKE_AGY_LOG: emptyCtx.logPath,
          FAKE_AGY_EMPTY_MODELS: '1',
          FAKE_AGY_COLD_START_FAILS: '1',
        },
      },
      adapterOptions: { retryDelaysMs: [5, 5], coldStartRetryDelaysMs: [10, 10] },
    })
    const emptyCursor = eventCursor(emptyAdapter)
    const emptyInit = await emptyCursor.until('catalog')
    expect(
      filterEvents(emptyInit, 'notice').some(
        n => n.code === 'agy_model_restore_failed' && n.message.includes('当前无有效模型'),
      ),
    ).toBe(true)

    await emptyAdapter.send({ text: '显式模型原始请求' })
    const turnEvents = await emptyCursor.until('turn_finished')
    expect(findEvent(turnEvents, 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(paramsOf(await readMessages(emptyCtx), 'session/set_model')).toHaveLength(4)
    expect((await emptyAdapter.catalog?.())?.current?.model).toBe('flaky-3-gemini-4-neon-high')

    // 2. 已有有效 currentModel 时显式 model 握手失败 → 告警明确提示已降级使用当前模型
    const fallbackCtx = await newFakeContext()
    const fallbackAdapter = await startAdapter(fallbackCtx, {
      model: 'bogus-missing',
      runtime: { env: { FAKE_AGY_LOG: fallbackCtx.logPath } },
      adapterOptions: { retryDelaysMs: [5, 5] },
    })
    const fallbackInit = await eventCursor(fallbackAdapter).until('catalog')
    expect(
      filterEvents(fallbackInit, 'notice').some(
        n => n.code === 'agy_model_restore_failed' && n.message.includes('已降级使用当前模型 m-high'),
      ),
    ).toBe(true)
  })

  it('冷启动重试耗尽后清晰报错回 idle；等待期可被 interrupt 立即取消；有工具调用时不触发重发', async () => {
    // 1. 耗尽后清晰报错并回到 idle（后续可正常发送下一轮）
    const exhaustCtx = await newFakeContext()
    const exhaustAdapter = await startAdapter(exhaustCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: exhaustCtx.logPath,
          FAKE_AGY_EMPTY_MODELS: '1',
          FAKE_AGY_COLD_START_FAILS: '3',
        },
      },
      adapterOptions: { coldStartRetryDelaysMs: [10, 10] },
    })
    const exhaustCursor = eventCursor(exhaustAdapter)
    await exhaustCursor.until('catalog')

    await exhaustAdapter.send({ text: 'first-exhaust' })
    const failedEvents = await exhaustCursor.until('turn_finished')
    expect(findEvent(failedEvents, 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(filterEvents(failedEvents, 'notice').filter(n => n.code === 'agy_cold_start_model_retry')).toHaveLength(2)
    expect(filterEvents(failedEvents, 'error').at(-1)).toMatchObject({
      kind: 'engine',
      message: expect.stringContaining('plan model not specified'),
    })
    // 回到 idle 后可继续发下一轮
    await exhaustAdapter.send({ text: 'after-exhaust' })
    const recovered = await exhaustCursor.until('turn_finished')
    expect(findEvent(recovered, 'turn_finished')).toMatchObject({ state: 'completed' })

    // 2. 冷启动退避等待期被 interrupt 立即打断
    const cancelCtx = await newFakeContext()
    const cancelAdapter = await startAdapter(cancelCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: cancelCtx.logPath,
          FAKE_AGY_EMPTY_MODELS: '1',
          FAKE_AGY_COLD_START_FAILS: '1',
        },
      },
      adapterOptions: { coldStartRetryDelaysMs: [5_000, 5_000] },
    })
    const cancelCursor = eventCursor(cancelAdapter)
    await cancelCursor.until('catalog')

    await cancelAdapter.send({ text: 'cancel-during-backoff' })
    await cancelCursor.until('notice')
    await cancelAdapter.interrupt()
    const interrupted = await cancelCursor.until('turn_finished')
    expect(findEvent(interrupted, 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })
    expect(paramsOf(await readMessages(cancelCtx), 'session/prompt')).toHaveLength(1)

    // 3. 已有工具调用（非零副作用）命中 plan model not specified 时绝不重发原始 prompt
    const sideEffectCtx = await newFakeContext()
    const sideEffectAdapter = await startAdapter(sideEffectCtx, {
      runtime: {
        env: {
          FAKE_AGY_LOG: sideEffectCtx.logPath,
          FAKE_AGY_COLD_START_FAILS: '1',
          FAKE_AGY_COLD_START_WITH_TOOL: '1',
        },
      },
      adapterOptions: { coldStartRetryDelaysMs: [10, 10] },
    })
    const sideEffectCursor = eventCursor(sideEffectAdapter)
    await sideEffectCursor.until('catalog')

    await sideEffectAdapter.send({ text: 'with-tool-side-effect' })
    const sideEffectEvents = await sideEffectCursor.until('turn_finished')
    expect(findEvent(sideEffectEvents, 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(filterEvents(sideEffectEvents, 'notice').some(n => n.code === 'agy_cold_start_model_retry')).toBe(false)
    expect(paramsOf(await readMessages(sideEffectCtx), 'session/prompt')).toHaveLength(1)
  })

  it('text_delta/assistant_message/reasoning_delta/question/todo 均经 redactionGuard 脱敏无旁路泄漏', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'leak-events' })
    const events = await cursor.until('turn_finished')

    expect(JSON.stringify(events)).not.toContain(SECRET)
    expect(findEvent(events, 'reasoning_delta')?.text).toBe('think [REDACTED]')
    expect(findEvent(events, 'text_delta')?.text).toBe('reply [REDACTED]')
    expect(findEvent(events, 'assistant_message')?.text).toBe('reply [REDACTED]')
    expect(findEvent(events, 'todo')?.items).toEqual([
      { id: 'p-sec', text: 'rotate [REDACTED]', status: 'in_progress' },
    ])
    const q = findEvent(events, 'question')
    expect(q?.questions[0]?.question).toBe('use [REDACTED]?')
    expect(q?.questions[0]?.options[0]?.label).toBe('opt [REDACTED]')
  })

  it('active===null 收到后台唤醒 session/update 自动开启合成 Wakeup Turn 并完整收尾，且支持 send/interrupt 平滑衔接', async () => {
    // 1. 后台唤醒流式思考 + 顶层工具（耗时超过 wakeupIdleMs）+ 文本分片 → 完整发出 turn_started/text_delta/assistant_message/turn_finished
    const ctx = await newFakeContext()
    const adapter = await startAdapter(ctx, { adapterOptions: { wakeupIdleMs: 60 } })
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'wakeup-stream' })
    const firstTurn = await cursor.until('turn_finished')
    expect(findEvent(firstTurn, 'assistant_message')?.text).toBe('initial-done')

    const wakeTurn = await cursor.until('turn_finished')
    expect(findEvent(wakeTurn, 'turn_started')?.turnId).toMatch(/^turn-\d+$/)
    expect(findEvent(wakeTurn, 'reasoning_delta')?.text).toBe('wake-think')
    expect(filterEvents(wakeTurn, 'tool_call').map(t => `${t.id}:${t.status}`)).toEqual([
      'wake_cmd_1:running',
      'wake_cmd_1:succeeded',
    ])
    expect(filterEvents(wakeTurn, 'text_delta').map(d => d.text).join('')).toBe('wakeup persisted')
    expect(findEvent(wakeTurn, 'assistant_message')?.text).toBe('wakeup persisted')
    expect(findEvent(wakeTurn, 'turn_finished')).toMatchObject({ state: 'completed' })

    // 2. 合成 Wakeup Turn 进行中收到普通 send：先结算已有唤醒文本再启动新 Turn，不报 already has an active turn
    const sendCtx = await newFakeContext()
    const sendAdapter = await startAdapter(sendCtx, { adapterOptions: { wakeupIdleMs: 2_000 } })
    const sendCursor = eventCursor(sendAdapter)
    await sendCursor.until('catalog')

    await sendAdapter.send({ text: 'wakeup-slow' })
    await sendCursor.until('turn_finished')
    await sendCursor.until('text_delta')
    await sendAdapter.send({ text: 'steer-done' })
    const settledWake = await sendCursor.until('turn_finished')
    expect(findEvent(settledWake, 'assistant_message')?.text).toBe('partial-wakeup')
    expect(findEvent(settledWake, 'turn_finished')).toMatchObject({ state: 'completed' })
    const nextTurn = await sendCursor.until('turn_finished')
    expect(findEvent(nextTurn, 'assistant_message')?.text).toBe('steered-ok')
    expect(findEvent(nextTurn, 'turn_finished')).toMatchObject({ state: 'completed' })

    // 3. 合成 Wakeup Turn 进行中收到 interrupt：立即发送 session/cancel 并收尾 interrupted，不超时杀进程
    const intCtx = await newFakeContext()
    const intAdapter = await startAdapter(intCtx, {
      adapterOptions: { wakeupIdleMs: 2_000, interruptTimeoutMs: 500 },
    })
    const intCursor = eventCursor(intAdapter)
    await intCursor.until('catalog')

    await intAdapter.send({ text: 'wakeup-slow' })
    await intCursor.until('turn_finished')
    await intCursor.until('text_delta')
    await intAdapter.interrupt()
    const interrupted = await intCursor.until('turn_finished')
    expect(findEvent(interrupted, 'assistant_message')?.text).toBe('partial-wakeup')
    expect(findEvent(interrupted, 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })
    await vi.waitFor(
      async () => {
        expect((await readMessages(intCtx)).some(m => m.method === 'session/cancel')).toBe(true)
      },
      { timeout: 2_000, interval: 20 },
    )
  })

  it('纳管 run_workflow / swarm / schedule 与超 WaitMsBeforeAsync 后台 run_command，支持 manage_task/swarm kill 与 stopTask 单任务解卡', async () => {
    const ctx = await newFakeContext()
    const adapter = await startAdapter(ctx)
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'bg-primitives' })
    const turn1 = await cursor.until('turn_finished')
    const toolEvents = filterEvents(turn1, 'tool_call')
    const latestById = new Map(toolEvents.map(ev => [ev.id, ev]))

    // 异步原语在 ACP completed 后仍保持 running，且同步工具正常 succeeded
    expect(latestById.get('wf_1')).toMatchObject({ status: 'running', kind: 'workflow' })
    expect(latestById.get('sw_1')).toMatchObject({ status: 'running', kind: 'swarm' })
    expect(latestById.get('sch_1')).toMatchObject({ status: 'running', kind: 'schedule' })
    expect(latestById.get('cmd_bg_1')).toMatchObject({ status: 'running', kind: 'shell' })
    expect(latestById.get('cmd_bg_1')?.output).toContain('running in the background')
    expect(latestById.get('sw_status')).toMatchObject({ status: 'succeeded' })
    expect(latestById.get('cmd_sync_1')).toMatchObject({ status: 'succeeded' })

    // manage_task(kill) 与 swarm(kill) 收敛对应后台任务
    await adapter.send({ text: 'bg-kill' })
    const turn2 = await cursor.until('turn_finished')
    const settledIds = new Map(filterEvents(turn2, 'tool_call').map(ev => [ev.id, ev]))
    expect(settledIds.get('cmd_bg_1')).toMatchObject({ status: 'cancelled' })
    expect(settledIds.get('sw_1')).toMatchObject({ status: 'cancelled' })

    // stopTask 手动停止仍在运行的 run_workflow，对未知 toolId 返回 false 交由 host 兜底
    expect(await adapter.stopTask!({ toolId: 'wf_1' })).toBe(true)
    const stopEv = await cursor.until('tool_call')
    expect(findEvent(stopEv, 'tool_call')).toMatchObject({
      id: 'wf_1',
      status: 'failed',
      output: '后台任务已停止',
    })
    expect(await adapter.stopTask!({ toolId: 'unknown_bg' })).toBe(false)
  })

  it('分级中断超时：慢清理略超第一阶段宽限时重发 session/cancel 并发提示而不强杀进程，清理完成后后续轮次正常', async () => {
    const ctx = await newFakeContext()
    const adapter = await startAdapter(ctx, {
      runtime: { env: { FAKE_AGY_LOG: ctx.logPath, FAKE_AGY_CANCEL_DELAY_MS: '120' } },
      adapterOptions: { interruptTimeoutMs: 50, interruptHardTimeoutMs: 400 },
    })
    const cursor = eventCursor(adapter)
    await cursor.until('catalog')

    await adapter.send({ text: 'hold' })
    await cursor.until('turn_started')
    await adapter.interrupt()

    const interrupted = await cursor.until('turn_finished')
    expect(filterEvents(interrupted, 'notice').some(n => n.code === 'agy_interrupt_waiting')).toBe(true)
    expect(findEvent(interrupted, 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })
    expect(filterEvents(interrupted, 'exited')).toHaveLength(0)
    const cancelCount = (await readMessages(ctx)).filter(m => m.method === 'session/cancel').length
    expect(cancelCount).toBeGreaterThanOrEqual(2)

    // 引擎未被强杀，下一轮正常执行
    await adapter.send({ text: 'hello' })
    const nextTurn = await cursor.until('turn_finished')
    expect(findEvent(nextTurn, 'turn_finished')).toMatchObject({ state: 'completed' })
  })
})
