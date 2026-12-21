import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  chatCompactionEventSchema,
  chatMessageSchema,
  chatModelChangedEventSchema,
  chatQueueEventSchema,
  chatReasoningEndEventSchema,
  chatTodoEventSchema,
  chatToolCallEventSchema,
  chatToolDetailSchema,
  chatUsageEventSchema,
  type ChatMode,
} from '@starhive/protocol'

import { AdapterConfirmError, type AdapterEvent, type EngineRuntime } from '../contracts.js'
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
import path from 'node:path'

const logPath = process.env.FAKE_CLAUDE_LOG
const record = value => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(value) + '\n')
}
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const session = 'sess-fake-1'
const skipContextUsage = process.env.FAKE_CLAUDE_CONTEXT_USAGE === 'none'
const failContextUsage = process.env.FAKE_CLAUDE_CONTEXT_USAGE === 'error'
const failSetModel = process.env.FAKE_CLAUDE_SET_MODEL === 'error'
const capabilities = process.env.FAKE_CLAUDE_CAPABILITIES
  ? JSON.parse(process.env.FAKE_CLAUDE_CAPABILITIES)
  : ['interrupt_cancel_queued_v1']
const mcpStatus = process.env.FAKE_CLAUDE_MCP_STATUS
  ? JSON.parse(process.env.FAKE_CLAUDE_MCP_STATUS)
  : [{ name: 'probe', status: 'connected', tools: [{ name: 'a' }, { name: 'b' }] }]

const initFrame = {
  type: 'system',
  subtype: 'init',
  session_id: session,
  model: 'group/main',
  slash_commands: ['deep-research', 'compact', 'doctor', 'focus', 'review'],
  terminal_slash_commands: ['doctor', 'focus'],
  tools: ['Bash', 'Read', 'Edit', 'Write', 'TodoWrite', 'Task', 'AskUserQuestion'],
  skills: ['dataviz', 'review'],
  agents: ['Explore', 'general-purpose'],
  permissionMode: 'bypassPermissions',
  capabilities,
}

const initializeResponse = {
  commands: [
    { name: 'deep-research', description: '深度调研', argumentHint: '<query>', builtin: true },
    { name: 'compact', description: '压缩上下文', builtin: true },
    { name: 'doctor', description: '终端诊断', builtin: true },
    { name: 'focus', description: '终端焦点', builtin: true },
    { name: 'review', description: '评审改动', builtin: false },
  ],
  agents: [
    { name: 'Explore', description: '探索代码' },
    { name: 'general-purpose', description: '通用任务' },
  ],
}

record({
  kind: 'start',
  argv: process.argv.slice(1),
  configDir: process.env.CLAUDE_CONFIG_DIR || null,
  checkpointEnv: process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING || null,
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

function commandsChangedFlow() {
  send({
    type: 'system',
    subtype: 'commands_changed',
    session_id: session,
    commands: [
      { name: 'new-cmd', description: '新命令', argumentHint: '[arg]', builtin: false },
      { name: 'doctor', description: '终端诊断', builtin: true },
    ],
  })
  result('目录已更新', false)
}

function thinkingFlow() {
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  })
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考一' } },
  })
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考二' } },
  })
  send({
    type: 'stream_event',
    session_id: session,
    event: { type: 'content_block_stop', index: 0 },
  })
  result('思考完成', false)
}

function toolsFlow() {
  send({
    type: 'assistant',
    session_id: session,
    parent_tool_use_id: 'toolu_parent',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_sub',
          name: 'Bash',
          input: { command: 'echo sub', cwd: '/tmp' },
        },
      ],
    },
  })
  send({
    type: 'user',
    session_id: session,
    parent_tool_use_id: 'toolu_parent',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_sub', content: 'sub output\n', is_error: false }],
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
          id: 'toolu_todo',
          name: 'TodoWrite',
          input: {
            todos: [
              { content: '第一步', status: 'completed', activeForm: '做完第一步' },
              { content: '第二步', status: 'in_progress', activeForm: '正在第二步' },
              { content: '第三步', status: 'pending', activeForm: '等待第三步' },
            ],
          },
        },
      ],
    },
  })
  send({
    type: 'user',
    session_id: session,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_todo', content: 'ok', is_error: false }],
    },
  })
  result('工具完成', false)
}

function compactFlow() {
  send({ type: 'sdk_status', status: 'compacting' })
  send({
    type: 'compact_progress',
    event: { type: 'compact_start', hint_text: null },
    session_id: session,
  })
  send({
    type: 'system',
    subtype: 'compact_boundary',
    session_id: session,
    compact_metadata: { trigger: 'manual', pre_tokens: 82000, post_tokens: 12000 },
  })
  result('压缩完成', false)
}

function modelFlow() {
  send({ ...initFrame, model: 'group/flash' })
  result('模型已切换', false)
}

let legacyUsageTurn = 0
function usageFlow() {
  legacyUsageTurn += 1
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '用量完成',
    session_id: session,
    total_cost_usd: Number((0.0123 * legacyUsageTurn).toFixed(4)),
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      output_tokens_details: { thinking_tokens: 2 },
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 4,
    },
  })
}

function usageSubagentSinceLastFlow() {
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '含子代理用量完成',
    session_id: session,
    total_cost_usd: 0.45,
    // 模拟 Claude 主循环 usage 仅包含主代理，遗漏子代理
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 10,
    },
    model_usage_since_last_result: {
      'group/main': {
        inputTokens: 100,
        outputTokens: 20,
        thinkingTokens: 5,
        cacheReadInputTokens: 50,
        cacheCreationInputTokens: 10,
        costUSD: 0.3,
      },
      'claude-haiku-4-5': {
        inputTokens: 400,
        outputTokens: 80,
        cacheReadInputTokens: 200,
        cacheCreationInputTokens: 40,
        costUSD: 0.15,
      },
    },
  })
}

function usageModelCumulativeFlow(step) {
  if (step === 1) {
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '累计首轮',
      session_id: session,
      total_cost_usd: 0.5,
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {
        'group/main': {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0.3,
        },
        'claude-haiku-4-5': {
          inputTokens: 300,
          outputTokens: 50,
          cacheReadInputTokens: 100,
          cacheCreationInputTokens: 0,
          costUSD: 0.2,
        },
      },
    })
    return
  }
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '累计次轮',
    session_id: session,
    total_cost_usd: 0.85,
    usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: {
      'group/main': {
        inputTokens: 150,
        outputTokens: 30,
        cacheReadInputTokens: 20,
        cacheCreationInputTokens: 0,
        costUSD: 0.5,
      },
      'claude-haiku-4-5': {
        inputTokens: 500,
        outputTokens: 90,
        cacheReadInputTokens: 100,
        cacheCreationInputTokens: 0,
        costUSD: 0.35,
      },
    },
  })
}

function askFlow(kind) {
  let questions
  if (kind === 'multi') {
    questions = [
      {
        question: 'Pick many?',
        header: 'Multi',
        options: [{ label: 'X', description: 'first' }, { label: 'Y' }],
        multiSelect: true,
      },
    ]
  } else if (kind === 'invalid') {
    questions = [
      { question: 'Same?', options: [{ label: 'A' }], multiSelect: false },
      { question: 'Same?', options: [{ label: 'B' }], multiSelect: false },
    ]
  } else if (kind === 'comma') {
    questions = [
      { question: 'Pick, one?', options: [{ label: 'A, B' }], multiSelect: false },
    ]
  } else {
    questions = [
      {
        question: 'Pick one?',
        header: 'Pick',
        options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }],
        multiSelect: false,
      },
    ]
  }
  send({
    type: 'control_request',
    request_id: 'req-ask',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: { questions },
      tool_use_id: 'toolu_ask',
      requires_user_interaction: true,
    },
  })
}

function editFlow(tool) {
  const target =
    tool === 'Write'
      ? path.join(process.cwd(), 'write-target.txt')
      : path.join(process.cwd(), 'edit-target.txt')
  requestApproval(
    'req-edit-once',
    tool,
    tool === 'Write'
      ? { file_path: target, content: 'NEW CONTENT' }
      : { file_path: target, old_string: 'OLD', new_string: 'NEW' },
    [],
  )
}

function planFlow(kind) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || '/tmp'
  const planPath = path.join(configDir, 'plans', 'test-plan.md')
  if (kind === 'ok') {
    requestApproval(
      'req-plan',
      'ExitPlanMode',
      { plan: '# 计划正文\n\n1. 步骤 A', planFilePath: planPath },
      [],
      { requires_user_interaction: true },
    )
  } else if (kind === 'bad-path') {
    requestApproval(
      'req-plan',
      'ExitPlanMode',
      { plan: '# 计划正文', planFilePath: '/etc/shadow' },
      [],
      { requires_user_interaction: true },
    )
  } else {
    requestApproval('req-plan', 'ExitPlanMode', {}, [], { requires_user_interaction: true })
  }
}

let queueActive = null
let queueTimer = null
const pendingQueue = []

function emitLifecycle(uuid, state) {
  send({ type: 'command_lifecycle', command_uuid: uuid, state, session_id: session })
}

function finishActive() {
  const uuid = queueActive
  if (uuid === null) return
  queueActive = null
  result('轮次完成', false)
  emitLifecycle(uuid, 'completed')
  startNextQueued()
}

function startNextQueued() {
  if (queueActive !== null || pendingQueue.length === 0) return
  const next = pendingQueue.shift()
  queueActive = next.uuid
  emitLifecycle(next.uuid, 'started')
  queueTimer = setTimeout(finishActive, 40)
}

function queueFlow(frame) {
  const uuid = frame.uuid
  emitLifecycle(uuid, 'queued')
  if (queueActive === null) {
    queueActive = uuid
    emitLifecycle(uuid, 'started')
    queueTimer = setTimeout(finishActive, 150)
    return
  }
  if (frame.priority === 'now') {
    const previous = queueActive
    queueActive = null
    result('被打断', false)
    emitLifecycle(previous, 'cancelled')
    queueActive = uuid
    emitLifecycle(uuid, 'started')
    queueTimer = setTimeout(finishActive, 40)
    return
  }
  pendingQueue.push({ uuid })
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
      send(initFrame)
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: initializeResponse,
        },
      })
    } else if (subtype === 'mcp_status') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: { mcpServers: mcpStatus },
        },
      })
    } else if (subtype === 'get_context_usage') {
      if (skipContextUsage) return
      if (failContextUsage) {
        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: frame.request_id,
            error: 'context usage unavailable',
          },
        })
      } else {
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: { totalTokens: 1234, maxTokens: 200000, model: 'group/main' },
          },
        })
      }
    } else if (subtype === 'interrupt') {
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: {} },
      })
      if (queueActive !== null) {
        const stopped = queueActive
        queueActive = null
        result('已中断', false)
        emitLifecycle(stopped, 'cancelled')
      } else {
        result('已中断', false)
      }
      // V5：手动停止不取消排队项，保留给用户处理。
    } else if (subtype === 'set_permission_mode') {
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: {} },
      })
    } else if (subtype === 'set_model') {
      if (failSetModel) {
        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: frame.request_id,
            error: 'set model failed',
          },
        })
      } else {
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: { model: frame.request.model },
          },
        })
      }
    } else if (subtype === 'cancel_async_message') {
      const uuid = frame.request.message_uuid
      const index = pendingQueue.findIndex(item => item.uuid === uuid)
      if (index >= 0) pendingQueue.splice(index, 1)
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: { cancelled: true, message_uuid: uuid },
        },
      })
      emitLifecycle(uuid, 'cancelled')
    } else if (subtype === 'rewind_files') {
      const uid = frame.request.user_message_id
      if (uid === 'rewind-disabled') {
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: { canRewind: false, error: 'File rewinding is not enabled' },
          },
        })
      } else if (uid === 'rewind-empty') {
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: { canRewind: true, filesChanged: [] },
          },
        })
      } else if (uid === 'rewind-partial') {
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: frame.request.dry_run
              ? { canRewind: true, filesChanged: ['a.ts', 'b.ts'] }
              : { canRewind: true, filesChanged: ['a.ts'], failed: ['b.ts'], error: 'permission denied' },
          },
        })
      } else {
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: { canRewind: true, filesChanged: ['note.txt'] },
          },
        })
      }
    } else if (subtype === 'mcp_toggle') {
      const name = frame.request.serverName || frame.request.name
      const enabled = frame.request.enabled
      for (const item of mcpStatus) {
        if (item.name === name) item.status = enabled ? 'connected' : 'disabled'
      }
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: { mcpServers: mcpStatus },
        },
      })
    } else if (subtype === 'mcp_reconnect') {
      const name = frame.request.serverName || frame.request.name
      for (const item of mcpStatus) {
        if (item.name === name) item.status = 'connected'
      }
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: { mcpServers: mcpStatus },
        },
      })
    }
    return
  }

  if (frame.type === 'control_response') {
    const id = frame.response && frame.response.request_id
    record({ kind: 'control_response', requestId: id, response: frame.response && frame.response.response })
    if (typeof id === 'string' && id === 'req-suppress') result('抑制审批完成', false)
    else if (typeof id === 'string' && id === 'req-ask') result('问题完成', false)
    else if (typeof id === 'string' && id === 'req-edit-once') result('提案完成', false)
    else if (typeof id === 'string' && id === 'req-plan') result('计划审阅完成', false)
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
    else if (queueActive !== null || pendingQueue.length > 0) queueFlow(frame)
    else if (text.includes('PLAN_OK')) planFlow('ok')
    else if (text.includes('PLAN_BAD_PATH')) planFlow('bad-path')
    else if (text.includes('PLAN_EMPTY')) planFlow('empty')
    else if (text.includes('ASKMULTI')) askFlow('multi')
    else if (text.includes('ASKINVALID')) askFlow('invalid')
    else if (text.includes('ASKCOMMA')) askFlow('comma')
    else if (text.includes('ASK')) askFlow('single')
    else if (text.includes('WRITE')) editFlow('Write')
    else if (text.includes('EDIT')) editFlow('Edit')
    else if (text.includes('QUEUE')) queueFlow(frame)
    else if (text.includes('CATALOG')) commandsChangedFlow()
    else if (text.includes('THINKING')) thinkingFlow()
    else if (text.includes('TOOLS')) toolsFlow()
    else if (text.includes('COMPACT') || text.trim().toLowerCase().startsWith('/compact')) compactFlow()
    else if (text.includes('USAGE_SUBAGENT_SINCE_LAST')) usageSubagentSinceLastFlow()
    else if (text.includes('USAGE_MODEL_CUMULATIVE_1')) usageModelCumulativeFlow(1)
    else if (text.includes('USAGE_MODEL_CUMULATIVE_2')) usageModelCumulativeFlow(2)
    else if (text.includes('USAGE')) usageFlow()
    else if (text.includes('MODEL')) modelFlow()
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
  checkpointEnv?: string | null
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
  mcpStatus?: unknown[]
  contextUsage?: 'none' | 'error'
  contextUsageTimeoutMs?: number
  capabilities?: string[]
  setModelError?: boolean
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
      ...(input.mcpStatus !== undefined
        ? { FAKE_CLAUDE_MCP_STATUS: JSON.stringify(input.mcpStatus) }
        : {}),
      ...(input.capabilities !== undefined
        ? { FAKE_CLAUDE_CAPABILITIES: JSON.stringify(input.capabilities) }
        : {}),
      ...(input.setModelError === true ? { FAKE_CLAUDE_SET_MODEL: 'error' } : {}),
      ...(input.contextUsage !== undefined ? { FAKE_CLAUDE_CONTEXT_USAGE: input.contextUsage } : {}),
    },
    ...(input.contextUsageTimeoutMs !== undefined
      ? { contextUsageTimeoutMs: input.contextUsageTimeoutMs }
      : {}),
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

    await harness.adapter.send({ text: '请处理', attachments: [
      { kind: 'selection', path: 'src/app.ts', startLine: 3, endLine: 5, text: 'const value = 1' },
    ] })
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
    await harness.adapter.send({ text: 'APPROVALS', attachments: [] })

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
    // 第二批：Write 现在走提案审阅（kind=edit）。
    expect(approval4).toMatchObject({
      nativeRef: 'req-4',
      kind: 'edit',
      tool: 'Write',
      target: '/tmp/fake/b.ts',
    })
    expect(approval4?.proposal).toMatchObject({ path: '/tmp/fake/b.ts', baseState: 'absent' })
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
    await harness.adapter.send({ text: 'SCOPES', attachments: [] })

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
    await harness.adapter.send({ text: 'SUPPRESS', attachments: [] })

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
      const writeError = await adapter.answer('req-write', 'once').catch(error => error)
      expect(writeError).toBeInstanceOf(AdapterConfirmError)
      expect((writeError as AdapterConfirmError).delivery).toBe('not-sent')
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
      const closedError = await adapter.answer('req-closed', 'once').catch(error => error)
      expect(closedError).toBeInstanceOf(AdapterConfirmError)
      expect((closedError as AdapterConfirmError).delivery).toBe('not-sent')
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

    await harness.adapter.send({ text: 'INTERRUPT', attachments: [] })
    await collectUntil(iterator, event => event.type === 'text_delta')
    // V6/V12：流式输出期间 set_permission_mode 即时生效。
    await harness.adapter.setMode('acceptEdits')
    await waitFor(
      async () => {
        const entries = await readLog(harness)
        return entries.find(
          entry =>
            entry.kind === 'frame' &&
            entry.frame?.['type'] === 'control_request' &&
            (entry.frame?.['request'] as Record<string, unknown> | undefined)?.['subtype'] ===
              'set_permission_mode' &&
            (entry.frame?.['request'] as Record<string, unknown> | undefined)?.['mode'] ===
              'acceptEdits',
        )
      },
      3_000,
      'running set_permission_mode frame',
    )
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
    await harness.adapter.send({ text: 'EXIT', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'exited')

    const errors = byType(events, 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.kind).toBe('engine')
    expect(errors[0]?.message).toContain('[REDACTED]')
    expect(errors[0]?.message).not.toContain(AUTH_SECRET)
    expect(byType(events, 'exited')[0]?.code).toBe(3)
  })

  it('只读 catalog：命令/技能/代理/MCP 与 features，needs-auth 映射为 failed', async () => {
    const harness = await createHarness({
      mcpStatus: [
        { name: 'local', status: 'connected', tools: [{ name: 'a' }, { name: 'b' }] },
        { name: 'cloud', status: 'needs-auth' },
        { name: 'off', status: 'disabled' },
      ],
    })
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    const events = await collectUntil(
      iterator,
      event => event.type === 'catalog' && (event.catalog.mcp?.length ?? 0) === 3,
    )
    const catalog = byType(events, 'catalog').at(-1)?.catalog
    expect(catalog?.features).toEqual([
      'usage',
      'todo',
      'compaction',
      'reasoningEnd',
      'subagents',
      'mcpStatus',
      'skills',
      'question',
      'proposalReview',
      'proposalEdit',
      'planReview',
      'setModel',
      'commands',
      'mentions',
      'queue',
      'interrupt',
      'fork',
      'rewindFiles',
      'compact',
      'mcpControl',
      'childHistory',
      'export',
      'stopTask',
      'queueCancel',
    ])
    const commands = catalog?.commands ?? []
    expect(commands.map(command => command.name)).toEqual(['deep-research', 'compact', 'review'])
    expect(commands.find(command => command.name === 'deep-research')).toMatchObject({
      description: '深度调研',
      args: '<query>',
      source: 'builtin',
    })
    // terminal_slash_commands 里的命令不进入 catalog。
    expect(commands.some(command => command.name === 'doctor' || command.name === 'focus')).toBe(false)
    expect(catalog?.current?.model).toBe('group/main')
    expect((catalog?.skills ?? []).map(skill => skill.name)).toEqual(['dataviz', 'review'])
    expect(catalog?.agents?.[0]).toMatchObject({ name: 'Explore', description: '探索代码' })
    expect(catalog?.mcp).toEqual([
      { name: 'local', state: 'connected', tools: 2 },
      { name: 'cloud', state: 'failed', error: '不支持 OAuth 认证' },
      { name: 'off', state: 'disabled' },
    ])

    // catalog() 直接返回同一份缓存。
    await expect(harness.adapter.catalog?.()).resolves.toMatchObject({
      features: catalog?.features,
      mcp: catalog?.mcp,
    })
  })

  it('目录变化：commands_changed 全量替换并推 catalog', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'CATALOG', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')
    const catalogs = byType(events, 'catalog')
    const latest = catalogs.at(-1)?.catalog
    expect((latest?.commands ?? []).map(command => command.name)).toEqual(['new-cmd'])
    expect(latest?.commands?.[0]).toMatchObject({ description: '新命令', args: '[arg]' })
  })

  it('thinking 块：reasoning_delta 共用 blockId，结束时发 reasoning_end', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'THINKING', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    const deltas = byType(events, 'reasoning_delta')
    expect(deltas.map(delta => delta.text)).toEqual(['思考一', '思考二'])
    const blockId = deltas[0]?.blockId
    expect(blockId).toBeDefined()
    expect(deltas.every(delta => delta.blockId === blockId)).toBe(true)
    const ends = byType(events, 'reasoning_end')
    expect(ends).toHaveLength(1)
    expect(ends[0]?.blockId).toBe(blockId)
    expect(ends[0]?.durationMs).toBeGreaterThanOrEqual(0)
    expect(chatReasoningEndEventSchema.safeParse(ends[0]).success).toBe(true)
  })

  it('tool_call v3：kind/detail/parentId/durationMs 与 TodoWrite 待办', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'TOOLS', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    const toolCalls = byType(events, 'tool_call')
    for (const event of toolCalls) {
      if (event.detail !== undefined) {
        expect(chatToolDetailSchema.safeParse(event.detail).success).toBe(true)
      }
    }
    const subStarted = toolCalls.find(event => event.id === 'toolu_sub' && event.status === 'started')
    expect(subStarted).toMatchObject({
      kind: 'shell',
      detail: { command: 'echo sub', cwd: '/tmp' },
      parentId: 'toolu_parent',
    })
    const subDone = toolCalls.find(event => event.id === 'toolu_sub' && event.status === 'succeeded')
    expect(subDone).toMatchObject({
      kind: 'shell',
      parentId: 'toolu_parent',
      output: 'sub output\n',
    })
    expect(subDone?.durationMs).toBeGreaterThanOrEqual(0)

    const todo = byType(events, 'todo')[0]
    expect(todo?.items).toEqual([
      { text: '第一步', status: 'completed' },
      { text: '第二步', status: 'in_progress' },
      { text: '第三步', status: 'pending' },
    ])
    expect(chatTodoEventSchema.safeParse(todo).success).toBe(true)
  })

  it('usage：单轮用量 + total_cost_usd + get_context_usage 上下文合并', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'USAGE', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    const usage = byType(events, 'usage')[0]
    expect(usage).toMatchObject({
      turn: {
        inputTokens: 10,
        outputTokens: 5,
        thinkingTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        totalTokens: 22,
      },
      context: { usedTokens: 1234, limitTokens: 200000 },
      costUsd: 0.0123,
      model: 'group/main',
    })
    expect(chatUsageEventSchema.safeParse(usage).success).toBe(true)

    const requests = (await readLog(harness))
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'control_request')
      .map(entry => entry.frame?.['request'] as Record<string, unknown>)
    expect(requests.find(request => request['subtype'] === 'get_context_usage')).toMatchObject({
      detail: 'summary',
    })
    expect(requests.some(request => request['subtype'] === 'mcp_status')).toBe(true)
  })

  it('get_context_usage 超时：只发单轮用量，本轮仍正常结束', async () => {
    const harness = await createHarness({ contextUsage: 'none', contextUsageTimeoutMs: 120 })
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'USAGE', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    const usage = byType(events, 'usage')[0]
    expect(usage?.turn).toMatchObject({ inputTokens: 10, outputTokens: 5 })
    expect(usage?.context).toBeUndefined()
    expect(byType(events, 'turn_finished')[0]?.state).toBe('completed')
  })

  it('get_context_usage 报错：降级为单轮用量', async () => {
    const harness = await createHarness({ contextUsage: 'error', contextUsageTimeoutMs: 500 })
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'USAGE', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    const usage = byType(events, 'usage')[0]
    expect(usage?.turn).toMatchObject({ inputTokens: 10, outputTokens: 5 })
    expect(usage?.context).toBeUndefined()
  })

  it('usage（model_usage_since_last_result）：按模型拆分上报含子代理用量，子模型不覆盖主会话 context', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'USAGE_SUBAGENT_SINCE_LAST', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    const usages = byType(events, 'usage')
    expect(usages).toHaveLength(2)
    // 子代理模型排在前面且不带 context
    expect(usages[0]).toEqual({
      type: 'usage',
      model: 'claude-haiku-4-5',
      costUsd: 0.15,
      turn: {
        inputTokens: 400,
        outputTokens: 80,
        cacheReadTokens: 200,
        cacheWriteTokens: 40,
        totalTokens: 720,
      },
    })
    // 主模型排在最后并携带主会话 context（thinkingTokens 已计入 outputTokens，totalTokens 不重复叠加）
    expect(usages[1]).toEqual({
      type: 'usage',
      model: 'group/main',
      costUsd: 0.3,
      context: { usedTokens: 1234, limitTokens: 200000 },
      turn: {
        inputTokens: 100,
        outputTokens: 20,
        thinkingTokens: 5,
        cacheReadTokens: 50,
        cacheWriteTokens: 10,
        totalTokens: 180,
      },
    })
    for (const u of usages) expect(chatUsageEventSchema.safeParse(u).success).toBe(true)
  })

  it('usage（modelUsage 累计回退与 resume 防重复）：跨轮按差值上报子代理，恢复首轮不重复计入历史', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()

    await harness.adapter.send({ text: 'USAGE_MODEL_CUMULATIVE_1', attachments: [] })
    const t1 = await collectUntil(iterator, event => event.type === 'turn_finished')
    const u1 = byType(t1, 'usage')
    expect(u1).toHaveLength(2)
    expect(u1[0]).toMatchObject({ model: 'claude-haiku-4-5', costUsd: 0.2, turn: { totalTokens: 450 } })
    expect(u1[0]?.context).toBeUndefined()
    expect(u1[1]).toMatchObject({ model: 'group/main', costUsd: 0.3, turn: { totalTokens: 120 } })
    expect(u1[1]?.context).toEqual({ usedTokens: 1234, limitTokens: 200000 })

    await harness.adapter.send({ text: 'USAGE_MODEL_CUMULATIVE_2', attachments: [] })
    const t2 = await collectUntil(iterator, event => event.type === 'turn_finished')
    const u2 = byType(t2, 'usage')
    expect(u2).toHaveLength(2)
    expect(u2[0]?.model).toBe('claude-haiku-4-5')
    expect(u2[0]?.turn).toEqual({
      inputTokens: 200,
      outputTokens: 40,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 240,
    })
    expect(u2[0]?.costUsd).toBeCloseTo(0.15, 6)
    expect(u2[1]?.model).toBe('group/main')
    expect(u2[1]?.turn).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      totalTokens: 80,
    })
    expect(u2[1]?.costUsd).toBeCloseTo(0.2, 6)

    // 恢复会话首轮：modelUsage 含历史总量，仅建基线并退回 frame.usage，第二轮再开始按差值计入子代理
    const resumed = await createHarness()
    await startAdapter(resumed, 'default', 'sess-prev')
    const rIter = resumed.adapter.events()[Symbol.asyncIterator]()
    await resumed.adapter.send({ text: 'USAGE_MODEL_CUMULATIVE_1', attachments: [] })
    const rt1 = await collectUntil(rIter, event => event.type === 'turn_finished')
    const ru1 = byType(rt1, 'usage')
    expect(ru1).toHaveLength(1)
    expect(ru1[0]?.turn).toMatchObject({ inputTokens: 100, outputTokens: 20, totalTokens: 120 })
    expect(ru1[0]?.costUsd).toBeUndefined()

    await resumed.adapter.send({ text: 'USAGE_MODEL_CUMULATIVE_2', attachments: [] })
    const rt2 = await collectUntil(rIter, event => event.type === 'turn_finished')
    const ru2 = byType(rt2, 'usage')
    expect(ru2).toHaveLength(2)
    expect(ru2[0]).toMatchObject({ model: 'claude-haiku-4-5', turn: { totalTokens: 240 } })
    expect(ru2[1]).toMatchObject({ model: 'group/main', turn: { totalTokens: 80 } })
  })

  it('usage（老格式 total_cost_usd）：多轮按累计差值上报，不重复累加历史费用', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()

    await harness.adapter.send({ text: 'USAGE', attachments: [] })
    const t1 = await collectUntil(iterator, event => event.type === 'turn_finished')
    await harness.adapter.send({ text: 'USAGE', attachments: [] })
    const t2 = await collectUntil(iterator, event => event.type === 'turn_finished')

    expect(byType(t1, 'usage')[0]?.costUsd).toBeCloseTo(0.0123, 6)
    expect(byType(t2, 'usage')[0]?.costUsd).toBeCloseTo(0.0123, 6)
  })

  it('压缩：sdk_status/compact_progress 开始，compact_boundary 完成并带 trigger/preTokens', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'COMPACT', attachments: [] })
    const events = await collectUntil(iterator, event => event.type === 'turn_finished')

    expect(byType(events, 'compaction')).toEqual([
      { type: 'compaction', phase: 'started', trigger: 'auto' },
      { type: 'compaction', phase: 'completed', trigger: 'manual', preTokens: 82000 },
    ])
    for (const event of byType(events, 'compaction')) {
      expect(chatCompactionEventSchema.safeParse(event).success).toBe(true)
    }
  })

  it('model_changed：system/init 模型信息出现/变化时发出', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await harness.adapter.send({ text: 'MODEL', attachments: [] })
    const events = await collectUntil(
      iterator,
      event => event.type === 'model_changed' && event.model === 'group/flash',
    )
    const models = byType(events, 'model_changed').map(event => event.model)
    expect(models).toContain('group/main')
    expect(models).toContain('group/flash')
    for (const event of byType(events, 'model_changed')) {
      expect(chatModelChangedEventSchema.safeParse(event).success).toBe(true)
    }
  })

  it('catalog：未声明 interrupt_cancel_queued_v1 时不公布 queueCancel', async () => {
    const harness = await createHarness({ capabilities: [] })
    await startAdapter(harness)
    const catalog = await harness.adapter.catalog?.()
    expect(catalog?.features).not.toContain('queueCancel')
    expect(catalog?.features).toContain('queue')
  })

  it('AskUserQuestion：单选/多选回填 answers，问题文本作为原生 key', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    const sessionEvents = await collectUntil(iterator, event => event.type === 'engine_session')
    expect(byType(sessionEvents, 'engine_session')[0]?.resumeId).toBe('sess-fake-1')

    await harness.adapter.send({ text: 'ASK' })
    const asked = await collectUntil(iterator, event => event.type === 'question')
    const question = byType(asked, 'question')[0]
    expect(question?.nativeRef).toBe('req-ask')
    expect(question?.ownerRef).toBe('sess-fake-1')
    expect(question?.questions).toEqual([
      {
        key: 'Pick one?',
        header: 'Pick',
        question: 'Pick one?',
        multiSelect: false,
        allowOther: false,
        required: true,
        options: [
          { value: 'A', label: 'A', description: 'first' },
          { value: 'B', label: 'B', description: 'second' },
        ],
      },
    ])

    await harness.adapter.answerQuestion?.('req-ask', {
      status: 'answered',
      answers: { 'Pick one?': ['A'] },
    })
    await collectUntil(iterator, event => event.type === 'turn_finished')

    const response = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response')
      .find(entry => entry.requestId === 'req-ask')?.response
    expect(response).toMatchObject({ behavior: 'allow' })
    expect(response?.['updatedInput']).toMatchObject({
      questions: [{ question: 'Pick one?' }],
      answers: { 'Pick one?': 'A' },
    })

    await harness.adapter.send({ text: 'ASKMULTI' })
    await collectUntil(iterator, event => event.type === 'question')
    await harness.adapter.answerQuestion?.('req-ask', {
      status: 'answered',
      answers: { 'Pick many?': ['X', 'Y'] },
    })
    await collectUntil(iterator, event => event.type === 'turn_finished')
    const multiResponse = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response')
      .filter(entry => entry.requestId === 'req-ask')
      .at(-1)?.response
    expect(multiResponse?.['updatedInput']).toMatchObject({
      answers: { 'Pick many?': 'X, Y' },
    })
  })

  it('AskUserQuestion：取消回答发 deny，重复问题文本/选项含分隔符直接拒绝并写 notice', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.send({ text: 'ASK' })
    await collectUntil(iterator, event => event.type === 'question')
    await harness.adapter.answerQuestion?.('req-ask', { status: 'cancelled' })
    await collectUntil(iterator, event => event.type === 'turn_finished')
    const cancelled = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response')
      .find(entry => entry.requestId === 'req-ask')?.response
    expect(cancelled).toMatchObject({ behavior: 'deny' })

    for (const text of ['ASKINVALID', 'ASKCOMMA']) {
      await harness.adapter.send({ text })
      const events = await collectUntil(iterator, event => event.type === 'notice')
      expect(byType(events, 'notice')[0]).toMatchObject({
        level: 'warn',
        code: 'question_unsupported',
      })
      expect(byType(events, 'question')).toHaveLength(0)
      await collectUntil(iterator, event => event.type === 'turn_finished')
    }
    const denied = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response')
      .filter(entry => entry.requestId === 'req-ask')
      .at(-1)?.response
    expect(denied).toMatchObject({ behavior: 'deny' })
  })

  it('Edit 提案：生成 baseHash/editable；编辑后接受只改 new_string', async () => {
    const harness = await createHarness()
    const target = join(harness.dir, 'edit-target.txt')
    await writeFile(target, 'OLD\n')
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.send({ text: 'EDIT' })
    const events = await collectUntil(iterator, event => event.type === 'approval')
    const approval = byType(events, 'approval')[0]
    expect(approval).toMatchObject({
      nativeRef: 'req-edit-once',
      kind: 'edit',
      tool: 'Edit',
      choices: ['once', 'session', 'reject'],
    })
    expect(approval?.proposal).toMatchObject({
      path: target,
      tool: 'Edit',
      added: 1,
      removed: 1,
      baseState: 'present',
      editable: true,
      baseHash: createHash('sha256').update('OLD\n').digest('hex'),
    })

    await harness.adapter.answer('req-edit-once', 'once', { editedText: 'EDITED' })
    await collectUntil(iterator, event => event.type === 'turn_finished')
    const response = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response')
      .find(entry => entry.requestId === 'req-edit-once')?.response
    expect(response?.['updatedInput']).toEqual({
      file_path: target,
      old_string: 'OLD',
      new_string: 'EDITED',
    })
  })

  it('Write 提案：编辑后接受只改 content，拒绝批注进入 deny message', async () => {
    const harness = await createHarness()
    const target = join(harness.dir, 'write-target.txt')
    await writeFile(target, 'OLD BASE\n')
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.send({ text: 'WRITE' })
    const events = await collectUntil(iterator, event => event.type === 'approval')
    const approval = byType(events, 'approval')[0]
    expect(approval?.proposal).toMatchObject({
      path: target,
      tool: 'Write',
      baseState: 'present',
      editable: true,
    })
    await harness.adapter.answer('req-edit-once', 'once', { editedText: 'CHANGED' })
    await collectUntil(iterator, event => event.type === 'turn_finished')
    const response = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response')
      .find(entry => entry.requestId === 'req-edit-once')?.response
    expect(response?.['updatedInput']).toEqual({ file_path: target, content: 'CHANGED' })

    await harness.adapter.send({ text: 'WRITE' })
    await collectUntil(iterator, event => event.type === 'approval')
    await harness.adapter.answer('req-edit-once', 'reject', { message: '请改成小写' })
    await collectUntil(iterator, event => event.type === 'turn_finished')
    const denied = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response')
      .filter(entry => entry.requestId === 'req-edit-once')
      .at(-1)?.response
    expect(denied).toMatchObject({ behavior: 'deny', message: '请改成小写' })
  })

  it('repropose：底稿变化后按当前内容重算；Edit 匹配不到 old_string 时返回 null', async () => {
    const harness = await createHarness()
    const target = join(harness.dir, 'edit-target.txt')
    await writeFile(target, 'OLD\nkeep\n')
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.send({ text: 'EDIT' })
    const events = await collectUntil(iterator, event => event.type === 'approval')
    const first = byType(events, 'approval')[0]?.proposal
    expect(first?.baseHash).toBe(createHash('sha256').update('OLD\nkeep\n').digest('hex'))

    await writeFile(target, 'OLD\nkeep\nextra\n')
    const next = await harness.adapter.repropose?.('req-edit-once')
    expect(next).toMatchObject({
      path: target,
      tool: 'Edit',
      baseState: 'present',
      editable: true,
      added: 1,
      removed: 1,
    })
    expect(next?.baseHash).toBe(createHash('sha256').update('OLD\nkeep\nextra\n').digest('hex'))
    expect(next?.baseHash).not.toBe(first?.baseHash)

    await writeFile(target, 'changed\n')
    await expect(harness.adapter.repropose?.('req-edit-once')).resolves.toBeNull()

    await harness.adapter.answer('req-edit-once', 'reject')
    await collectUntil(iterator, event => event.type === 'turn_finished')
  })

  it('setModel：走 set_model 控制请求并刷新 current；失败时抛错不改 current', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.setModel?.({ model: 'group/flash' })
    const frame = (await readLog(harness))
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'control_request')
      .map(entry => entry.frame?.['request'] as Record<string, unknown>)
      .find(request => request['subtype'] === 'set_model')
    expect(frame).toMatchObject({ subtype: 'set_model', model: 'group/flash' })
    await expect(harness.adapter.catalog?.()).resolves.toMatchObject({
      current: { model: 'group/flash' },
    })

    const failing = await createHarness({ setModelError: true })
    await startAdapter(failing)
    await expect(failing.adapter.setModel?.({ model: 'group/flash' })).rejects.toThrow(
      /切换模型失败/,
    )
  })

  it('排队：command_lifecycle 推进 queued→delivered→completed，cancel_async_message 取消单项', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.send({ text: 'QUEUE', clientMessageId: 'm1' })
    await collectUntil(iterator, event => event.type === 'turn_started')
    await harness.adapter.send({
      text: '排队一',
      delivery: 'queue',
      clientMessageId: 'c1',
    })
    await harness.adapter.send({
      text: '排队二',
      delivery: 'queue',
      clientMessageId: 'c2',
    })

    const seen: AdapterEvent[] = []
    const nextUntil = async (predicate: (event: AdapterEvent) => boolean): Promise<void> => {
      for (;;) {
        const result = await withTimeout(iterator.next(), 4_000)
        if (result.done === true) throw new Error(`events ended: ${JSON.stringify(seen)}`)
        seen.push(result.value)
        if (predicate(result.value)) return
      }
    }

    await nextUntil(
      event => event.type === 'queue' && event.items.length === 2,
    )
    const queued = seen.filter(
      (event): event is Extract<AdapterEvent, { type: 'queue' }> => event.type === 'queue',
    ).at(-1)
    expect(queued?.items).toMatchObject([
      { clientMessageId: 'c1', delivery: 'queue', state: 'queued', version: 1, actions: ['cancel'] },
      { clientMessageId: 'c2', delivery: 'queue', state: 'queued', version: 1, actions: ['cancel'] },
    ])

    await harness.adapter.queueEdit?.({ clientMessageId: 'c2', version: 1, op: 'cancel' })
    await nextUntil(
      event =>
        event.type === 'queue' &&
        event.items.some(item => item.clientMessageId === 'c2' && item.state === 'cancelled'),
    )
    await nextUntil(
      event =>
        event.type === 'queue' &&
        event.items.length === 1 &&
        event.items[0]?.clientMessageId === 'c2' &&
        event.items[0]?.state === 'cancelled',
    )

    const queueSnapshots = seen.filter(
      (event): event is Extract<AdapterEvent, { type: 'queue' }> => event.type === 'queue',
    )
    for (const snapshot of queueSnapshots) {
      for (const event of snapshot.items) {
        expect(chatQueueEventSchema.safeParse({ type: 'queue', items: snapshot.items }).success).toBe(true)
        if (event.clientMessageId === 'c2') expect(event.state).not.toBe('delivered')
      }
    }

    const frames = (await readLog(harness))
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'user')
      .map(entry => entry.frame as Record<string, unknown>)
    expect(frames.find(frame => frame['uuid'] === 'c1')).toMatchObject({ priority: 'later' })
    expect(frames.find(frame => frame['uuid'] === 'c2')).toMatchObject({ priority: 'later' })
    const cancelFrame = (await readLog(harness))
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'control_request')
      .map(entry => entry.frame?.['request'] as Record<string, unknown>)
      .find(request => request['subtype'] === 'cancel_async_message')
    expect(cancelFrame).toMatchObject({ message_uuid: 'c2' })
  })

  it('立即发送：delivery=interrupt 用 priority=now，自动结束被替换的轮次', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.send({ text: 'QUEUE', clientMessageId: 'm1' })
    const firstStarted = await collectUntil(iterator, event => event.type === 'turn_started')
    const firstTurn = byType(firstStarted, 'turn_started')[0]?.turnId
    await harness.adapter.send({
      text: '立刻做',
      delivery: 'interrupt',
      clientMessageId: 'm2',
    })

    const seen: AdapterEvent[] = []
    const nextUntil = async (predicate: (event: AdapterEvent) => boolean): Promise<void> => {
      for (;;) {
        const result = await withTimeout(iterator.next(), 4_000)
        if (result.done === true) throw new Error(`events ended: ${JSON.stringify(seen)}`)
        seen.push(result.value)
        if (predicate(result.value)) return
      }
    }
    await nextUntil(
      event =>
        event.type === 'turn_finished' &&
        event.turnId !== firstTurn &&
        byType(seen, 'turn_started').some(started => started.turnId === event.turnId),
    )
    expect(byType(seen, 'turn_finished').some(event => event.turnId === firstTurn)).toBe(true)

    const frame = (await readLog(harness))
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'user')
      .map(entry => entry.frame as Record<string, unknown>)
      .find(item => item['uuid'] === 'm2')
    expect(frame).toMatchObject({ priority: 'now' })

    const interruptRequest = (await readLog(harness))
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'control_request')
      .map(entry => entry.frame?.['request'] as Record<string, unknown>)
      .find(request => request['subtype'] === 'interrupt')
    expect(interruptRequest).toBeUndefined()
  })

  it('命令与 mention：按 /name args 与 @path[#Lx-y] 展开为文本', async () => {
    const harness = await createHarness()
    await startAdapter(harness)
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    await harness.adapter.send({ text: '', command: { name: 'review', args: '--fast' } })
    await collectUntil(iterator, event => event.type === 'turn_finished')
    await harness.adapter.send({
      text: '看这个',
      mentions: [
        { path: 'src/a.ts', startLine: 3, endLine: 5 },
        { path: 'b.ts' },
      ],
    })
    await collectUntil(iterator, event => event.type === 'turn_finished')

    const frames = (await readLog(harness))
      .filter(entry => entry.kind === 'frame' && entry.frame?.['type'] === 'user')
      .map(entry => entry.frame as Record<string, unknown>)
    const textOf = (frame: Record<string, unknown>): string => {
      const message = frame['message'] as Record<string, unknown> | undefined
      const content = message?.['content']
      return Array.isArray(content)
        ? content
            .filter(
              block =>
                typeof block === 'object' && block !== null && !Array.isArray(block) &&
                (block as Record<string, unknown>)['type'] === 'text',
            )
            .map(block => (block as Record<string, unknown>)['text'] as string)
            .join('\n')
        : ''
    }
    expect(textOf(frames[0] as Record<string, unknown>)).toBe('/review --fast')
    expect(textOf(frames[1] as Record<string, unknown>)).toBe(
      '看这个\n\n@src/a.ts#L3-5 @b.ts',
    )
  })

  it('ExitPlanMode：归属到 configDir/plans/ 时发 kind=plan 并支持编辑计划后批准；空输入或非法路径退回普通权限卡', async () => {
    const harness = await createHarness()
    await startAdapter(harness, 'plan')
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    // 1. 合法计划：发 kind=plan，编辑后批准通过 updatedInput.plan 回传
    await harness.adapter.send({ text: 'PLAN_OK' })
    const planEvents = await collectUntil(iterator, event => event.type === 'approval')
    const planApproval = byType(planEvents, 'approval')[0]
    expect(planApproval).toMatchObject({
      nativeRef: 'req-plan',
      kind: 'plan',
      tool: 'ExitPlanMode',
      choices: ['once', 'reject'],
    })
    expect(planApproval?.plan).toMatchObject({
      text: '# 计划正文\n\n1. 步骤 A',
      editable: true,
    })
    await harness.adapter.answer('req-plan', 'once', { editedText: '# 编辑后的计划' })
    await collectUntil(iterator, event => event.type === 'turn_finished')

    const planResp = (await readLog(harness))
      .filter(entry => entry.kind === 'control_response' && entry.requestId === 'req-plan')
      .at(-1)?.response
    expect(planResp).toMatchObject({
      behavior: 'allow',
      updatedInput: {
        plan: '# 编辑后的计划',
      },
    })

    // 2. input:{} 时退回普通 tool 权限卡
    await harness.adapter.send({ text: 'PLAN_EMPTY' })
    const emptyEvents = await collectUntil(iterator, event => event.type === 'approval')
    expect(byType(emptyEvents, 'approval')[0]).toMatchObject({
      nativeRef: 'req-plan',
      kind: 'tool',
      tool: 'ExitPlanMode',
    })
    expect(byType(emptyEvents, 'approval')[0]?.plan).toBeUndefined()
    await harness.adapter.answer('req-plan', 'once')
    await collectUntil(iterator, event => event.type === 'turn_finished')

    // 3. 计划路径不在 configDir/plans/ 下且非本轮写入时退回普通 tool 权限卡
    await harness.adapter.send({ text: 'PLAN_BAD_PATH' })
    const badPathEvents = await collectUntil(iterator, event => event.type === 'approval')
    expect(byType(badPathEvents, 'approval')[0]).toMatchObject({
      nativeRef: 'req-plan',
      kind: 'tool',
      tool: 'ExitPlanMode',
    })
    expect(byType(badPathEvents, 'approval')[0]?.plan).toBeUndefined()
    await harness.adapter.answer('req-plan', 'reject', { message: '路径不合法' })
    await collectUntil(iterator, event => event.type === 'turn_finished')
  })

  it('检查点与会话操作：注入 CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1、rewindFiles、fork 参数与 mcp/compact', async () => {
    const harness = await createHarness()
    await harness.adapter.start({
      chatId: 'abcdefghijkl',
      cwd: harness.dir,
      mode: 'default',
      runtime: harness.runtime,
      forkFrom: { resumeId: 'sess-parent', prevUuid: 'uuid-prev-1' },
      signal: harness.controller.signal,
    })
    const iterator = harness.adapter.events()[Symbol.asyncIterator]()
    await collectUntil(iterator, event => event.type === 'engine_session')

    const startEntry = (await readLog(harness)).find(entry => entry.kind === 'start')
    expect(startEntry?.checkpointEnv).toBe('1')
    expect(startEntry?.argv).toEqual(
      expect.arrayContaining([
        '--resume',
        'sess-parent',
        '--fork-session',
        '--resume-session-at',
        'uuid-prev-1',
      ]),
    )

    // prepareUserAnchor：首条无 prevUuid，第二条带 prevUuid
    const anchor1 = harness.adapter.prepareUserAnchor?.({ text: 'first', clientMessageId: 'u-1' })
    expect(anchor1?.claude).toEqual({ userUuid: 'u-1' })
    const anchor2 = harness.adapter.prepareUserAnchor?.({ text: 'second', clientMessageId: 'u-2' })
    expect(anchor2?.claude).toEqual({ userUuid: 'u-2', prevUuid: 'u-1' })

    // rewindFiles：ok / skipped / partial / failed
    await expect(harness.adapter.rewindFiles?.({ userUuid: 'u-ok' })).resolves.toEqual({
      status: 'ok',
      filesChanged: ['note.txt'],
    })
    await expect(harness.adapter.rewindFiles?.({ userUuid: 'rewind-empty' })).resolves.toEqual({
      status: 'skipped',
      filesChanged: [],
    })
    await expect(harness.adapter.rewindFiles?.({ userUuid: 'rewind-partial' })).resolves.toEqual({
      status: 'partial',
      filesChanged: ['a.ts', 'b.ts'],
      failed: ['b.ts'],
      error: 'permission denied',
    })
    await expect(harness.adapter.rewindFiles?.({ userUuid: 'rewind-disabled' })).resolves.toEqual({
      status: 'failed',
      error: 'File rewinding is not enabled',
    })

    // mcp toggle & reconnect
    const toggled = await harness.adapter.mcp?.({ op: 'toggle', name: 'probe', enabled: false })
    expect(toggled?.[0]?.state).toBe('disabled')
    const reconnected = await harness.adapter.mcp?.({ op: 'reconnect', name: 'probe' })
    expect(reconnected?.[0]?.state).toBe('connected')

    // compact 触发 manual compaction
    await harness.adapter.compact?.()
    const compactEvents = await collectUntil(iterator, event => event.type === 'turn_finished')
    expect(byType(compactEvents, 'compaction')).toContainEqual({
      type: 'compaction',
      phase: 'completed',
      trigger: 'manual',
      preTokens: 82000,
    })
  })
})

// ---------------------------------------------------------------------------
// 子代理：帧来自锁定版本 2.1.330 的实测 stdout（__fixtures__/claude-subagent，已裁剪）
// ---------------------------------------------------------------------------

const SUBAGENT_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'claude-subagent')
const BG = {
  tool: 'toolu_01B3WQEZgTR8KwuRCA3aw6Ru',
  session: '22cc5738-0f84-4891-9947-7f08997a684e',
  agent: 'af29c3813d35081d2',
}
const FG = {
  tool: 'toolu_01U1fMNgKS9VPWSoemm9pKs3',
  session: 'ec4c4e9f-b349-454d-b4ae-7ed629eb5d89',
  agent: 'abc4b8fe0b44b28f8',
}
const STOP = {
  tool: 'toolu_01HapyuAqTcxCCxa73fiwEAr',
  session: 'b9439e92-4e6a-4bf2-9265-1b42f94d8890',
  agent: 'a2a0cfb3093370522',
}

async function loadFrames(name: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(SUBAGENT_FIXTURES, `${name}.frames.jsonl`), 'utf8')
  return text
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

/** 在第一个 result 帧之后切开：前半段是用户轮次，后半段是后台子代理跑完后的帧。 */
function splitAtFirstResult(
  frames: Record<string, unknown>[],
): [Record<string, unknown>[], Record<string, unknown>[]] {
  const index = frames.findIndex(frame => frame['type'] === 'result')
  return [frames.slice(0, index + 1), frames.slice(index + 1)]
}

interface FakeSession {
  fake: FakeChild
  adapter: ReturnType<typeof createClaudeAdapter>
  controller: AbortController
  iterator: AsyncIterator<AdapterEvent>
}

async function startFakeSession(configDir?: string, fake = createFakeChild()): Promise<FakeSession> {
  const adapter = createClaudeAdapter({ env: process.env, spawn: () => fake.child, contextUsageTimeoutMs: 20 })
  const controller = new AbortController()
  await adapter.start({
    chatId: 'abcdefghijkl',
    cwd: process.cwd(),
    mode: 'default',
    runtime: fakeRuntime(configDir ?? join(tmpdir(), 'claude-adapter-missing-config')),
    signal: controller.signal,
  })
  return { fake, adapter, controller, iterator: adapter.events()[Symbol.asyncIterator]() }
}

async function stopFakeSession(session: FakeSession): Promise<void> {
  session.controller.abort()
  await session.adapter.close().catch(() => undefined)
}

function emitAll(fake: FakeChild, frames: Record<string, unknown>[]): void {
  for (const frame of frames) fake.emitFrame(frame)
}

function toolCallsOf(
  events: AdapterEvent[],
  id: string,
): Array<Extract<AdapterEvent, { type: 'tool_call' }>> {
  return byType(events, 'tool_call').filter(event => event.id === id)
}

function interruptFrames(fake: FakeChild): Record<string, unknown>[] {
  return fake.frames.filter(
    frame =>
      frame['type'] === 'control_request' &&
      (frame['request'] as Record<string, unknown> | undefined)?.['subtype'] === 'interrupt',
  )
}

describe('claude adapter：子代理', () => {
  it('后台子代理：启动后卡片保持 running（带 childRef），task_notification 收尾为 succeeded；引擎自发轮次补 turn_started', async () => {
    const session = await startFakeSession()
    try {
      const [turnFrames, laterFrames] = splitAtFirstResult(await loadFrames('bg'))
      await session.adapter.send({ text: 'go', attachments: [] })
      emitAll(session.fake, turnFrames)
      const first = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      const childRef = `${BG.session}:${BG.agent}`

      const launched = toolCallsOf(first, BG.tool)
      expect(launched.map(event => event.status)).toEqual(['started', 'running', 'running'])
      expect(launched[0]?.childRef).toBeUndefined()
      expect(launched[1]).toMatchObject({ name: 'Agent', kind: 'task', childRef })
      expect(launched[1]?.detail).toMatchObject({ description: 'slow count', subagentType: 'general-purpose' })
      // async_launched 的 tool_result 不是结束：没有 succeeded，也不把内部元数据当输出。
      expect(launched[2]).toMatchObject({ status: 'running', childRef })
      expect(launched[2]?.output).toBeUndefined()
      for (const event of launched) {
        expect(chatToolCallEventSchema.safeParse(event).success).toBe(true)
      }
      expect(byType(first, 'turn_started')).toHaveLength(1)
      expect(byType(first, 'turn_finished')[0]?.state).toBe('completed')

      emitAll(session.fake, laterFrames)
      const second = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      const later = toolCallsOf(second, BG.tool)
      // task_progress 节流后刷新父卡摘要。
      expect(
        later.some(event => event.status === 'running' && event.summary.includes('Running Wait 20 seconds')),
      ).toBe(true)
      const done = later.filter(event => event.status !== 'running')
      expect(done).toHaveLength(1)
      expect(done[0]).toMatchObject({ status: 'succeeded', childRef, durationMs: 41179 })
      expect(done[0]?.output).toContain('`hello.txt` has 3 lines')
      expect(done[0]?.summary).toBe('委派子任务 slow count')
      // 后台子代理的内部工具调用挂在父卡下。
      expect(
        byType(second, 'tool_call').some(event => event.parentId === BG.tool && event.name === 'Bash'),
      ).toBe(true)

      // 主会话空闲时 CLI 自发的一轮：补发 turn_started，result(origin task-notification) 正常收尾。
      const starts = byType(second, 'turn_started')
      expect(starts).toHaveLength(1)
      expect(starts[0]?.turnId).not.toBe(byType(first, 'turn_started')[0]?.turnId)
      const startIndex = second.indexOf(starts[0]!)
      const messageIndex = second.findIndex(
        event => event.type === 'assistant_message' && event.text === 'FINISHED 3',
      )
      expect(startIndex).toBeGreaterThanOrEqual(0)
      expect(messageIndex).toBeGreaterThan(startIndex)
      expect(byType(second, 'turn_finished')[0]).toMatchObject({
        turnId: starts[0]?.turnId,
        state: 'completed',
      })
    } finally {
      await stopFakeSession(session)
    }
  })

  it('前台子代理：task_started 起带 childRef，忽略其 task_notification，以 tool_result 为准', async () => {
    const session = await startFakeSession()
    try {
      await session.adapter.send({ text: 'go', attachments: [] })
      emitAll(session.fake, await loadFrames('fg'))
      const events = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      const childRef = `${FG.session}:${FG.agent}`
      const calls = toolCallsOf(events, FG.tool)
      expect(calls[0]?.status).toBe('started')
      expect(calls[1]).toMatchObject({ status: 'running', childRef })
      const finals = calls.filter(event => event.status === 'succeeded' || event.status === 'failed')
      expect(finals).toHaveLength(1)
      expect(calls.at(-1)).toBe(finals[0])
      expect(finals[0]).toMatchObject({ status: 'succeeded', childRef })
      expect(finals[0]?.output).toContain('hello.txt has 3 lines')
      expect(byType(events, 'turn_started')).toHaveLength(1)
      expect(byType(events, 'turn_finished')[0]?.state).toBe('completed')
    } finally {
      await stopFakeSession(session)
    }
  })

  it('stop_task 停止的后台子代理收尾为 failed，并保留 childRef', async () => {
    const session = await startFakeSession()
    try {
      const [turnFrames, laterFrames] = splitAtFirstResult(await loadFrames('stoptask'))
      await session.adapter.send({ text: 'go', attachments: [] })
      emitAll(session.fake, turnFrames)
      await collectUntil(session.iterator, event => event.type === 'turn_finished')
      emitAll(session.fake, laterFrames)
      const events = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      const done = toolCallsOf(events, STOP.tool).filter(event => event.status !== 'running')
      expect(done).toHaveLength(1)
      expect(done[0]).toMatchObject({
        status: 'failed',
        output: '子代理已停止',
        childRef: `${STOP.session}:${STOP.agent}`,
      })
      expect(byType(events, 'turn_started')).toHaveLength(1)
    } finally {
      await stopFakeSession(session)
    }
  })

  it('对账：后台子代理从 background_tasks_changed 消失且没有通知，延迟后按 task_updated 状态收尾', async () => {
    const session = await startFakeSession()
    try {
      const [turnFrames] = splitAtFirstResult(await loadFrames('bg'))
      await session.adapter.send({ text: 'go', attachments: [] })
      emitAll(session.fake, turnFrames)
      await collectUntil(session.iterator, event => event.type === 'turn_finished')
      session.fake.emitFrame({
        type: 'system',
        subtype: 'task_updated',
        task_id: BG.agent,
        patch: { status: 'completed', end_time: 1 },
        session_id: BG.session,
      })
      session.fake.emitFrame({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [],
        session_id: BG.session,
      })
      const events = await collectUntil(
        session.iterator,
        event => event.type === 'tool_call' && event.id === BG.tool,
      )
      expect(toolCallsOf(events, BG.tool)[0]).toMatchObject({
        status: 'succeeded',
        childRef: `${BG.session}:${BG.agent}`,
      })
    } finally {
      await stopFakeSession(session)
    }
  })

  it('空闲时 interrupt 不发原生请求（否则会静默杀掉后台子代理），有活动轮次时照常发', async () => {
    const session = await startFakeSession()
    try {
      const [turnFrames] = splitAtFirstResult(await loadFrames('bg'))
      await session.adapter.send({ text: 'go', attachments: [] })
      emitAll(session.fake, turnFrames)
      await collectUntil(session.iterator, event => event.type === 'turn_finished')

      await session.adapter.interrupt()
      expect(interruptFrames(session.fake)).toHaveLength(0)

      await session.adapter.send({ text: 'again', attachments: [] })
      await session.adapter.interrupt()
      expect(interruptFrames(session.fake)).toHaveLength(1)
    } finally {
      await stopFakeSession(session)
    }
  })

  it('后台子代理仍在运行时 close 先发 interrupt 再关 stdin，进程退出后卡片收尾为 failed', async () => {
    const fake = createFakeChild()
    const stdin = fake.child.stdin as unknown as PassThrough
    stdin.resume()
    let interruptsAtEnd = -1
    Object.assign(fake.child, { exitCode: null })
    stdin.on('finish', () => {
      interruptsAtEnd = interruptFrames(fake).length
      Object.assign(fake.child, { exitCode: 0 })
      setImmediate(() => fake.child.emit('close', 0, null))
    })
    const session = await startFakeSession(undefined, fake)
    try {
      const [turnFrames] = splitAtFirstResult(await loadFrames('bg'))
      await session.adapter.send({ text: 'go', attachments: [] })
      emitAll(fake, turnFrames)
      await collectUntil(session.iterator, event => event.type === 'turn_finished')

      const closing = session.adapter.close()
      const request = await waitFor(() => interruptFrames(fake)[0], 2_000, 'close interrupt')
      fake.emitFrame({
        type: 'control_response',
        response: { subtype: 'success', request_id: request['request_id'], response: {} },
      })
      await closing
      expect(interruptsAtEnd).toBe(1)

      const rest: AdapterEvent[] = []
      for (;;) {
        const next = await withTimeout(session.iterator.next(), 1_000)
        if (next.done === true) break
        rest.push(next.value)
      }
      const done = toolCallsOf(rest, BG.tool)
      expect(done).toHaveLength(1)
      expect(done[0]).toMatchObject({ status: 'failed', childRef: `${BG.session}:${BG.agent}` })
    } finally {
      await stopFakeSession(session)
    }
  })

  it('childHistory：解析转录为纯文本消息（合并同一 message.id、tool_use 一行摘要、丢弃 thinking）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-child-'))
    const subagentsDir = join(dir, 'projects', '-tmp-probe-cwd-bg', BG.session, 'subagents')
    await mkdir(subagentsDir, { recursive: true })
    await mkdir(join(dir, 'projects', '-other-project'), { recursive: true })
    await copyFile(
      join(SUBAGENT_FIXTURES, `agent-${BG.agent}.jsonl`),
      join(subagentsDir, `agent-${BG.agent}.jsonl`),
    )
    const session = await startFakeSession(dir)
    try {
      const result = await session.adapter.childHistory!({ childRef: `${BG.session}:${BG.agent}` })
      expect(result.nextCursor).toBeUndefined()
      for (const message of result.messages) {
        expect(chatMessageSchema.safeParse(message).success).toBe(true)
      }
      expect(result.messages.map(message => message.role)).toEqual([
        'user',
        'assistant',
        'assistant',
        'assistant',
      ])
      expect(result.messages[0]).toMatchObject({
        id: 'fb990687-ee18-4fa9-8e22-4aa9c1e65163',
        at: '2026-11-22T11:18:33.328Z',
      })
      expect(result.messages[0]?.text).toMatch(/^Run the Bash command `sleep 20 && wc -l hello.txt`/)
      expect(result.messages[1]?.text).toBe('[Bash] 运行命令 sleep 20 && wc -l hello.txt')
      expect(result.messages[2]?.text).toBe('[Read] 读取文件 /tmp/probe/cwd-bg/hello.txt')
      // thinking 行与文本行共享 message.id：合并为一条，id 取首行 uuid，只留文本。
      expect(result.messages[3]?.id).toBe('8df4f814-3d6b-4b6d-b0fa-4c28f8f13d8a')
      expect(result.messages[3]?.text).toMatch(/^`hello.txt` has 3 lines/)
      expect(result.messages[3]?.text).not.toContain("I'm checking")
      expect(JSON.stringify(result.messages)).not.toContain('blob text should be skipped')

      // 结构化 events 与主对话对齐：保留思考块、工具调用（含状态/输出/耗时/detail）与最终消息。
      expect(result.events).toBeDefined()
      expect(result.events?.map(e => e.type)).toEqual([
        'message',
        'tool_call',
        'tool_call',
        'reasoning_delta',
        'message',
      ])
      expect(result.events?.[1]).toMatchObject({
        type: 'tool_call',
        name: 'Bash',
        status: 'succeeded',
        kind: 'shell',
        detail: { command: 'sleep 20 && wc -l hello.txt' },
        output: '3 hello.txt',
        durationMs: 20_031,
      })
      expect(result.events?.[2]).toMatchObject({
        type: 'tool_call',
        name: 'Read',
        status: 'succeeded',
        kind: 'read',
        detail: { path: '/tmp/probe/cwd-bg/hello.txt' },
      })
      expect(result.events?.[3]).toMatchObject({
        type: 'reasoning_delta',
      })
      expect((result.events?.[3] as { text?: string }).text).toContain("I'm checking")
      expect(result.events?.[4]).toMatchObject({
        type: 'message',
        message: { role: 'assistant', at: '2026-11-22T11:19:13.825Z' },
      })
    } finally {
      await stopFakeSession(session)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('childHistory：按 50 条分页（数字偏移游标），拒绝不安全或不存在的 childRef', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-child-'))
    const agentId = 'a0123456789abcdef'
    const subagentsDir = join(dir, 'projects', '-slug', BG.session, 'subagents')
    await mkdir(subagentsDir, { recursive: true })
    const lines: unknown[] = [
      {
        type: 'user',
        uuid: 'u-0',
        timestamp: '2026-11-22T10:00:00.000Z',
        message: { role: 'user', content: '任务' },
      },
    ]
    for (let index = 1; index <= 60; index += 1) {
      lines.push({
        type: 'assistant',
        uuid: `a-${index}`,
        timestamp: '2026-11-22T10:00:01.000Z',
        message: { id: `msg_${index}`, role: 'assistant', content: [{ type: 'text', text: `第 ${index} 步` }] },
      })
      lines.push({
        type: 'user',
        uuid: `r-${index}`,
        timestamp: '2026-11-22T10:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${index}`, content: 'ok' }] },
      })
    }
    await writeFile(
      join(subagentsDir, `agent-${agentId}.jsonl`),
      `${lines.map(line => JSON.stringify(line)).join('\n')}\nnot json\n`,
    )
    const session = await startFakeSession(dir)
    try {
      const childRef = `${BG.session}:${agentId}`
      const page1 = await session.adapter.childHistory!({ childRef })
      expect(page1.messages).toHaveLength(50)
      expect(page1.nextCursor).toBe('50')
      expect(page1.messages[0]).toMatchObject({ role: 'user', text: '任务' })
      const page2 = await session.adapter.childHistory!({ childRef, cursor: page1.nextCursor! })
      expect(page2.messages).toHaveLength(11)
      expect(page2.nextCursor).toBeUndefined()
      expect(page2.messages.at(-1)?.text).toBe('第 60 步')

      for (const bad of [
        '../../etc/passwd',
        `${BG.session}:../../../x`,
        `${BG.session}:a0123456789abcdef/../x`,
        `../${BG.session.slice(3)}:${agentId}`,
        BG.session,
      ]) {
        await expect(session.adapter.childHistory!({ childRef: bad })).rejects.toThrow(/无效的子会话引用/)
      }
      await expect(
        session.adapter.childHistory!({ childRef: `${BG.session}:afedcba9876543210` }),
      ).rejects.toThrow(/子会话记录不存在/)
    } finally {
      await stopFakeSession(session)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('childHistory：跳过纯空白文本块并按原始块顺序输出交错的文本与工具事件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-child-order-'))
    const agentId = 'a1122334455667788'
    const subagentsDir = join(dir, 'projects', '-slug', BG.session, 'subagents')
    await mkdir(subagentsDir, { recursive: true })
    const lines: unknown[] = [
      {
        type: 'user',
        uuid: 'u-0',
        timestamp: '2026-11-26T10:00:00.000Z',
        message: { role: 'user', content: '检查并修复' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        timestamp: '2026-11-26T10:00:01.000Z',
        message: {
          id: 'msg_interleaved',
          role: 'assistant',
          content: [
            { type: 'text', text: '  \n\n  ' },
            { type: 'text', text: '先读取目标文件' },
            { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/repo/a.ts' } },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-2',
        timestamp: '2026-11-26T10:00:02.000Z',
        message: {
          id: 'msg_interleaved',
          role: 'assistant',
          content: [{ type: 'text', text: '\n\n' }],
        },
      },
      {
        type: 'user',
        uuid: 'u-1',
        timestamp: '2026-11-26T10:00:03.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-3',
        timestamp: '2026-11-26T10:00:04.000Z',
        message: {
          id: 'msg_done',
          role: 'assistant',
          content: [{ type: 'text', text: '检查完成' }],
        },
      },
    ]
    await writeFile(
      join(subagentsDir, `agent-${agentId}.jsonl`),
      `${lines.map(line => JSON.stringify(line)).join('\n')}\n`,
    )
    const session = await startFakeSession(dir)
    try {
      const result = await session.adapter.childHistory!({ childRef: `${BG.session}:${agentId}` })
      expect(result.events?.map(e => e.type)).toEqual(['message', 'message', 'tool_call', 'message'])
      expect(result.events?.[1]).toMatchObject({
        type: 'message',
        message: { role: 'assistant', text: '先读取目标文件' },
      })
      expect(result.events?.[2]).toMatchObject({
        type: 'tool_call',
        id: 'tu-1',
        status: 'succeeded',
      })
      expect(result.events?.[3]).toMatchObject({
        type: 'message',
        message: { role: 'assistant', text: '检查完成' },
      })
    } finally {
      await stopFakeSession(session)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('后台 Bash 任务（local_bash）：tool_result 后保持 running 且不设 childRef，task_notification 回填 output_file 尾部并收尾', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-bg-bash-'))
    const outputFile = join(dir, 'task-bg1.output')
    await writeFile(outputFile, 'building...\nALL TESTS PASSED\n', 'utf8')
    const session = await startFakeSession()
    try {
      const toolId = 'toolu_bg_bash_1'
      const taskId = 'b98765432'
      await session.adapter.send({ text: 'run build in background', attachments: [] })
      emitAll(session.fake, [
        { type: 'system', subtype: 'init', session_id: BG.session, model: 'group/main' },
        {
          type: 'assistant',
          session_id: BG.session,
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: toolId,
                name: 'Bash',
                input: { command: 'pnpm test', run_in_background: true },
              },
            ],
          },
        },
        {
          type: 'system',
          subtype: 'background_tasks_changed',
          session_id: BG.session,
          tasks: [{ task_id: taskId, task_type: 'local_bash', description: 'pnpm test' }],
        },
        {
          type: 'system',
          subtype: 'task_started',
          session_id: BG.session,
          task_id: taskId,
          tool_use_id: toolId,
          task_type: 'local_bash',
          is_backgrounded: true,
          description: 'pnpm test',
          output_file: outputFile,
        },
        {
          type: 'user',
          session_id: BG.session,
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: toolId,
                content: 'Command running in background with ID: b98765432',
              },
            ],
          },
          tool_use_result: {
            backgroundTaskId: taskId,
            outputFile,
          },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'started',
          session_id: BG.session,
        },
      ])
      const turnEvents = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      const bashEvents = toolCallsOf(turnEvents, toolId)
      expect(bashEvents.length).toBeGreaterThanOrEqual(2)
      // 启动阶段不得被 tool_result 提前标记为 succeeded，也不得绑定 childRef。
      expect(bashEvents.every(event => event.status === 'started' || event.status === 'running')).toBe(true)
      expect(bashEvents.every(event => event.childRef === undefined)).toBe(true)
      expect(bashEvents.at(-1)).toMatchObject({ name: 'Bash', kind: 'shell', status: 'running' })

      session.fake.emitFrame({
        type: 'system',
        subtype: 'task_notification',
        session_id: BG.session,
        task_id: taskId,
        tool_use_id: toolId,
        status: 'completed',
        output_file: outputFile,
        summary: 'pnpm test completed',
        usage: { duration_ms: 8200 },
      })
      const doneEvents = await collectUntil(
        session.iterator,
        event => event.type === 'tool_call' && event.id === toolId && event.status === 'succeeded',
      )
      const done = toolCallsOf(doneEvents, toolId).at(-1)
      expect(done).toMatchObject({
        name: 'Bash',
        kind: 'shell',
        status: 'succeeded',
        durationMs: 8200,
      })
      expect(done?.childRef).toBeUndefined()
      expect(done?.output).toContain('ALL TESTS PASSED')
    } finally {
      await stopFakeSession(session)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('前台 Bash 中途通过 task_updated(is_backgrounded: true) 转入后台，并在列表消失后对账收尾', async () => {
    const session = await startFakeSession()
    try {
      const toolId = 'toolu_promote_bash'
      const taskId = 'b11223344'
      await session.adapter.send({ text: 'slow cmd', attachments: [] })
      emitAll(session.fake, [
        { type: 'system', subtype: 'init', session_id: BG.session, model: 'group/main' },
        {
          type: 'assistant',
          session_id: BG.session,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'sleep 60' } }],
          },
        },
        {
          type: 'system',
          subtype: 'task_started',
          session_id: BG.session,
          task_id: taskId,
          tool_use_id: toolId,
          task_type: 'local_bash',
          is_backgrounded: false,
          description: 'sleep 60',
        },
        {
          type: 'system',
          subtype: 'task_updated',
          session_id: BG.session,
          task_id: taskId,
          patch: { is_backgrounded: true },
        },
        {
          type: 'system',
          subtype: 'background_tasks_changed',
          session_id: BG.session,
          tasks: [{ task_id: taskId, task_type: 'local_bash', description: 'sleep 60' }],
        },
        {
          type: 'user',
          session_id: BG.session,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: toolId, content: 'moved to background' }],
          },
          tool_use_result: { backgroundTaskId: taskId },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'moved',
          session_id: BG.session,
        },
      ])
      const turnEvents = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      expect(toolCallsOf(turnEvents, toolId).at(-1)?.status).toBe('running')

      session.fake.emitFrame({
        type: 'system',
        subtype: 'task_updated',
        session_id: BG.session,
        task_id: taskId,
        patch: { status: 'killed' },
      })
      session.fake.emitFrame({
        type: 'system',
        subtype: 'background_tasks_changed',
        session_id: BG.session,
        tasks: [],
      })
      const reconciled = await collectUntil(
        session.iterator,
        event => event.type === 'tool_call' && event.id === toolId && event.status === 'failed',
      )
      expect(toolCallsOf(reconciled, toolId).at(-1)).toMatchObject({
        status: 'failed',
        output: '后台任务已停止',
      })
    } finally {
      await stopFakeSession(session)
    }
  })

  it('监听 system/session_title_changed 发射去重 title，且不再重复请求 generate_session_title', async () => {
    const session = await startFakeSession()
    try {
      await session.adapter.send({ text: '帮我排查网关超时问题', attachments: [] })
      emitAll(session.fake, [
        { type: 'system', subtype: 'init', session_id: BG.session, model: 'group/main' },
        { type: 'system', subtype: 'session_title_changed', session_id: BG.session, title: '排查网关超时问题' },
        { type: 'system', subtype: 'session_title_changed', session_id: BG.session, title: '排查网关超时问题' },
        { type: 'result', subtype: 'success', is_error: false, result: '已定位', session_id: BG.session },
      ])
      const events = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      expect(events.filter(event => event.type === 'title')).toEqual([
        { type: 'title', title: '排查网关超时问题' },
      ])
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(
        session.fake.frames.some(
          frame =>
            frame['type'] === 'control_request' &&
            (frame['request'] as Record<string, unknown> | undefined)?.['subtype'] ===
              'generate_session_title',
        ),
      ).toBe(false)
    } finally {
      await stopFakeSession(session)
    }
  })

  it('首轮完成未收到原生标题时，异步调用 generate_session_title 控制请求并发射 title', async () => {
    const session = await startFakeSession()
    try {
      await session.adapter.send({ text: '重构配置渲染管线并补充单测', attachments: [] })
      emitAll(session.fake, [
        { type: 'system', subtype: 'init', session_id: BG.session, model: 'group/main' },
        { type: 'result', subtype: 'success', is_error: false, result: '已完成', session_id: BG.session },
      ])
      await collectUntil(session.iterator, event => event.type === 'turn_finished')

      // 找到适配器发出的 generate_session_title 控制请求并回传标题
      const deadline = Date.now() + 2_000
      let genReq: Record<string, unknown> | undefined
      while (Date.now() < deadline && genReq === undefined) {
        genReq = session.fake.frames.find(
          frame =>
            frame['type'] === 'control_request' &&
            (frame['request'] as Record<string, unknown> | undefined)?.['subtype'] ===
              'generate_session_title',
        )
        if (genReq === undefined) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(genReq).toBeDefined()
      expect((genReq?.['request'] as Record<string, unknown>)?.['persist']).toBe(true)

      session.fake.emitFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: genReq?.['request_id'],
          response: { title: '重构配置渲染管线' },
        },
      })
      const titleEvents = await collectUntil(session.iterator, event => event.type === 'title')
      expect(titleEvents.filter(event => event.type === 'title')).toEqual([
        { type: 'title', title: '重构配置渲染管线' },
      ])
    } finally {
      await stopFakeSession(session)
    }
  })

  it('stopTask 发送 stop_task 控制请求停止运行中的后台子代理与后台命令，且 close() 自动发送 stop_task 回收', async () => {
    const session = await startFakeSession()
    try {
      const [turnFrames] = splitAtFirstResult(await loadFrames('bg'))
      await session.adapter.send({ text: 'go', attachments: [] })
      emitAll(session.fake, turnFrames)
      await collectUntil(session.iterator, event => event.type === 'turn_finished')

      // 手动调用 stopTask → 发送 subtype: stop_task, task_id: BG.agent
      const stopPromise = session.adapter.stopTask?.({ toolId: BG.tool })
      expect(stopPromise).toBeDefined()
      let stopReq: Record<string, unknown> | undefined
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && stopReq === undefined) {
        stopReq = session.fake.frames.find(
          frame =>
            frame['type'] === 'control_request' &&
            (frame['request'] as Record<string, unknown> | undefined)?.['subtype'] === 'stop_task',
        )
        if (stopReq === undefined) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(stopReq).toBeDefined()
      expect((stopReq?.['request'] as Record<string, unknown>)?.['task_id']).toBe(BG.agent)
      session.fake.emitFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: stopReq?.['request_id'],
          response: {},
        },
      })
      expect(await stopPromise).toBe(true)

      // 再模拟一个运行中的后台命令，在 close() 时应自动发出 stop_task 回收
      ;(session.fake.child as { exitCode: number | null }).exitCode = null
      const bgBashTaskId = 'b1122334455667788'
      session.fake.emitFrame({
        type: 'system',
        subtype: 'task_started',
        task_id: bgBashTaskId,
        tool_use_id: 'toolu_bg_bash',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'sleep 60',
        session_id: BG.session,
      })
      await collectUntil(
        session.iterator,
        event => event.type === 'tool_call' && event.id === 'toolu_bg_bash' && event.status === 'running',
      )
      const closePromise = session.adapter.close()
      let closeStopReq: Record<string, unknown> | undefined
      const closeDeadline = Date.now() + 2_000
      while (Date.now() < closeDeadline && closeStopReq === undefined) {
        closeStopReq = session.fake.frames.find(
          frame =>
            frame['type'] === 'control_request' &&
            (frame['request'] as Record<string, unknown> | undefined)?.['subtype'] === 'stop_task' &&
            (frame['request'] as Record<string, unknown> | undefined)?.['task_id'] === bgBashTaskId,
        )
        if (closeStopReq === undefined) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(closeStopReq).toBeDefined()
      session.fake.emitFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: closeStopReq?.['request_id'],
          response: {},
        },
      })
      ;(session.fake.child as { exitCode: number | null }).exitCode = 0
      session.fake.child.emit('close', 0, null)
      await closePromise
    } finally {
      await stopFakeSession(session)
    }
  })

  it('Turn 1 等待 fetchContextUsage 期间收到 Turn 2 的 command_lifecycle: started 时按序串行，不清空 Turn 2 的 activeTurn', async () => {
    const fake = createFakeChild()
    const adapter = createClaudeAdapter({ env: process.env, spawn: () => fake.child, contextUsageTimeoutMs: 250 })
    const controller = new AbortController()
    await adapter.start({
      chatId: 'abcdefghijkl',
      cwd: process.cwd(),
      mode: 'default',
      runtime: fakeRuntime(join(tmpdir(), 'claude-adapter-missing-config')),
      signal: controller.signal,
    })
    const session: FakeSession = { fake, adapter, controller, iterator: adapter.events()[Symbol.asyncIterator]() }
    try {
      await session.adapter.send({ text: 'turn 1', attachments: [], clientMessageId: 'cm-1' })
      session.fake.emitFrame({
        type: 'system',
        subtype: 'init',
        session_id: BG.session,
        model: 'group/main',
      })
      // Turn 1 发送期间排队 Turn 2
      await session.adapter.send({
        text: 'turn 2',
        attachments: [],
        delivery: 'queue',
        clientMessageId: 'cm-2',
      })
      const turn2Frame = session.fake.frames.find(
        frame =>
          frame['type'] === 'user' &&
          typeof frame['uuid'] === 'string' &&
          JSON.stringify(frame['message']).includes('turn 2'),
      )
      const turn2Uuid = turn2Frame?.['uuid'] as string
      expect(turn2Uuid).toBeTruthy()

      // Turn 1 result 到达（触发异步 get_context_usage），紧接着在 control_response 返回前
      // 同步收到 Turn 2 的 command_lifecycle: started 与 stream_event！
      session.fake.emitFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'reply-1',
        session_id: BG.session,
      })
      session.fake.emitFrame({
        type: 'command_lifecycle',
        command_uuid: turn2Uuid,
        state: 'started',
      })
      session.fake.emitFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'reply-2-chunk' },
        },
      })

      // 等待 get_context_usage 请求发出并回复
      let ctxReq: Record<string, unknown> | undefined
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && ctxReq === undefined) {
        ctxReq = session.fake.frames.find(
          frame =>
            frame['type'] === 'control_request' &&
            (frame['request'] as Record<string, unknown> | undefined)?.['subtype'] ===
              'get_context_usage',
        )
        if (ctxReq === undefined) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(ctxReq).toBeDefined()
      session.fake.emitFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: ctxReq?.['request_id'],
          response: { model: 'group/main', totalTokens: 120, maxTokens: 200_000 },
        },
      })

      const collected = await collectUntil(
        session.iterator,
        event => event.type === 'text_delta' && event.text === 'reply-2-chunk',
      )
      // 事件顺序必须是：Turn 1 turn_finished → Turn 2 turn_started → Turn 2 text_delta，且无重复 turn_finished
      const t1FinishIdx = collected.findIndex(e => e.type === 'turn_finished')
      const t2StartIdx = collected.findIndex((e, idx) => idx > t1FinishIdx && e.type === 'turn_started')
      const t2DeltaIdx = collected.findIndex(
        e => e.type === 'text_delta' && e.text === 'reply-2-chunk',
      )
      expect(t1FinishIdx).toBeGreaterThanOrEqual(0)
      expect(t2StartIdx).toBeGreaterThan(t1FinishIdx)
      expect(t2DeltaIdx).toBeGreaterThan(t2StartIdx)
      expect(collected.filter(e => e.type === 'turn_finished')).toHaveLength(1)

      // Turn 2 的 activeTurn 仍然有效，interrupt() 仍能发出中断控制请求
      await session.adapter.interrupt()
      expect(
        session.fake.frames.some(
          frame =>
            frame['type'] === 'control_request' &&
            (frame['request'] as Record<string, unknown> | undefined)?.['subtype'] === 'interrupt',
        ),
      ).toBe(true)
    } finally {
      await stopFakeSession(session)
    }
  })

  it('child.stdin 发生 EPIPE 错误时不抛出未捕获异常，且 tool_call 输出中的密钥/代理密码会被自动脱敏', async () => {
    const fake = createFakeChild()
    const adapter = createClaudeAdapter({ env: process.env, spawn: () => fake.child, contextUsageTimeoutMs: 20 })
    const controller = new AbortController()
    await adapter.start({
      chatId: 'abcdefghijkl',
      cwd: process.cwd(),
      mode: 'default',
      runtime: {
        ...fakeRuntime(join(tmpdir(), 'claude-adapter-missing-config')),
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-secret-key-999',
          HTTPS_PROXY: 'http://user:ClaudeProxyPass88@proxy.local:8080',
        },
      },
      signal: controller.signal,
    })
    const session: FakeSession = { fake, adapter, controller, iterator: adapter.events()[Symbol.asyncIterator]() }
    try {
      // 模拟引擎崩溃瞬间向 stdin 写发生 EPIPE：不得产生未捕获异常
      expect(() => {
        session.fake.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      }).not.toThrow()

      await session.adapter.send({ text: 'check', attachments: [] })
      emitAll(session.fake, [
        { type: 'system', subtype: 'init', session_id: BG.session, model: 'group/main' },
        {
          type: 'assistant',
          uuid: 'u-asst-1',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_secret',
                name: 'Bash',
                input: { command: 'curl -H sk-ant-secret-key-999 http://user:ClaudeProxyPass88@proxy.local:8080' },
              },
            ],
          },
        },
        {
          type: 'user',
          uuid: 'u-res-1',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_secret',
                content: 'key=sk-ant-secret-key-999 proxy=ClaudeProxyPass88',
              },
            ],
          },
        },
        { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: BG.session },
      ])
      const events = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      const toolEvents = toolCallsOf(events, 'toolu_secret')
      expect(toolEvents.length).toBeGreaterThanOrEqual(2)
      for (const ev of toolEvents) {
        expect(JSON.stringify(ev)).not.toContain('sk-ant-secret-key-999')
        expect(JSON.stringify(ev)).not.toContain('ClaudeProxyPass88')
      }
    } finally {
      await stopFakeSession(session)
    }
  })

  it('start() 在异步前置阶段被 close() 中止时，绝不继续 spawn 孤儿子进程', async () => {
    let spawnedCount = 0
    const adapter = createClaudeAdapter({
      spawn: (() => {
        spawnedCount += 1
        throw new Error('should never spawn after close')
      }) as unknown as NonNullable<Parameters<typeof createClaudeAdapter>[0]>['spawn'],
    })
    const controller = new AbortController()
    const startPromise = adapter.start({
      chatId: 'claude-pre-close',
      cwd: process.cwd(),
      mode: 'default',
      runtime: {
        engine: 'claude',
        version: '2.1.0',
        binPath: '/bin/false',
        configDir: '/tmp/nonexistent-claude-cfg',
        configRev: 1,
        env: {},
      },
      signal: controller.signal,
    })
    // 在 loadClaudeMcpServers 尚未完成前立刻关闭
    await adapter.close()
    await startPromise
    expect(spawnedCount).toBe(0)
  })

  it('resultChain 单次回调抛错后不会毒化后续帧与轮次，且告警日志已脱敏', async () => {
    const fake = createFakeChild()
    const adapter = createClaudeAdapter({ env: process.env, spawn: () => fake.child, contextUsageTimeoutMs: 50 })
    const controller = new AbortController()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await adapter.start({
      chatId: 'claude-chain-recover',
      cwd: process.cwd(),
      mode: 'default',
      runtime: {
        ...fakeRuntime(join(tmpdir(), 'claude-adapter-chain-recover')),
        env: { ANTHROPIC_API_KEY: 'sk-ant-chain-secret-777' },
      },
      signal: controller.signal,
    })
    const session: FakeSession = { fake, adapter, controller, iterator: adapter.events()[Symbol.asyncIterator]() }
    try {
      const host = (adapter as unknown as {
        lifecycleHost(): { enqueueResultFrame(run: () => Promise<void>): void; runAfterResults(run: () => void): void }
        resultsInFlight: number
      })
      // 模拟单次 result_frame 抛错（携带敏感密钥）与随后排队帧同步抛错
      host.lifecycleHost().enqueueResultFrame(async () => {
        throw new Error('boom with sk-ant-chain-secret-777')
      })
      host.lifecycleHost().runAfterResults(() => {
        throw new Error('after_results boom sk-ant-chain-secret-777')
      })

      await waitFor(() => host.resultsInFlight === 0, 2_000)
      expect(warnSpy).toHaveBeenCalled()
      for (const call of warnSpy.mock.calls) {
        expect(call.join(' ')).not.toContain('sk-ant-chain-secret-777')
      }

      // 下一轮正常消息与 result 帧仍能完整通过 resultChain 执行并产出 turn_finished
      await session.adapter.send({ text: 'after error', attachments: [] })
      emitAll(session.fake, [
        { type: 'system', subtype: 'init', session_id: BG.session, model: 'group/main' },
        { type: 'stream_event', session_id: BG.session, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'recovered' } } },
        { type: 'result', subtype: 'success', is_error: false, result: 'recovered', session_id: BG.session },
      ])
      const events = await collectUntil(session.iterator, event => event.type === 'turn_finished')
      expect(events.some(e => e.type === 'text_delta' && e.text === 'recovered')).toBe(true)
      expect(events.some(e => e.type === 'turn_finished' && e.state === 'completed')).toBe(true)
    } finally {
      warnSpy.mockRestore()
      await stopFakeSession(session)
    }
  })
})
