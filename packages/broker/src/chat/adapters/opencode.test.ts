import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { AdapterConfirmError, type AdapterEvent, type EngineRuntime } from '../contracts.js'
import { createOpenCodeAdapter, OpencodeStartError } from './opencode.js'
import { OpencodeEventRouter } from './opencode/events.js'
import {
  buildOpencodePromptBody,
  prepareOpencodeTaskConfig,
  summariseTool,
} from './opencode/helpers.js'
import { OpencodeShellPoller } from './opencode/shellPoller.js'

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
let currentModel = { id: 'group/main', providerID: 'magpie', variant: 'default' }
let currentTitle = undefined
let inboxSeq = 0
let msgSeq = 0
const sessionMessages = {}
const mcpStates = [
  { name: 'connected-one', status: 'connected' },
  { name: 'auth-one', status: 'needs_auth', error: 'oauth required' },
  { name: 'failed-one', status: 'failed', error: 'spawn failed' },
  { name: 'off-one', status: 'disabled' },
]
let activePermissions = []
let activeForms = []
let activeInbox = []
const childSessionId = 'ses_child_1'
sessionMessages[childSessionId] = [
  { id: 'cmsg_1', type: 'user', parts: [{ type: 'text', text: 'child prompt' }] },
  { id: 'cmsg_2', type: 'assistant', parts: [{ type: 'text', text: 'child reply' }] },
]
const streams = new Set()
let replyHandler = null
let interruptHandler = null

const expectedAuth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')

const shellPayloads = {
  sh_test_1: 'hello\nworld\n',
  sh_explicit: 'explicit\n',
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
  if (text === 'hold-fail-interrupt') {
    interruptHandler = 'fail'
    send('session.text.delta', { delta: 'holding' })
    return
  }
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
  if (text === 'v3-bg-subagent') {
    const bgChildId = 'ses_bg_1'
    send('session.tool.input.started', { id: 'tool-bg-sub', name: 'subagent' })
    send('session.tool.called', {
      id: 'tool-bg-sub',
      input: { description: '调研 SpService', prompt: 'scan code', agent: 'explorer' },
    })
    send('session.tool.progress', {
      id: 'tool-bg-sub',
      metadata: { sessionID: bgChildId, status: 'running' },
    })
    send('session.tool.success', {
      id: 'tool-bg-sub',
      content: [
        {
          type: 'text',
          text:
            'The subagent is working in the background (sessionID: ' +
            bgChildId +
            '). You will receive a <background-result kind="subagent"> message when it goes idle.',
        },
      ],
      metadata: { sessionID: bgChildId, status: 'running' },
    })
    send('session.text.delta', { delta: '已派出子代理' })
    send('session.text.ended', { text: '已派出子代理' })
    send('session.execution.succeeded', {})
    // 主轮次已经结束后，后台子代理继续运行并调用工具，最终完成。
    setTimeout(function () {
      sendSession(bgChildId, 'session.execution.started', {})
      sendSession(bgChildId, 'session.tool.input.started', { id: 'tool-bg-child-1', name: 'grep' })
      sendSession(bgChildId, 'session.tool.called', {
        id: 'tool-bg-child-1',
        input: { pattern: 'ScheduleExec' },
      })
      sendSession(bgChildId, 'session.tool.success', {
        id: 'tool-bg-child-1',
        content: [{ type: 'text', text: 'found 2 matches' }],
      })
      sendSession(bgChildId, 'session.text.ended', { text: '调研完成：共 2 处定义' })
      sendSession(bgChildId, 'session.execution.succeeded', {})
      sendSession(bgChildId, 'session.idle', {})
    }, 80)
    return
  }
  if (text === 'v3-bg-subagent-fail') {
    const bgFailId = 'ses_bg_fail'
    send('session.tool.input.started', { id: 'tool-bg-fail', name: 'subagent' })
    send('session.tool.called', {
      id: 'tool-bg-fail',
      input: { description: '失败子代理', prompt: 'boom', agent: 'explorer' },
    })
    send('session.tool.success', {
      id: 'tool-bg-fail',
      content: [
        {
          type: 'text',
          text: 'The subagent is working in the background (sessionID: ' + bgFailId + ').',
        },
      ],
      metadata: { sessionID: bgFailId, status: 'running' },
    })
    send('session.execution.succeeded', {})
    setTimeout(function () {
      sendSession(bgFailId, 'session.execution.failed', { error: { message: 'rate limit exceeded' } })
      sendSession(bgFailId, 'session.status', { status: { type: 'idle' } })
      sendSession(bgFailId, 'session.idle', {})
    }, 60)
    return
  }
  if (text === 'v3-bg-subagent-race-and-wake') {
    // 场景 A：子会话在父工具 success 返回之前就已快速失败（竞态不卡死在 running）。
    const fastFailId = 'ses_bg_fast_fail'
    send('session.tool.input.started', { id: 'tool-bg-race', name: 'subagent' })
    send('session.tool.called', {
      id: 'tool-bg-race',
      input: { description: '极速失败', prompt: 'bad', agent: 'explorer' },
    })
    send('session.tool.progress', {
      id: 'tool-bg-race',
      metadata: { sessionID: fastFailId, status: 'running' },
    })
    sendSession(fastFailId, 'session.execution.failed', { error: { message: 'model unavailable' } })
    send('session.tool.success', {
      id: 'tool-bg-race',
      content: [
        {
          type: 'text',
          text: 'The subagent is working in the background (sessionID: ' + fastFailId + ').',
        },
      ],
      metadata: { sessionID: fastFailId, status: 'running' },
    })
    // 场景 B：后台子代理第一轮完成后被再次唤醒执行第二轮，最终被中断。
    const wakeId = 'ses_bg_wake'
    send('session.tool.input.started', { id: 'tool-bg-wake', name: 'subagent' })
    send('session.tool.called', {
      id: 'tool-bg-wake',
      input: { description: '二轮唤醒', prompt: 'work', agent: 'explorer' },
    })
    send('session.tool.success', {
      id: 'tool-bg-wake',
      content: [
        {
          type: 'text',
          text: 'The subagent is working in the background (sessionID: ' + wakeId + ').',
        },
      ],
      metadata: { sessionID: wakeId, status: 'running' },
    })
    send('session.execution.succeeded', {})
    setTimeout(function () {
      sendSession(wakeId, 'session.text.ended', { text: 'round 1' })
      sendSession(wakeId, 'session.execution.succeeded', {})
      setTimeout(function () {
        sendSession(wakeId, 'session.execution.started', {})
        setTimeout(function () {
          sendSession(wakeId, 'session.execution.interrupted', {})
        }, 40)
      }, 40)
    }, 40)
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
  if (text === 'v3-subagent-usage') {
    send('session.step.started', {
      assistantMessageID: 'msg_root_1',
      agent: 'orchestrator',
      model: { id: 'group/main', providerID: 'magpie' },
    })
    send('session.tool.input.started', { id: 'tool-sub', name: 'subagent' })
    send('session.tool.called', {
      id: 'tool-sub',
      input: { agent: 'oracle', description: 'inspect architecture' },
    })
    send('session.tool.progress', { id: 'tool-sub', metadata: { sessionID: 'ses_child_u1' } })
    // 子会话步骤用量（独立模型）
    send('session.step.started', {
      sessionID: 'ses_child_u1',
      assistantMessageID: 'msg_child_1',
      agent: 'oracle',
      model: { id: 'claude-haiku-4-5', providerID: 'magpie' },
    })
    send('session.step.ended', {
      sessionID: 'ses_child_u1',
      assistantMessageID: 'msg_child_1',
      finish: 'stop',
      tokens: { input: 200, output: 40, reasoning: 10, cache: { read: 50, write: 5 } },
      cost: 0,
    })
    // 孙子会话（未绑定 childParents）即使失败步骤也应上报已消耗 token
    send('session.step.started', {
      sessionID: 'ses_grandchild_u2',
      assistantMessageID: 'msg_grand_1',
      agent: 'explorer',
      model: { id: 'gpt-5-mini', providerID: 'magpie' },
    })
    send('session.step.failed', {
      sessionID: 'ses_grandchild_u2',
      assistantMessageID: 'msg_grand_1',
      tokens: { input: 80, output: 15, reasoning: 0, cache: { read: 20, write: 0 } },
    })
    send('session.tool.success', {
      id: 'tool-sub',
      content: [{ type: 'text', text: 'child done' }],
      metadata: { sessionID: 'ses_child_u1', status: 'completed' },
    })
    send('session.step.ended', {
      assistantMessageID: 'msg_root_1',
      finish: 'stop',
      tokens: { input: 30, output: 10, reasoning: 0, cache: { read: 10, write: 0 } },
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
  if (text === 'ask') {
    send('form.created', {
      form: {
        id: 'frm_ask',
        sessionID: sessionId,
        title: 'Questions',
        metadata: { kind: 'question', tool: { messageID: 'msg_q', id: 'toolu_q' } },
        fields: [
          {
            key: 'q0',
            title: 'Pick',
            description: 'Pick one?',
            type: 'string',
            required: true,
            custom: true,
            options: [
              { value: 'A', label: 'A', description: 'first' },
              { value: 'B', label: 'B', description: 'second' },
            ],
          },
          {
            key: 'q1',
            title: 'Tags',
            description: 'Pick many',
            type: 'multiselect',
            custom: false,
            options: [
              { value: 'X', label: 'X' },
              { value: 'Y', label: 'Y' },
            ],
          },
        ],
      },
    })
    return
  }
  if (text === 'ask-child') {
    sendSession(childSessionId, 'form.created', {
      form: {
        id: 'frm_child',
        sessionID: childSessionId,
        title: 'Questions',
        fields: [
          { key: 'q0', type: 'string', description: '子会话问题？', custom: true },
        ],
      },
    })
    return
  }
  if (text === 'ask-bad') {
    send('form.created', {
      form: {
        id: 'frm_bad',
        sessionID: sessionId,
        title: 'Questions',
        fields: [{ key: 'n', type: 'number', description: '数字' }],
      },
    })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'ask-native-cancel') {
    send('form.created', {
      form: {
        id: 'frm_native',
        sessionID: sessionId,
        title: 'Questions',
        fields: [{ key: 'q0', type: 'string', description: '会被撤销？', custom: true }],
      },
    })
    setTimeout(function () {
      send('form.cancelled', { id: 'frm_native', sessionID: sessionId })
      send('session.execution.succeeded', {})
    }, 100)
    return
  }
  if (text === 'stop-listen') {
    send('permission.asked', {
      id: 'per-stop',
      action: 'shell',
      resources: ['ls'],
      source: { type: 'tool', messageID: 'msg_x', id: 'tool-stop' },
    })
    setTimeout(function () {
      server.close()
      setTimeout(function () { log({ kind: 'listen-closed' }) }, 100)
    }, 300)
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
  if (text === 'child-perm-allow' || text === 'child-perm-reject') {
    const childPermSession = 'ses_child_perm'
    const reqId = text === 'child-perm-reject' ? 'per-child-reject' : 'per-child-ext'
    replyHandler = function (decision) {
      sendSession(childPermSession, 'permission.replied', {
        sessionID: childPermSession,
        requestID: reqId,
        decision,
      })
      send('session.text.delta', { delta: decision === 'reject' ? 'child denied' : 'child allowed' })
      send('session.text.ended', { text: decision === 'reject' ? 'child denied' : 'child allowed' })
      send('session.execution.succeeded', {})
    }
    sendSession(childPermSession, 'permission.asked', {
      id: reqId,
      sessionID: childPermSession,
      action: 'external_directory',
      resources: ['/home/alice/workspace/projects/demo-service'],
      source: { type: 'tool', messageID: 'msg_child_1', id: 'tool-child-read' },
    })
    return
  }
  if (text === 'leak-events') {
    var sec = process.env.MAGPIE_KEY || 'missing-secret'
    send('session.renamed', { title: 'title ' + sec })
    send('session.reasoning.delta', { delta: 'think ' + sec })
    send('session.text.delta', { delta: 'reply ' + sec })
    send('session.text.ended', { text: 'reply ' + sec })
    send('permission.asked', {
      id: 'per-leak',
      sessionID: sessionId,
      action: 'shell',
      resources: ['echo ' + sec],
      source: { type: 'tool', messageID: 'msg_leak', id: 'tool-leak' },
    })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'rename-events') {
    sendSession('ses_other_child', 'session.renamed', { title: '子会话标题应忽略' })
    send('session.renamed', { title: 'starhive' })
    send('session.renamed', { title: 'New session - 2026-11-24T00:00:00.000Z' })
    send('session.renamed', { title: '修复 OpenCode 会话标题' })
    send('session.renamed', { title: '修复 OpenCode 会话标题' })
    send('session.text.ended', { text: 'done' })
    send('session.execution.succeeded', {})
    return
  }
  if (text === 'drop-sse-title') {
    currentTitle = '断线重连补齐的标题'
    for (const res of Array.from(streams)) {
      try { res.end() } catch {}
    }
    setTimeout(function () {
      send('session.execution.succeeded', {})
    }, 300)
    return
  }
  if (text === 'drop-sse-with-child-perm') {
    activePermissions = []
    activeForms = []
    send('permission.asked', {
      id: 'per-root-vanish',
      sessionID: sessionId,
      action: 'shell',
      resources: ['echo root'],
      source: { type: 'tool', messageID: 'msg_x', id: 'tool-root-vanish' },
    })
    sendSession('ses_child_keep', 'permission.asked', {
      id: 'per-child-keep',
      sessionID: 'ses_child_keep',
      action: 'external_directory',
      resources: ['/tmp/outside'],
      source: { type: 'tool', messageID: 'msg_c', id: 'tool-child-keep' },
    })
    setTimeout(function () {
      for (const s of [...streams]) {
        try { s.end() } catch {}
        streams.delete(s)
      }
    }, 80)
    return
  }
  if (text === 'drop-sse') {
    activePermissions = [
      {
        id: 'per-survive',
        action: 'shell',
        resources: ['echo survive'],
        source: { type: 'tool', messageID: 'msg_x', id: 'tool-survive' },
      },
    ]
    activeForms = []
    send('permission.asked', {
      id: 'per-vanish',
      action: 'shell',
      resources: ['echo vanish'],
      source: { type: 'tool', messageID: 'msg_x', id: 'tool-vanish' },
    })
    send('form.created', {
      form: {
        id: 'frm_vanish',
        sessionID: sessionId,
        title: 'Vanish',
        fields: [{ key: 'q0', type: 'string', description: 'will vanish', custom: true }],
      },
    })
    setTimeout(function () {
      for (const s of [...streams]) {
        try { s.end() } catch {}
        streams.delete(s)
      }
    }, 80)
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
      data: mcpStates,
    })
    return
  }
  const mcpActionMatch = url.match(/^\/api\/mcp\/([^/]+)\/(connect|disconnect|reconnect)$/)
  if (req.method === 'POST' && mcpActionMatch) {
    const name = decodeURIComponent(mcpActionMatch[1])
    const action = mcpActionMatch[2]
    log({ kind: 'mcp-action', name, action })
    const item = mcpStates.find(m => m.name === name)
    if (item) {
      item.status = action === 'disconnect' ? 'disabled' : 'connected'
      delete item.error
    }
    res.writeHead(204)
    res.end()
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
      const title =
        currentTitle !== undefined
          ? currentTitle
          : sid.indexOf('titled-') === 0
            ? '恢复的已有标题'
            : sid.indexOf('legacy-') === 0
              ? 'starhive'
              : undefined
      json(res, 200, {
        data: {
          id: sid,
          agent: currentAgent,
          model: currentModel,
          ...(title !== undefined ? { title } : {}),
        },
      }); return
    }
    if (req.method === 'PATCH' && rest === '') {
      const body = await readBody(req)
      log({ kind: 'session.update', sid, body })
      res.writeHead(204)
      res.end()
      if (body && body.title === '' && sid.indexOf('legacy-') === 0) {
        currentTitle = '自动补生成的历史标题'
        setTimeout(function () {
          send('session.renamed', { title: currentTitle })
        }, 20)
      }
      return
    }
    if (req.method === 'POST' && rest === 'model') {
      const body = await readBody(req)
      const target = body && body.model ? body.model : {}
      log({ kind: 'model', body })
      if (target.id === 'bad-model') { json(res, 500, { error: 'model rejected' }); return }
      currentModel = {
        id: target.id,
        providerID: target.providerID,
        ...(target.variant ? { variant: target.variant } : {}),
      }
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'POST' && rest === 'command') {
      const body = await readBody(req)
      log({ kind: 'command', body })
      res.writeHead(204)
      res.end()
      setTimeout(function () { runScenario(body.text || '') }, 10)
      return
    }
    if (req.method === 'POST' && rest === 'shell') {
      const body = await readBody(req)
      log({ kind: 'shell', body })
      res.writeHead(204)
      res.end()
      setTimeout(function () {
        send('session.shell.started', {
          shell: { id: 'sh_explicit', command: body.command, status: 'running' },
        })
        setTimeout(function () {
          send('session.shell.ended', {
            shell: { id: 'sh_explicit', command: body.command, status: 'exited', exit: 0 },
          })
        }, 700)
      }, 10)
      return
    }
    const formMatch = rest.match(/^form\/([^/]+)(\/reply)?$/)
    if (formMatch) {
      const formID = decodeURIComponent(formMatch[1])
      if (req.method === 'DELETE' && !formMatch[2]) {
        const body = await readBody(req)
        log({ kind: 'form-cancel', formID, sessionID: sid, body })
        res.writeHead(204)
        res.end()
        setTimeout(function () {
          sendSession(sid, 'form.cancelled', { id: formID, sessionID: sid })
        }, 10)
        return
      }
      if (req.method === 'POST' && formMatch[2]) {
        const body = await readBody(req)
        log({ kind: 'form-reply', formID, sessionID: sid, body })
        res.writeHead(204)
        res.end()
        setTimeout(function () {
          sendSession(sid, 'form.replied', { id: formID, sessionID: sid, answer: body.answer })
          send('session.execution.succeeded', {})
        }, 10)
        return
      }
    }
    const inboxMatch = rest.match(/^inbox\/([^/]+)$/)
    if (inboxMatch) {
      const inboxID = decodeURIComponent(inboxMatch[1])
      if (req.method === 'PATCH') {
        const body = await readBody(req)
        log({ kind: 'inbox-update', inboxID, body })
        res.writeHead(204)
        res.end()
        setTimeout(function () {
          send('session.inbox.delivery.changed', {
            sessionID: sessionId,
            inboxID,
            delivery: body.delivery,
          })
        }, 10)
        return
      }
      if (req.method === 'DELETE') {
        log({ kind: 'inbox-cancel', inboxID })
        res.writeHead(204)
        res.end()
        setTimeout(function () {
          send('session.inbox.cancelled', { sessionID: sessionId, inboxID })
        }, 10)
        return
      }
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
      if (interruptHandler === 'fail') {
        interruptHandler = null
        res.writeHead(500)
        res.end('interrupt failed')
        return
      }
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
      log({ kind: 'prompt', text: body.text, currentAgent, body })
      if (body.delivery) {
        inboxSeq += 1
        const inboxID = 'inbox_' + inboxSeq
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { id: inboxID } }))
        setTimeout(function () {
          send('session.inbox.enqueued', {
            sessionID: sessionId,
            inboxID,
            item: {
              type: 'user',
              delivery: body.delivery,
              payload: { text: body.text || '', metadata: body.metadata || {} },
            },
          })
        }, 10)
        return
      }
      msgSeq += 1
      const userMsgId = 'msg_u_' + msgSeq
      const asstMsgId = 'msg_a_' + msgSeq
      if (!sessionMessages[sid]) sessionMessages[sid] = []
      sessionMessages[sid].push({
        id: userMsgId,
        type: 'user',
        parts: [{ type: 'text', text: body.text || '' }],
      })
      sessionMessages[sid].push({
        id: asstMsgId,
        type: 'assistant',
        parts: [{ type: 'text', text: 'reply:' + (body.text || '') }],
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { id: userMsgId } }))
      setTimeout(function () { runScenario(body.text || '') }, 10)
      return
    }
    if (req.method === 'GET' && rest === 'message') {
      // 模拟 OpenCode 2.4 真实行为：缺省 order 为 desc（最新在前），显式传 order=asc 才返回正序。
      const query = new URLSearchParams((req.url || '').split('?')[1] || '')
      const order = query.get('order') || 'desc'
      const rawList = sessionMessages[sid] || []
      const ordered = order === 'asc' ? rawList : [...rawList].reverse()
      json(res, 200, { data: ordered })
      return
    }
    if (req.method === 'GET' && rest === 'permission') {
      json(res, 200, { data: activePermissions })
      return
    }
    if (req.method === 'GET' && rest === 'form') {
      json(res, 200, { data: activeForms })
      return
    }
    if (req.method === 'GET' && rest === 'inbox') {
      json(res, 200, { data: activeInbox })
      return
    }
    if (req.method === 'POST' && rest === 'fork') {
      const body = await readBody(req)
      sessionSeq += 1
      const forkedId = 'ses_fork_' + sessionSeq
      log({ kind: 'fork', sessionID: sid, body, forkedId })
      const list = sessionMessages[sid] || []
      const idx = list.findIndex(m => m.id === body.before)
      const slice = idx >= 0 ? list.slice(0, idx) : list
      sessionMessages[forkedId] = slice.map((m, i) => ({
        id: 'fmsg_' + (i + 1),
        type: m.type,
        parts: m.parts,
      }))
      json(res, 200, {
        data: {
          id: forkedId,
          fork: { boundary: { type: 'before', messageID: body.before } },
        },
      })
      return
    }
    if (req.method === 'POST' && rest === 'revert/stage') {
      const body = await readBody(req)
      log({ kind: 'revert-stage', sessionID: sid, body })
      json(res, 200, {
        data: {
          messageID: body.messageID,
          files: [{ file: 'note.txt', additions: 1, deletions: 0 }],
        },
      })
      return
    }
    if (req.method === 'DELETE' && rest === 'revert') {
      log({ kind: 'revert-clear', sessionID: sid })
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'POST' && rest === 'revert/commit') {
      log({ kind: 'revert-commit', sessionID: sid })
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'POST' && rest === 'compact') {
      log({ kind: 'compact', sessionID: sid })
      res.writeHead(204)
      res.end()
      setTimeout(function () {
        send('session.compaction.started', { reason: 'manual' })
        send('session.compaction.ended', { reason: 'manual', text: 'compacted' })
      }, 10)
      return
    }
    if (req.method === 'GET' && rest === 'diff') {
      const query = new URLSearchParams((req.url || '').split('?')[1] || '')
      const from = query.get('from')
      const to = query.get('to')
      log({ kind: 'diff', sessionID: sid, from, to })
      json(res, 200, {
        data: [
          {
            file: 'src/demo.ts',
            patch: '@@ -1 +1,2 @@\n-old\n+new1\n+new2',
            additions: 2,
            deletions: 1,
          },
        ],
      })
      return
    }
    const replyMatch = rest.match(/^permission\/([^/]+)\/reply$/)
    if (req.method === 'POST' && replyMatch) {
      const body = await readBody(req)
      const rid = decodeURIComponent(replyMatch[1])
      log({ kind: 'reply', sessionID: sid, requestID: rid, decision: body.decision })
      if (rid === 'per-drop') {
        req.socket.destroy()
        return
      }
      if (rid === 'http-fail' || rid === 'per-http-fail') {
        json(res, 409, { error: 'already settled' })
        return
      }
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

async function waitForLog(
  harness: Harness,
  predicate: (entry: LogEntry) => boolean,
  timeoutMs = 8_000,
): Promise<LogEntry> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const entry = (await harness.readLog()).find(predicate)
    if (entry !== undefined) return entry
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for log entry')
}

function bodyOf(entry: LogEntry): Record<string, unknown> {
  return typeof entry.body === 'object' && entry.body !== null
    ? (entry.body as Record<string, unknown>)
    : {}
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
    expect('title' in body).toBe(false)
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
    expect(deltas.map(event => event.text).join('')).toBe('Alpha\n\nBeta')
    const message = await waitFor(harness.items, 'assistant_message', () => true, 8_000, start)
    expect(message.text).toBe('Alpha\n\nBeta')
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
      'question',
      'setModel',
      'commands',
      'shell',
      'mentions',
      'queue',
      'queueCancel',
      'steer',
      'interrupt',
      'fork',
      'revert',
      'compact',
      'export',
      'mcpControl',
      'childHistory',
      'stopTask',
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

  it('子会话与多级嵌套子代理的 step 用量独立上报且不污染主会话上下文或当前模型', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-subagent-usage', attachments: [] })
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    const slice = harness.items.slice(start)
    const usage = slice.filter(
      (event): event is Extract<AdapterEvent, { type: 'usage' }> => event.type === 'usage',
    )
    expect(usage).toHaveLength(3)
    expect(usage[0]).toEqual({
      type: 'usage',
      model: 'claude-haiku-4-5',
      turn: {
        inputTokens: 200,
        outputTokens: 40,
        thinkingTokens: 10,
        cacheReadTokens: 50,
        cacheWriteTokens: 5,
        totalTokens: 305,
      },
    })
    expect(usage[1]).toEqual({
      type: 'usage',
      model: 'gpt-5-mini',
      turn: {
        inputTokens: 80,
        outputTokens: 15,
        thinkingTokens: 0,
        cacheReadTokens: 20,
        cacheWriteTokens: 0,
        totalTokens: 115,
      },
    })
    expect(usage[2]).toMatchObject({
      model: 'group/main',
      turn: { inputTokens: 30, outputTokens: 10, cacheReadTokens: 10, totalTokens: 50 },
      context: { usedTokens: 50, limitTokens: 1000 },
    })

    // 子会话模型切换不得污染主会话 model_changed
    const models = slice
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'model_changed' }> =>
          event.type === 'model_changed',
      )
      .map(event => event.model)
    expect(models).not.toContain('claude-haiku-4-5')
    expect(models).not.toContain('gpt-5-mini')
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

  it('setModel：成功发 model_changed，失败不改 current', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const catalogFn = harness.adapter.catalog
    const setModel = harness.adapter.setModel
    if (catalogFn === undefined || setModel === undefined) {
      throw new Error('opencode adapter must expose catalog()/setModel()')
    }
    expect((await catalogFn.call(harness.adapter)).current?.model).toBe('group/main')

    const start = harness.items.length
    await setModel.call(harness.adapter, { model: 'group/alt', variant: 'fast' })
    const changed = await waitFor(
      harness.items,
      'model_changed',
      event => event.model === 'group/alt',
      8_000,
      start,
    )
    expect(changed.variant).toBe('fast')
    const log = await harness.readLog()
    const modelEntry = log.filter(entry => entry.kind === 'model').at(-1)
    expect(bodyOf(modelEntry ?? { kind: '' })).toEqual({
      model: { id: 'group/alt', providerID: 'magpie', variant: 'fast' },
    })

    await expect(setModel.call(harness.adapter, { model: 'bad-model' })).rejects.toThrow(/HTTP 500/)
    expect((await catalogFn.call(harness.adapter)).current?.model).toBe('group/alt')
  })

  it('运行中 setMode 只记录，下一轮消息生效', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'slow', attachments: [] })
    await waitFor(harness.items, 'text_delta', event => event.text === 'partial', 8_000, start)

    await harness.adapter.setMode('plan')
    let log = await harness.readLog()
    expect(log.some(entry => entry.kind === 'agent')).toBe(false)

    await harness.adapter.interrupt()
    await waitFor(harness.items, 'turn_finished', event => event.state === 'interrupted', 8_000, start)

    const next = harness.items.length
    await harness.adapter.send({ text: 'hello', attachments: [] })
    await waitFor(harness.items, 'turn_finished', event => event.state === 'completed', 8_000, next)

    log = await harness.readLog()
    const agentIndex = log.findIndex(entry => entry.kind === 'agent' && entry.agent === 'plan')
    const prompt = log.filter(entry => entry.kind === 'prompt').at(-1)
    expect(agentIndex).toBeGreaterThanOrEqual(0)
    expect(prompt?.currentAgent).toBe('plan')
    expect(agentIndex).toBeLessThan(log.indexOf(prompt as LogEntry))
  })

  it('inbox：queue/steer/cancel 与手动中断保留队列', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'slow', attachments: [] })
    await waitFor(harness.items, 'text_delta', event => event.text === 'partial', 8_000, start)

    await harness.adapter.send({
      text: 'queued one',
      delivery: 'queue',
      clientMessageId: 'c1',
    })
    const queued = await waitFor(
      harness.items,
      'queue',
      event => event.items.some(item => item.clientMessageId === 'c1' && item.state === 'queued'),
      8_000,
      start,
    )
    const item1 = queued.items.find(item => item.clientMessageId === 'c1')
    expect(item1?.delivery).toBe('queue')
    expect(item1?.actions).toEqual(['cancel', 'steer', 'replace'])
    const promptEntry = await waitForLog(
      harness,
      entry => entry.kind === 'prompt' && bodyOf(entry).delivery === 'queue',
    )
    expect(bodyOf(promptEntry).metadata).toEqual({ clientMessageId: 'c1' })

    const queueEdit = harness.adapter.queueEdit
    if (queueEdit === undefined || item1 === undefined) throw new Error('queueEdit missing')
    await queueEdit.call(harness.adapter, {
      clientMessageId: 'c1',
      version: item1.version,
      op: 'steer',
    })
    const steered = await waitFor(
      harness.items,
      'queue',
      event =>
        event.items.some(
          item => item.clientMessageId === 'c1' && item.state === 'queued' && item.delivery === 'steer',
        ),
      8_000,
      start,
    )
    const item1b = steered.items.find(item => item.clientMessageId === 'c1')
    expect(item1b?.actions).toEqual(['cancel', 'replace'])
    await waitForLog(harness, entry => entry.kind === 'inbox-update')
    if (item1b === undefined) throw new Error('queue item missing')

    await queueEdit.call(harness.adapter, {
      clientMessageId: 'c1',
      version: item1b.version,
      op: 'cancel',
    })
    await waitFor(
      harness.items,
      'queue',
      event =>
        event.items.some(item => item.clientMessageId === 'c1' && item.state === 'cancelled'),
      8_000,
      start,
    )
    await waitForLog(harness, entry => entry.kind === 'inbox-cancel')

    await harness.adapter.send({
      text: 'queued two',
      delivery: 'queue',
      clientMessageId: 'c2',
    })
    await waitFor(
      harness.items,
      'queue',
      event => event.items.some(item => item.clientMessageId === 'c2' && item.state === 'queued'),
      8_000,
      start,
    )
    await harness.adapter.interrupt()
    await waitFor(harness.items, 'turn_finished', event => event.state === 'interrupted', 8_000, start)

    const lastQueue = harness.items
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'queue' }> => event.type === 'queue',
      )
      .at(-1)
    expect(lastQueue?.items.find(item => item.clientMessageId === 'c2')?.state).toBe('queued')

    const c2 = lastQueue?.items.find(item => item.clientMessageId === 'c2')
    if (c2 === undefined) throw new Error('queue item c2 missing')
    await expect(
      queueEdit.call(harness.adapter, {
        clientMessageId: 'c2',
        version: c2.version,
        op: 'replace',
      }),
    ).rejects.toThrow(/替换/)
  })

  it('delivery interrupt：先中断当前轮，等 idle 后再发送', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'slow', attachments: [] })
    await waitFor(harness.items, 'text_delta', event => event.text === 'partial', 8_000, start)

    await harness.adapter.send({ text: 'now', delivery: 'interrupt' })
    await waitFor(harness.items, 'turn_finished', event => event.state === 'interrupted', 8_000, start)
    await waitFor(harness.items, 'turn_finished', event => event.state === 'completed', 8_000, start)

    const log = await harness.readLog()
    const interruptIndex = log.findIndex(entry => entry.kind === 'interrupt')
    const promptIndex = log.findIndex(entry => entry.kind === 'prompt' && entry.text === 'now')
    expect(interruptIndex).toBeGreaterThanOrEqual(0)
    expect(promptIndex).toBeGreaterThan(interruptIndex)
  })

  it('command：走原生命令端点并驱动一轮', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: '', command: { name: 'review', args: 'hello' } })
    await waitFor(harness.items, 'turn_finished', event => event.state === 'completed', 8_000, start)

    const entry = await waitForLog(harness, item => item.kind === 'command')
    expect(bodyOf(entry)).toEqual({ name: 'review', text: 'hello' })
    const log = await harness.readLog()
    expect(log.some(item => item.kind === 'prompt')).toBe(false)
  })

  it('shell：走原生端点并按字节 cursor 流式输出', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: '', shell: { command: 'echo explicit' } })
    const entry = await waitForLog(harness, item => item.kind === 'shell')
    expect(bodyOf(entry)).toEqual({ command: 'echo explicit' })

    await waitFor(
      harness.items,
      'tool_output',
      event => event.id === 'shell-sh_explicit' && event.cursor === 9,
      8_000,
      start,
    )
    const outputs = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'tool_output' }> =>
          event.type === 'tool_output' && event.id === 'shell-sh_explicit',
      )
      .map(event => event.text)
      .join('')
    expect(outputs).toBe('explicit\n')

    const done = await waitFor(
      harness.items,
      'tool_call',
      event => event.id === 'shell-sh_explicit' && event.status === 'succeeded',
      8_000,
      start,
    )
    expect(done.kind).toBe('shell')
    expect(done.output).toBe('explicit\n')
    expect(done.detail).toMatchObject({ command: 'echo explicit', exitCode: 0 })
  })

  it('mentions：转换为 OpenCode 文件引用 part', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const fileA = join(harness.cwd, 'src/a.ts')
    const fileB = join(harness.cwd, 'src/b.ts')
    const start = harness.items.length
    await harness.adapter.send({
      text: `看 @${fileA} 和 @${fileB}#L2-4`,
      mentions: [{ path: fileA }, { path: fileB, startLine: 2, endLine: 4 }],
    })
    await waitFor(harness.items, 'turn_finished', event => event.state === 'completed', 8_000, start)

    const entry = await waitForLog(
      harness,
      item => item.kind === 'prompt' && Array.isArray(bodyOf(item).files),
    )
    const files = bodyOf(entry).files as Array<Record<string, unknown>>
    expect(files).toHaveLength(2)
    expect(files[0]).toMatchObject({
      uri: pathToFileURL(fileA).href,
      mention: { text: `@${fileA}` },
    })
    expect(files[1]).toMatchObject({
      uri: pathToFileURL(fileB).href,
      description: '第 2-4 行',
      mention: { text: `@${fileB}#L2-4` },
    })
  })

  it('question：表单映射为问题卡并按 ownerRef 回答', async () => {
    const harness = await setup()
    const session = await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'ask', attachments: [] })
    const question = await waitFor(
      harness.items,
      'question',
      event => event.nativeRef === 'frm_ask',
      8_000,
      start,
    )
    expect(question.ownerRef).toBe(session.resumeId)
    expect(question.questions).toHaveLength(2)
    expect(question.questions[0]).toMatchObject({
      key: 'q0',
      question: 'Pick one?',
      multiSelect: false,
      allowOther: true,
      required: true,
      options: [
        { value: 'A', label: 'A', description: 'first' },
        { value: 'B', label: 'B', description: 'second' },
      ],
    })
    expect(question.questions[1]).toMatchObject({
      key: 'q1',
      multiSelect: true,
      allowOther: false,
      options: [
        { value: 'X', label: 'X' },
        { value: 'Y', label: 'Y' },
      ],
    })

    const answerQuestion = harness.adapter.answerQuestion
    if (answerQuestion === undefined) throw new Error('answerQuestion missing')
    await answerQuestion.call(harness.adapter, 'frm_ask', {
      status: 'answered',
      answers: { q0: ['A'], q1: ['X', 'Y'] },
    })
    await waitFor(harness.items, 'turn_finished', event => event.state === 'completed', 8_000, start)

    const reply = await waitForLog(harness, entry => entry.kind === 'form-reply')
    expect(reply.formID).toBe('frm_ask')
    expect(reply.sessionID).toBe(session.resumeId)
    expect(bodyOf(reply).answer).toEqual({ q0: 'A', q1: ['X', 'Y'] })
    expect(harness.items.slice(start).some(event => event.type === 'question_cancelled')).toBe(false)
  })

  it('question：子会话表单用 ownerRef 路由回答', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'ask-child', attachments: [] })
    const question = await waitFor(
      harness.items,
      'question',
      event => event.nativeRef === 'frm_child',
      8_000,
      start,
    )
    expect(question.ownerRef).toBe('ses_child_1')

    const answerQuestion = harness.adapter.answerQuestion
    if (answerQuestion === undefined) throw new Error('answerQuestion missing')
    await answerQuestion.call(harness.adapter, 'frm_child', {
      status: 'answered',
      answers: { q0: ['自由文本'] },
    })
    const reply = await waitForLog(
      harness,
      entry => entry.kind === 'form-reply' && entry.formID === 'frm_child',
    )
    expect(reply.sessionID).toBe('ses_child_1')
    expect(bodyOf(reply).answer).toEqual({ q0: '自由文本' })
  })

  it('question：取消回答调用表单取消接口', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'ask', attachments: [] })
    await waitFor(harness.items, 'question', event => event.nativeRef === 'frm_ask', 8_000, start)

    const answerQuestion = harness.adapter.answerQuestion
    if (answerQuestion === undefined) throw new Error('answerQuestion missing')
    await answerQuestion.call(harness.adapter, 'frm_ask', { status: 'cancelled' })

    const cancel = await waitForLog(
      harness,
      entry => entry.kind === 'form-cancel' && entry.formID === 'frm_ask',
    )
    expect(bodyOf(cancel).message).toBe('用户取消')
    expect((await harness.readLog()).some(entry => entry.kind === 'form-reply')).toBe(false)
  })

  it('question：不支持的表单类型显式取消并写 notice', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'ask-bad', attachments: [] })
    const notice = await waitFor(
      harness.items,
      'notice',
      event => event.code === 'question_unsupported',
      8_000,
      start,
    )
    expect(notice.level).toBe('warn')
    const cancel = await waitForLog(
      harness,
      entry => entry.kind === 'form-cancel' && entry.formID === 'frm_bad',
    )
    expect(String(bodyOf(cancel).message)).toContain('不支持')
    expect(
      harness.items.slice(start).some(event => event.type === 'question'),
    ).toBe(false)
  })

  it('question：原生撤销表单时发 question_cancelled', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'ask-native-cancel', attachments: [] })
    await waitFor(harness.items, 'question', event => event.nativeRef === 'frm_native', 8_000, start)
    const cancelled = await waitFor(
      harness.items,
      'question_cancelled',
      event => event.nativeRef === 'frm_native',
      8_000,
      start,
    )
    expect(cancelled.nativeRef).toBe('frm_native')
  })

  it('确认语义：连接已建立后断开算 unknown，HTTP 拒绝算 not-sent', async () => {
    const dropped = await setup()
    await waitFor(dropped.items, 'engine_session')
    let start = dropped.items.length
    await dropped.adapter.send({ text: 'approve-drop', attachments: [] })
    await waitFor(dropped.items, 'approval', event => event.nativeRef === 'per-drop', 8_000, start)
    const unknown = await dropped.adapter.answer('per-drop', 'once').then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(unknown).toBeInstanceOf(AdapterConfirmError)
    expect((unknown as AdapterConfirmError).delivery).toBe('unknown')

    const rejected = await setup()
    await waitFor(rejected.items, 'engine_session')
    start = rejected.items.length
    await rejected.adapter.send({ text: 'approve-http-fail', attachments: [] })
    await waitFor(
      rejected.items,
      'approval',
      event => event.nativeRef === 'per-http-fail',
      8_000,
      start,
    )
    const notSent = await rejected.adapter.answer('per-http-fail', 'once').then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(notSent).toBeInstanceOf(AdapterConfirmError)
    expect((notSent as AdapterConfirmError).delivery).toBe('not-sent')
  })

  it('确认语义：连接在发送前被拒算 not-sent', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'stop-listen', attachments: [] })
    await waitFor(harness.items, 'approval', event => event.nativeRef === 'per-stop', 8_000, start)
    await waitForLog(harness, entry => entry.kind === 'listen-closed')

    const error = await harness.adapter.answer('per-stop', 'once').then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(AdapterConfirmError)
    expect((error as AdapterConfirmError).delivery).toBe('not-sent')
  })

  it('familyDir：XDG 与 OPENCODE_DB 落入家族目录，关闭适配器后仍保留', async () => {
    const harness = await prepare()
    const familyDir = await mkdtemp(join(tmpdir(), 'opencode-family-test-'))
    cleanups.push(async () => {
      await rm(familyDir, { recursive: true, force: true })
    })
    await harness.adapter.start({
      chatId: CHAT_ID,
      cwd: harness.cwd,
      mode: 'build',
      runtime: harness.runtime,
      familyDir,
      signal: harness.controller.signal,
    })
    await waitFor(harness.items, 'engine_session')

    const log = await harness.readLog()
    const env = log.find(entry => entry.kind === 'env')
    expect(env?.data).toBe(join(familyDir, 'data'))
    expect(env?.state).toBe(join(familyDir, 'state'))
    expect(env?.cache).toBe(join(familyDir, 'cache'))
    expect(env?.db).toBe(join(familyDir, 'state', 'opencode.db'))

    await writeFile(join(familyDir, 'state', 'opencode.db'), 'sqlite-bytes', 'utf8')
    await harness.adapter.close()
    const kept = await readFile(join(familyDir, 'state', 'opencode.db'), 'utf8')
    expect(kept).toBe('sqlite-bytes')
  })

  it('message_anchor、fork、revert（非 git 告警）、compact、mcp、export、diff、childHistory 与 queue replace', async () => {
    const harness = await setup()
    const session = await waitFor(harness.items, 'engine_session')

    // 1. 发送两条消息，验证 message_anchor
    let start = harness.items.length
    await harness.adapter.send({ text: 'first turn', clientMessageId: 'cm-1' })
    const anchor1 = await waitFor(
      harness.items,
      'message_anchor',
      event => event.clientMessageId === 'cm-1',
      8_000,
      start,
    )
    expect(anchor1.opencode?.messageId).toBe('msg_u_1')
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    start = harness.items.length
    await harness.adapter.send({ text: 'second turn', clientMessageId: 'cm-2' })
    const anchor2 = await waitFor(
      harness.items,
      'message_anchor',
      event => event.clientMessageId === 'cm-2',
      8_000,
      start,
    )
    expect(anchor2.opencode?.messageId).toBe('msg_u_2')
    await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)

    // 2. fork（在第二条用户消息处分叉：保留第一轮并回填第二条输入）
    const forkFn = harness.adapter.fork
    if (forkFn === undefined) throw new Error('fork missing')
    const forked = await forkFn.call(harness.adapter, {
      nativeSession: session.resumeId,
      messageId: 'msg_u_2',
    })
    expect(forked.resumeId).toMatch(/^ses_fork_/)
    expect(forked.restoredInput).toBe('second turn')
    expect(forked.initialMessages).toEqual([
      { role: 'user', text: 'first turn', opencode: { messageId: 'fmsg_1' } },
      { role: 'assistant', text: 'reply:first turn' },
    ])

    // 3. revert：stage（非 git 目录发 revert_files_unsupported 告警）-> clear -> commit
    const revertFn = harness.adapter.revert
    if (revertFn === undefined) throw new Error('revert missing')
    start = harness.items.length
    const staged = await revertFn.call(harness.adapter, {
      op: 'stage',
      messageId: 'msg_u_2',
    })
    expect(staged).toEqual({
      staged: true,
      version: 1,
      messageId: 'msg_u_2',
      files: ['note.txt'],
    })
    const revertNotice = await waitFor(
      harness.items,
      'notice',
      event => event.code === 'revert_files_unsupported',
      8_000,
      start,
    )
    expect(revertNotice.level).toBe('warn')

    const cleared = await revertFn.call(harness.adapter, { op: 'clear' })
    expect(cleared).toEqual({ staged: false, version: 2 })

    const committed = await revertFn.call(harness.adapter, { op: 'commit' })
    expect(committed).toEqual({ staged: false, version: 3 })

    // 4. compact
    const compactFn = harness.adapter.compact
    if (compactFn === undefined) throw new Error('compact missing')
    start = harness.items.length
    await compactFn.call(harness.adapter)
    await waitFor(
      harness.items,
      'compaction',
      event => event.phase === 'completed' && event.trigger === 'manual',
      8_000,
      start,
    )

    // 5. mcp（toggle + reconnect + status）
    const mcpFn = harness.adapter.mcp
    if (mcpFn === undefined) throw new Error('mcp missing')
    const afterEnable = await mcpFn.call(harness.adapter, {
      op: 'toggle',
      name: 'off-one',
      enabled: true,
    })
    expect(afterEnable.find(item => item.name === 'off-one')?.state).toBe('connected')
    const afterReconnect = await mcpFn.call(harness.adapter, {
      op: 'reconnect',
      name: 'failed-one',
    })
    expect(afterReconnect.find(item => item.name === 'failed-one')?.state).toBe('connected')

    // 6. export（markdown & json）
    const exportFn = harness.adapter.export
    if (exportFn === undefined) throw new Error('export missing')
    const mdExport = await exportFn.call(harness.adapter, { format: 'markdown' })
    expect(mdExport.mime).toBe('text/markdown')
    expect(mdExport.content).toContain('first turn')
    expect(mdExport.content).toContain('reply:first turn')
    const jsonExport = await exportFn.call(harness.adapter, { format: 'json' })
    expect(jsonExport.mime).toBe('application/json')
    expect(JSON.parse(jsonExport.content).messages).toHaveLength(4)

    // 7. diff（turn & chat）
    const diffFn = harness.adapter.diff
    if (diffFn === undefined) throw new Error('diff missing')
    const turnDiff = await diffFn.call(harness.adapter, {
      scope: 'turn',
      opencode: { messageId: 'msg_u_1', nextMessageId: 'msg_u_2' },
    })
    expect(turnDiff.added).toBe(2)
    expect(turnDiff.removed).toBe(1)
    expect(turnDiff.patch).toContain('+new1')
    const diffLog = await waitForLog(harness, entry => entry.kind === 'diff')
    expect(diffLog.from).toBe('msg_u_1')
    expect(diffLog.to).toBe('msg_u_2')

    // 8. childHistory
    const childHistoryFn = harness.adapter.childHistory
    if (childHistoryFn === undefined) throw new Error('childHistory missing')
    const childHist = await childHistoryFn.call(harness.adapter, { childRef: 'ses_child_1' })
    expect(childHist.messages.map(m => [m.role, m.text])).toEqual([
      ['user', 'child prompt'],
      ['assistant', 'child reply'],
    ])

    // 9. queueEdit replace（先删旧项再补发新项）
    start = harness.items.length
    await harness.adapter.send({ text: 'slow', attachments: [] })
    await waitFor(harness.items, 'text_delta', event => event.text === 'partial', 8_000, start)
    await harness.adapter.send({
      text: 'before replace',
      delivery: 'queue',
      clientMessageId: 'rep-1',
    })
    const qBefore = await waitFor(
      harness.items,
      'queue',
      event => event.items.some(item => item.clientMessageId === 'rep-1' && item.state === 'queued'),
      8_000,
      start,
    )
    const repItem = qBefore.items.find(item => item.clientMessageId === 'rep-1')
    if (repItem === undefined || harness.adapter.queueEdit === undefined) {
      throw new Error('repItem missing')
    }
    await harness.adapter.queueEdit({
      clientMessageId: 'rep-1',
      version: repItem.version,
      op: 'replace',
      text: 'after replace',
    })
    const qAfter = await waitFor(
      harness.items,
      'queue',
      event =>
        event.items.some(
          item =>
            item.clientMessageId === 'rep-1' &&
            item.preview === 'after replace' &&
            item.version === repItem.version + 1,
        ),
      8_000,
      start,
    )
    expect(qAfter.items.find(item => item.clientMessageId === 'rep-1')?.state).toBe('queued')
  })

  it('SSE 断线重连：自动拉权威快照，消失的未决项发 cancelled，新增项补齐', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'drop-sse', attachments: [] })

    await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-vanish',
      8_000,
      start,
    )
    await waitFor(
      harness.items,
      'question',
      event => event.nativeRef === 'frm_vanish',
      8_000,
      start,
    )

    // SSE 断开并重连后，权威快照里 per-vanish / frm_vanish 已消失，per-survive 新增
    await waitFor(
      harness.items,
      'approval_cancelled',
      event => event.nativeRef === 'per-vanish',
      8_000,
      start,
    )
    await waitFor(
      harness.items,
      'question_cancelled',
      event => event.nativeRef === 'frm_vanish',
      8_000,
      start,
    )
    const survived = await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-survive',
      8_000,
      start,
    )
    expect(survived.command).toBe('echo survive')
  })

  it('后台子代理（OpenCode 2.4+）：启动工具返回 running 时保持运行态，跨主轮次跟踪子工具，直到子会话执行结束才收尾', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-bg-subagent', attachments: [] })

    // 主轮次先结束；此时后台子代理仍在运行，绝不可已被标成 succeeded。
    const turnDone = await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    expect(turnDone.state).toBe('completed')
    const turnDoneIndex = harness.items.indexOf(turnDone, start)
    const beforeTurnDone = harness.items
      .slice(start, turnDoneIndex)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
          event.type === 'tool_call' && event.id === 'tool-bg-sub',
      )
    expect(beforeTurnDone.length).toBeGreaterThan(0)
    expect(beforeTurnDone.every(event => event.status === 'started' || event.status === 'running')).toBe(true)
    expect(beforeTurnDone.some(event => event.childRef === 'ses_bg_1')).toBe(true)

    // 主轮次 idle 期间，子代理内部的工具调用照常挂在 parentId 下，最终子会话结束后父卡收尾为 succeeded。
    const bgDone = await waitFor(
      harness.items,
      'tool_call',
      event => event.id === 'tool-bg-sub' && event.status === 'succeeded',
      8_000,
      turnDoneIndex,
    )
    expect(bgDone.childRef).toBe('ses_bg_1')
    expect(bgDone.kind).toBe('task')
    expect(bgDone.detail).toEqual({ description: '调研 SpService', subagentType: 'explorer' })
    expect(bgDone.output).toBe('调研完成：共 2 处定义')
    expect(bgDone.durationMs).toBeGreaterThanOrEqual(50)

    const childTools = harness.items
      .slice(turnDoneIndex)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
          event.type === 'tool_call' && event.id === 'tool-bg-child-1',
      )
    expect(childTools.length).toBeGreaterThan(0)
    expect(childTools.every(event => event.parentId === 'tool-bg-sub')).toBe(true)
    expect(childTools[childTools.length - 1]?.status).toBe('succeeded')

    // 紧随其后的 session.idle 不得重复发第二次 succeeded。
    await new Promise(resolve => setTimeout(resolve, 60))
    const allSucceeded = harness.items
      .slice(start)
      .filter(
        event =>
          event.type === 'tool_call' && event.id === 'tool-bg-sub' && event.status === 'succeeded',
      )
    expect(allSucceeded).toHaveLength(1)
  })

  it('后台子代理失败后紧跟 session.idle/status(idle) 保持 failed 不被覆盖', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-bg-subagent-fail', attachments: [] })

    const failed = await waitFor(
      harness.items,
      'tool_call',
      event => event.id === 'tool-bg-fail' && event.status === 'failed',
      8_000,
      start,
    )
    expect(failed.childRef).toBe('ses_bg_fail')
    expect(failed.output).toContain('rate limit exceeded')

    await new Promise(resolve => setTimeout(resolve, 80))
    const terminalEvents = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
          event.type === 'tool_call' &&
          event.id === 'tool-bg-fail' &&
          (event.status === 'succeeded' || event.status === 'failed'),
      )
    expect(terminalEvents).toHaveLength(1)
    expect(terminalEvents[0]?.status).toBe('failed')
  })

  it('后台子代理竞态极速失败不卡 running；同子会话二轮唤醒回 running 并在中断时收尾为 failed', async () => {
    const harness = await setup()
    const start = harness.items.length
    await harness.adapter.send({ text: 'v3-bg-subagent-race-and-wake', attachments: [] })

    const raceFailed = await waitFor(
      harness.items,
      'tool_call',
      event => event.id === 'tool-bg-race' && event.status === 'failed',
      8_000,
      start,
    )
    expect(raceFailed.childRef).toBe('ses_bg_fast_fail')
    expect(raceFailed.output).toContain('model unavailable')

    const wakeInterrupted = await waitFor(
      harness.items,
      'tool_call',
      event => event.id === 'tool-bg-wake' && event.status === 'failed',
      8_000,
      start,
    )
    expect(wakeInterrupted.childRef).toBe('ses_bg_wake')
    expect(wakeInterrupted.output).toBe('子代理已停止')

    const wakeStates = harness.items
      .slice(start)
      .filter(
        (event): event is Extract<AdapterEvent, { type: 'tool_call' }> =>
          event.type === 'tool_call' && event.id === 'tool-bg-wake',
      )
      .map(event => event.status)
    expect(wakeStates).toContain('succeeded')
    expect(wakeStates[wakeStates.length - 1]).toBe('failed')
    expect(wakeStates.lastIndexOf('running')).toBeGreaterThan(wakeStates.indexOf('succeeded'))
  })

  it('子会话 permission.asked 透传给用户并按子会话 ID 回传；拒绝子会话审批不误标根轮次为 rejected', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')

    // 1. 允许子会话的 external_directory 权限请求
    let start = harness.items.length
    await harness.adapter.send({ text: 'child-perm-allow', attachments: [] })
    const asked = await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-child-ext',
      8_000,
      start,
    )
    expect(asked.tool).toBe('external_directory')
    expect(asked.target).toBe('/home/alice/workspace/projects/demo-service')
    await harness.adapter.answer('per-child-ext', 'once')
    const finished = await waitFor(
      harness.items,
      'turn_finished',
      event => event.state === 'completed',
      8_000,
      start,
    )
    expect(finished.state).toBe('completed')

    const allowReply = await waitForLog(
      harness,
      entry => entry.kind === 'reply' && entry.requestID === 'per-child-ext',
    )
    expect(allowReply.sessionID).toBe('ses_child_perm')
    expect(allowReply.decision).toBe('once')
    expect(
      harness.items
        .slice(start)
        .some(event => event.type === 'approval_cancelled' && event.nativeRef === 'per-child-ext'),
    ).toBe(false)

    // 2. 拒绝子会话的权限请求：按子会话 ID 回传 reject，且根轮次仍可正常完成（reason 不应为 rejected）
    start = harness.items.length
    await harness.adapter.send({ text: 'child-perm-reject', attachments: [] })
    await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-child-reject',
      8_000,
      start,
    )
    await harness.adapter.answer('per-child-reject', 'reject')
    const afterReject = await waitFor(harness.items, 'turn_finished', () => true, 8_000, start)
    expect(afterReject.state).toBe('completed')
    expect(afterReject.reason).toBeUndefined()

    const rejectReply = await waitForLog(
      harness,
      entry => entry.kind === 'reply' && entry.requestID === 'per-child-reject',
    )
    expect(rejectReply.sessionID).toBe('ses_child_perm')
    expect(rejectReply.decision).toBe('reject')
  })

  it('SSE 重连对账根会话权限快照时，不误撤销子会话的未决审批', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'drop-sse-with-child-perm', attachments: [] })

    await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-root-vanish',
      8_000,
      start,
    )
    await waitFor(
      harness.items,
      'approval',
      event => event.nativeRef === 'per-child-keep',
      8_000,
      start,
    )

    // 根会话快照为空：根审批被撤销，但子会话审批保持未决、不被误撤销。
    await waitFor(
      harness.items,
      'approval_cancelled',
      event => event.nativeRef === 'per-root-vanish',
      8_000,
      start,
    )
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(
      harness.items
        .slice(start)
        .some(event => event.type === 'approval_cancelled' && event.nativeRef === 'per-child-keep'),
    ).toBe(false)
  })

  it('监听根会话 session.renamed 推送标题，并过滤子会话、占位标题与重复标题', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'rename-events', attachments: [] })
    await waitFor(harness.items, 'turn_finished', event => event.state === 'completed', 8_000, start)

    const titles = harness.items
      .slice(start)
      .filter((event): event is Extract<AdapterEvent, { type: 'title' }> => event.type === 'title')
    expect(titles).toEqual([{ type: 'title', title: '修复 OpenCode 会话标题' }])
  })

  it('恢复已有标题的会话时立即发出 title 事件；恢复历史 starhive 占位标题会话时主动触发标题生成', async () => {
    const titled = await setup({ resumeId: 'titled-1' })
    const resumedTitle = await waitFor(titled.items, 'title')
    expect(resumedTitle).toEqual({ type: 'title', title: '恢复的已有标题' })

    const legacy = await setup({ resumeId: 'legacy-1' })
    const generated = await waitFor(legacy.items, 'title')
    expect(generated).toEqual({ type: 'title', title: '自动补生成的历史标题' })
    const updateLog = await waitForLog(
      legacy,
      entry => entry.kind === 'session.update' && entry.sid === 'legacy-1',
    )
    expect(updateLog.body).toEqual({ title: '' })
  })

  it('SSE 重连对账时从会话快照补齐断线期间生成的标题', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'drop-sse-title', attachments: [] })
    const titleEvent = await waitFor(harness.items, 'title', () => true, 8_000, start)
    expect(titleEvent).toEqual({ type: 'title', title: '断线重连补齐的标题' })
  })

  it('summariseTool 正确区分 grep/glob/read/list/write/edit，不把带 path 的搜索误标为修改文件', () => {
    expect(
      summariseTool('grep', { path: '/repo/src', pattern: 'ScopeSelector' }),
    ).toBe('搜索 ScopeSelector')
    expect(
      summariseTool('glob', { path: '/repo/src', pattern: '**/*.razor' }),
    ).toBe('搜索 **/*.razor')
    expect(summariseTool('grep', { path: '/repo/src' })).toBe('搜索 /repo/src')
    expect(summariseTool('read', { path: '/repo/a.ts' })).toBe('读取文件 /repo/a.ts')
    expect(summariseTool('list', { path: '/repo/src' })).toBe('列出目录 /repo/src')
    expect(summariseTool('write', { filePath: '/repo/new.ts' })).toBe('写入文件 /repo/new.ts')
    expect(summariseTool('edit', { filePath: '/repo/a.ts' })).toBe('修改文件 /repo/a.ts')
    expect(summariseTool('lsp', { path: '/repo/a.ts' })).toBe('调用工具 lsp /repo/a.ts')
  })

  it('stopBackgroundTask 区分显式 !cmd shell 与普通 bash 工具：普通 bash 不中断整个主会话且返回 false 交由 host 兜底', async () => {
    const emitted: AdapterEvent[] = []
    const httpRequests: Array<{ method: string; path: string }> = []
    const http = {
      request: async (method: string, path: string) => {
        httpRequests.push({ method, path })
        return { status: 204, body: '' }
      },
      parseJson: () => null,
      redactError: (e: unknown) => e as Error,
      redactText: (t: string) => t,
    }
    const shellPoller = new OpencodeShellPoller({
      http: http as never,
      isClosing: () => false,
      emit: (ev: AdapterEvent) => emitted.push(ev),
    })
    const router = new OpencodeEventRouter({
      http: http as never,
      interactions: {} as never,
      shellPoller,
      getSessionId: () => 'root-sess-1',
      getActiveTurn: () => null,
      emit: (ev: AdapterEvent) => emitted.push(ev),
      scheduleCatalogRefresh: () => undefined,
      loadModelLimits: async () => undefined,
      noteSessionTitle: () => undefined,
      noteCurrentModel: () => undefined,
      finishTurn: () => undefined,
    } as unknown as ConstructorParameters<typeof OpencodeEventRouter>[0])

    // 1. 普通 bash 工具仅注册了 shellPoll，不在 explicitShells 中
    shellPoller.startShellPoll('bash-tool-1', 'sh-normal-1')
    const stoppedNormal = await router.stopBackgroundTask({ toolId: 'bash-tool-1' })
    expect(stoppedNormal).toBe(false)
    expect(httpRequests.some(r => r.path.includes('/interrupt'))).toBe(false)

    // 2. 显式 !cmd shell 注册在 explicitShells 中，停止时正常中断并产生 failed 终态
    await shellPoller.sendShell('root-sess-1', 'sleep 30')
    shellPoller.handleExplicitShellStarted({ shell: { id: 'sh-explicit-1', command: 'sleep 30' } })
    const stoppedExplicit = await router.stopBackgroundTask({ toolId: 'shell-sh-explicit-1' })
    expect(stoppedExplicit).toBe(true)
    expect(httpRequests.some(r => r.method === 'POST' && r.path === '/api/session/root-sess-1/interrupt')).toBe(true)
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        id: 'shell-sh-explicit-1',
        status: 'failed',
        output: '后台任务已停止',
      }),
    )
    shellPoller.clear()
  })

  it('start() 在前置异步阶段被 close() 中止时，绝不继续 spawn 孤儿 OpenCode 服务进程', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-opencode-preclose-'))
    const marker = join(dir, 'opencode-spawned.txt')
    const fakeBin = join(dir, 'fake-opencode-preclose.sh')
    await writeFile(fakeBin, `#!/bin/sh\necho spawned > "${marker}"\nsleep 30\n`, 'utf8')
    await chmod(fakeBin, 0o755)
    try {
      const adapter = createOpenCodeAdapter()
      const controller = new AbortController()
      const startPromise = adapter.start({
        chatId: 'oc-preclose',
        cwd: dir,
        mode: 'build',
        runtime: {
          engine: 'opencode',
          version: '2.2.0',
          binPath: fakeBin,
          configDir: dir,
          configRev: 1,
          env: {},
        },
        signal: controller.signal,
      })
      await adapter.close()
      await expect(startPromise).rejects.toThrow(/closed|aborted|取消/i)
      await new Promise(resolve => setTimeout(resolve, 60))
      await expect(readFile(marker, 'utf8')).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('prepareOpencodeTaskConfig 仅在 STARHIVE_TASK_MODE PR 交付模式下追加 task-delivery.md', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-oc-brief-'))
    const configDir = join(dir, 'cfg')
    const tempDir = join(dir, 'tmp')
    await mkdir(configDir, { recursive: true })
    await mkdir(tempDir, { recursive: true })
    await writeFile(
      join(configDir, 'opencode.json'),
      JSON.stringify({ instructions: [`${configDir}/instructions.md`] }),
      'utf8',
    )
    try {
      const baseRuntime: EngineRuntime = {
        engine: 'opencode',
        version: '2.2.0',
        binPath: '/bin/true',
        configDir,
        configRev: 1,
        env: {},
        taskDeliveryBrief: '## Task 交付规则',
      }
      expect(await prepareOpencodeTaskConfig(baseRuntime, tempDir)).toBeUndefined()
      expect(
        await prepareOpencodeTaskConfig(
          { ...baseRuntime, env: { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_DELIVERY_MODE: 'local-merge' } },
          tempDir,
        ),
      ).toBeUndefined()

      const configPath = await prepareOpencodeTaskConfig(
        { ...baseRuntime, env: { STARHIVE_TASK_MODE: '1', STARHIVE_TASK_DELIVERY_MODE: 'pr' } },
        tempDir,
      )
      expect(configPath).toBe(join(tempDir, 'opencode.json'))
      const parsed = JSON.parse(await readFile(configPath!, 'utf8')) as { instructions: string[] }
      expect(parsed.instructions).toEqual([
        `${configDir}/instructions.md`,
        join(tempDir, 'task-delivery.md'),
      ])
      expect(await readFile(join(tempDir, 'task-delivery.md'), 'utf8')).toContain('## Task 交付规则')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('text_delta/assistant_message/reasoning_delta/approval/title 均经 redactionGuard 脱敏无旁路泄漏', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'leak-events', attachments: [] })
    await waitFor(harness.items, 'turn_finished', event => event.state === 'completed', 8_000, start)

    const slice = harness.items.slice(start)
    expect(JSON.stringify(slice)).not.toContain(RUNTIME_SECRET)
    expect(slice.find(e => e.type === 'reasoning_delta')).toMatchObject({ text: 'think [REDACTED]' })
    expect(slice.find(e => e.type === 'text_delta')).toMatchObject({ text: 'reply [REDACTED]' })
    expect(slice.find(e => e.type === 'assistant_message')).toMatchObject({ text: 'reply [REDACTED]' })
    expect(slice.find(e => e.type === 'title')).toEqual({ type: 'title', title: 'title [REDACTED]' })
    const approval = slice.find(e => e.type === 'approval')
    expect(approval?.type === 'approval' && approval.command).toBe('echo [REDACTED]')
  })

  it('interruptForSend 在 interrupt() 失败时立即 cancel waitForIdle 定时器并抛错，不阻塞 30s', async () => {
    const harness = await setup()
    await waitFor(harness.items, 'engine_session')
    const start = harness.items.length
    await harness.adapter.send({ text: 'hold-fail-interrupt', attachments: [] })
    await waitFor(harness.items, 'text_delta', event => event.text === 'holding', 8_000, start)

    const startedAt = Date.now()
    await expect(
      harness.adapter.send({ text: 'urgent', delivery: 'interrupt', attachments: [] }),
    ).rejects.toThrow(/HTTP 500/)
    expect(Date.now() - startedAt).toBeLessThan(3_000)
  })

  it('buildOpencodePromptBody：仅图片走 files[] URI，通用附件走结构化文本不进 files[]', () => {
    const body = buildOpencodePromptBody({
      text: '处理这些文件',
      attachments: [
        { kind: 'image', path: '/tmp/screen.png', mimeType: 'image/png' },
        { kind: 'file', path: '/w/src/index.ts', text: 'console.log(1)' },
        {
          kind: 'attachment',
          path: '/home/u/.cache/starhive/chat-attachments/s1/archive.zip',
          name: 'archive.zip',
          mimeType: 'application/zip',
          sizeBytes: 3 * 1024 * 1024,
        },
      ],
    })
    expect(body.files).toEqual([
      { uri: pathToFileURL('/tmp/screen.png').href, name: 'screen.png' },
    ])
    const text = String(body.text ?? '')
    expect(text).toContain('--- 附件：/w/src/index.ts ---\nconsole.log(1)')
    expect(text).toContain(
      '附加的用户上传文件（已落盘，可直接读取或使用工具处理）：\n' +
        '- archive.zip | application/zip | 3 MiB | /home/u/.cache/starhive/chat-attachments/s1/archive.zip',
    )
    expect(text).not.toContain('/tmp/screen.png')
  })
})
