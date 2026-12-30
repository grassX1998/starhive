import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ChatApprovalDecision, ChatAttachment, ChatMode } from '@starhive/protocol'

import { findLingeringPidsUnderDir } from '../../test-helpers.js'
import type { AdapterEvent, EngineAdapter, EngineRuntime } from '../contracts.js'
import { createCodexAdapter } from './codex.js'
import { CodexInteractionStore } from './codex/interactions.js'
import { handleCodexNotification, type CodexActiveToolRecord, type CodexNotificationHost } from './codex/notifications.js'
import { buildUserInput } from './codex/protocol.js'
import { editCodexQueue, type CodexSessionOpsHost } from './codex/sessionOps.js'
import { CodexSubagentUsageTracker } from './codex/subagents.js'
import { AdapterPendingQueue } from './shared/pendingQueue.js'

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
    if (message.method === 'thread/start' && message.params && message.params.ephemeral === true) {
      const tempId = 'thr-ephemeral-' + (++turnCounter)
      send({ method: 'thread/started', params: { thread: { id: tempId, ephemeral: true } } })
      send({ id: message.id, result: { thread: { id: tempId, ephemeral: true } } })
      return
    }
    const id = message.method === 'thread/resume' ? message.params.threadId : threadId
    threadId = id
    const resumedName = message.method === 'thread/resume' && id === 'thr-named' ? '已命名的历史线程' : null
    send({ id: message.id, result: { thread: { id, ...(resumedName ? { name: resumedName } : {}) }, approvalPolicy: message.params.approvalPolicy, approvalsReviewer: 'user', cwd: message.params.cwd, model: message.params.model || 'group/main', modelProvider: 'magpie', sandbox: message.params.sandbox } })
    return
  }
  if (message.method === 'thread/name/set') {
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'thread/fork') {
    send({
      id: message.id,
      result: {
        thread: { id: 'thr-forked-' + (message.params.beforeTurnId || '0') },
      },
    })
    return
  }
  if (message.method === 'thread/read') {
    const reqThreadId = message.params && message.params.threadId
    if (reqThreadId === 'thr-child-history') {
      send({
        id: message.id,
        result: {
          thread: {
            id: reqThreadId,
            model: 'gpt-5-mini',
            turns: [
              {
                id: 'ct-1',
                createdAt: '2026-11-27T05:00:00.000Z',
                items: [
                  { type: 'userMessage', id: 'cu-1', content: [{ type: 'text', text: '分析协议差异' }] },
                  {
                    type: 'commandExecution',
                    id: 'cc-1',
                    command: 'rg thread/name',
                    cwd: '/tmp/work',
                    status: 'completed',
                    aggregatedOutput: 'matched\n',
                    exitCode: 0,
                    durationMs: 42,
                  },
                  { type: 'agentMessage', id: 'ca-1', text: '已找到 thread/name/updated 协议定义。' },
                ],
              },
            ],
          },
        },
      })
      return
    }
    if (reqThreadId === 'thr-child-rollout') {
      const path = require('node:path')
      const rolloutPath = path.join(process.cwd(), 'child-rollout.jsonl')
      fs.writeFileSync(
        rolloutPath,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: reqThreadId } }),
          JSON.stringify({ type: 'event_msg', timestamp: '2026-11-27T05:00:00.000Z', payload: { type: 'user_message', message: 'rollout 用户消息' } }),
          JSON.stringify({ type: 'event_msg', timestamp: '2026-11-27T05:00:01.000Z', payload: { type: 'agent_message', message: 'rollout 助手回复' } }),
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
    const reqThreadId = (message.params && message.params.threadId) || threadId
    const turnId = 'turn-' + (++turnCounter)
    if (reqThreadId !== threadId && reqThreadId.indexOf('thr-ephemeral-') === 0) {
      send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
      send({ method: 'item/agentMessage/delta', params: { threadId: reqThreadId, turnId, itemId: 'title-msg', delta: '「修复 Codex 自动标题」' } })
      send({ method: 'item/completed', params: { threadId: reqThreadId, turnId, item: { type: 'agentMessage', id: 'title-msg', text: '「修复 Codex 自动标题」' } } })
      send({ method: 'turn/completed', params: { threadId: reqThreadId, turn: { id: turnId, status: 'completed', items: [] } } })
      return
    }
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
    if (text.indexOf('retry-capacity') >= 0) {
      send({
        method: 'error',
        params: {
          threadId,
          turnId,
          error: { message: 'Selected model is at capacity. Please try a different model. ' + secret },
          willRetry: true,
        },
      })
      send({
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'failed', items: [] } },
      })
      return
    }
    if (text.indexOf('retry-transient') >= 0) {
      send({
        method: 'error',
        params: {
          threadId,
          turnId,
          error: { message: 'stream disconnected: ' + secret },
          willRetry: true,
        },
      })
      complete(turnId)
      return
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
    if (text.indexOf('native-title') >= 0) {
      send({ method: 'thread/name/updated', params: { threadId, threadName: '原生推送的会话标题' } })
      send({ method: 'thread/name/updated', params: { threadId, threadName: '原生推送的会话标题' } })
      complete(turnId)
      return
    }
    if (text.indexOf('leak-events') >= 0) {
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'rs-leak', delta: 'think ' + secret } })
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-leak', delta: 'delta ' + secret } })
      send({ method: 'turn/plan/updated', params: { threadId, turnId, plan: [{ step: 'step ' + secret, status: 'inProgress' }] } })
      send({
        method: 'item/completed',
        params: {
          threadId,
          turnId,
          item: {
            type: 'fileChange',
            id: 'fc-leak',
            status: 'completed',
            changes: [{ path: 'src/a.ts', diff: '@@ -1 +1 @@\n+' + secret + '\n' }],
          },
        },
      })
      send({ method: 'thread/name/updated', params: { threadId, threadName: 'title ' + secret } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'msg-leak', text: 'final ' + secret } } })
      complete(turnId)
      return
    }
    if (text.indexOf('rich-stream') >= 0) {
      send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-rich', command: 'pnpm test', commandActions: [], cwd: '/tmp/work', status: 'inProgress' } } })
      send({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: 'cmd-rich', delta: 'line1 ' + secret + '\n' } })
      send({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: 'cmd-rich', delta: 'line2\n' } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-rich', command: 'pnpm test', commandActions: [], cwd: '/tmp/work', status: 'completed', aggregatedOutput: 'done\n', exitCode: 0, durationMs: 123 } } })
      send({ method: 'item/started', params: { threadId, turnId, item: { type: 'webSearch', id: 'ws-1', query: 'starhive protocol', action: { type: 'openPage', url: 'https://example.com/docs' } } } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'webSearch', id: 'ws-1', query: 'starhive protocol', action: { type: 'openPage', url: 'https://example.com/docs' }, results: [{ title: 'Docs' }] } } })
      send({ method: 'item/started', params: { threadId, turnId, item: { type: 'contextCompaction', id: 'cmp-1' } } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'contextCompaction', id: 'cmp-1' } } })
      send({ method: 'thread/compacted', params: { threadId, turnId } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'plan', id: 'plan-1', text: '# Codex 方案\n\n## 第一步\n完成改造' } } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'msg-rich', text: '全部完成' } } })
      complete(turnId)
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

function createTrackedCodexAdapter(
  options?: Parameters<typeof createCodexAdapter>[0],
): EngineAdapter {
  const adapter = createCodexAdapter(options)
  adapters.push(adapter)
  return adapter
}

async function startAdapter(
  context: FakeContext,
  mode: ChatMode,
  resumeId?: string,
  options?: Parameters<typeof createCodexAdapter>[0],
): Promise<EngineAdapter> {
  const adapter = createTrackedCodexAdapter(options)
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
  const lingering: number[] = []
  for (const dir of dirs.splice(0)) {
    lingering.push(...findLingeringPidsUnderDir(dir))
    await rm(dir, { recursive: true, force: true })
  }
  expect(lingering).toEqual([])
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

  it('willRetry=true 的 error 立即透出脱敏 notice，且满载错误归类为 network', async () => {
    const capCtx = await newFakeContext()
    const capAdapter = await startAdapter(capCtx, 'full-access')
    await capAdapter.send({ text: 'retry-capacity', attachments: [] })
    const capEvents = await eventCursor(capAdapter).until('turn_finished')
    const capNotice = findEvent(capEvents, 'notice')
    expect(capNotice).toMatchObject({ level: 'warn', code: 'codex_capacity_retrying' })
    expect(capNotice?.message).toContain('Selected model is at capacity')
    expect(capNotice?.message).toContain('切换其他模型')
    expect(capNotice?.message).toContain('[REDACTED]')
    expect(findEvent(capEvents, 'error')).toMatchObject({ kind: 'network' })
    expect(JSON.stringify(capEvents)).not.toContain(SECRET)

    const okCtx = await newFakeContext()
    const okAdapter = await startAdapter(okCtx, 'full-access')
    await okAdapter.send({ text: 'retry-transient', attachments: [] })
    const okEvents = await eventCursor(okAdapter).until('turn_finished')
    const okNotice = findEvent(okEvents, 'notice')
    expect(okNotice).toMatchObject({ level: 'warn', code: 'codex_retrying' })
    expect(okNotice?.message).toContain('stream disconnected')
    expect(okNotice?.message).toContain('[REDACTED]')
    expect(findEvent(okEvents, 'error')).toBeUndefined()
    expect(findEvent(okEvents, 'turn_finished')?.state).toBe('completed')
    expect(JSON.stringify(okEvents)).not.toContain(SECRET)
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
      'compaction',
      'question',
      'todo',
      'usage',
      'toolOutput',
      'mentions',
      'subagents',
      'childHistory',
      'fork',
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
      'stopTask',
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

  it('原生 thread/name/updated 与 thread/resume 的 thread.name 自动推送去重 title', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access', undefined, {
      titleFallbackDelayMs: 50,
    })
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'native-title 检查调度' })
    const events = await cursor.until('turn_finished')
    const titles = events.filter(ev => ev.type === 'title')
    expect(titles).toEqual([{ type: 'title', title: '原生推送的会话标题' }])

    // 恢复已命名线程时直接同步 thread.name
    const resumed = await startAdapter(context, 'full-access', 'thr-named')
    const rCursor = eventCursor(resumed)
    const resumedEvents = await rCursor.until('catalog')
    expect(resumedEvents.some(ev => ev.type === 'title' && ev.title === '已命名的历史线程')).toBe(true)
  })

  it('未收到原生标题时通过隔离 ephemeral 线程自动生成标题并回写 thread/name/set，且不污染主事件流', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access', undefined, {
      titleFallbackDelayMs: 20,
      titleGenerateTimeoutMs: 3_000,
    })
    const cursor = eventCursor(adapter)

    await adapter.send({ text: '帮我检查一下现在接入 schedule 还差什么？' })
    const turnEvents = await cursor.until('turn_finished')
    expect(turnEvents.some(ev => ev.type === 'title')).toBe(false)

    // 等待异步隔离线程生成标题并发射 title 事件
    const titleEvents = await cursor.until('title')
    expect(titleEvents.filter(ev => ev.type === 'title')).toEqual([
      { type: 'title', title: '修复 Codex 自动标题' },
    ])
    // 内部 ephemeral 线程的 delta/assistant_message 不得泄漏到主事件流
    expect(titleEvents.some(ev => ev.type === 'text_delta' || ev.type === 'assistant_message')).toBe(false)

    // 验证向 Codex 发起 ephemeral 线程并回写了 thread/name/set
    await new Promise(resolve => setTimeout(resolve, 40))
    const messages = await readMessages(context)
    expect(
      messages.some(
        msg =>
          msg.method === 'thread/start' &&
          (msg.params as Record<string, unknown> | undefined)?.ephemeral === true,
      ),
    ).toBe(true)
    expect(
      messages.some(
        msg =>
          msg.method === 'thread/name/set' &&
          (msg.params as Record<string, unknown> | undefined)?.threadId === 'thr-1' &&
          (msg.params as Record<string, unknown> | undefined)?.name === '修复 Codex 自动标题',
      ),
    ).toBe(true)
  })

  it('支持结构化工具卡片、实时 tool_output 游标脱敏、compaction 去重、webSearch 与 plan 镜像', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access', undefined, {
      titleFallbackDelayMs: 60_000,
    })
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'rich-stream' })
    const events = await cursor.until('turn_finished')

    const outputs = events.filter(
      (ev): ev is Extract<AdapterEvent, { type: 'tool_output' }> => ev.type === 'tool_output',
    )
    expect(outputs).toHaveLength(2)
    expect(outputs[0]?.id).toBe('cmd-rich')
    expect(outputs[0]?.cursor).toBe(0)
    expect(outputs[0]?.text).not.toContain(SECRET)
    expect(outputs[0]?.text).toContain('[REDACTED]')
    expect(outputs[1]?.cursor).toBe(Buffer.byteLength(outputs[0]!.text, 'utf8'))
    expect(outputs[1]?.text).toBe('line2\n')

    const cmdDone = events.find(
      (ev): ev is Extract<AdapterEvent, { type: 'tool_call' }> =>
        ev.type === 'tool_call' && ev.id === 'cmd-rich' && ev.status === 'succeeded',
    )
    expect(cmdDone).toMatchObject({
      kind: 'shell',
      durationMs: 123,
      detail: { command: 'pnpm test', cwd: '/tmp/work', exitCode: 0 },
    })

    const wsDone = events.find(
      (ev): ev is Extract<AdapterEvent, { type: 'tool_call' }> =>
        ev.type === 'tool_call' && ev.id === 'ws-1' && ev.status === 'succeeded',
    )
    expect(wsDone).toMatchObject({
      name: 'web_search',
      kind: 'web',
      detail: { url: 'https://example.com/docs' },
    })

    const compactions = events.filter(
      (ev): ev is Extract<AdapterEvent, { type: 'compaction' }> => ev.type === 'compaction',
    )
    expect(compactions).toEqual([
      { type: 'compaction', phase: 'started', trigger: 'auto' },
      { type: 'compaction', phase: 'completed', trigger: 'auto' },
    ])

    const planTool = events.find(
      (ev): ev is Extract<AdapterEvent, { type: 'tool_call' }> =>
        ev.type === 'tool_call' && ev.name === 'update_plan',
    )
    expect(planTool?.status).toBe('succeeded')
    expect(planTool?.input).toContain('# Codex 方案')
  })

  it('支持 mentions 原生输入、setModel effort 透传、childHistory 分页读取与 fork 分叉', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access', undefined, {
      titleFallbackDelayMs: 60_000,
    })
    const cursor = eventCursor(adapter)

    await adapter.setModel!({ model: 'gpt-5.4', effort: 'high' })
    await adapter.send({
      text: '检查这两处代码',
      clientMessageId: 'cm-codex-1',
      mentions: [
        { path: 'packages/broker/src/chat/adapters/codex.ts' },
        { path: 'packages/broker/src/chat/adapters/codex/items.ts', startLine: 10, endLine: 40 },
      ],
    })
    const events = await cursor.until('turn_finished')

    // turn/completed 可能与 turn/start 响应同块到达，此时 message_anchor 在 microtask 中紧随 turn_finished 入队。
    let anchor = events.find(
      (ev): ev is Extract<AdapterEvent, { type: 'message_anchor' }> => ev.type === 'message_anchor',
    )
    if (anchor === undefined) {
      const rest = await cursor.until('message_anchor')
      anchor = rest.find(
        (ev): ev is Extract<AdapterEvent, { type: 'message_anchor' }> => ev.type === 'message_anchor',
      )
    }
    expect(anchor).toMatchObject({
      role: 'user',
      clientMessageId: 'cm-codex-1',
      nativeSession: 'thr-1',
      codex: { turnId: 'turn-1' },
    })

    const messages = await readMessages(context)
    const turnStart = messages.find(msg => msg.method === 'turn/start')
    const params = turnStart?.params as Record<string, unknown>
    expect(params.effort).toBe('high')
    const input = params.input as Array<Record<string, unknown>>
    expect(input.some(item => item.type === 'mention' && item.name === 'codex.ts')).toBe(true)
    expect(input.some(item => item.type === 'mention' && item.name === 'items.ts')).toBe(true)
    const textItem = input.find(item => item.type === 'text')
    expect(String(textItem?.text ?? '')).toContain('@packages/broker/src/chat/adapters/codex/items.ts:10-40')

    // childHistory：优先读取 thread/read turns，缺失时兜底 rollout JSONL
    const childFromTurns = await adapter.childHistory!({ childRef: 'thr-child-history' })
    expect(childFromTurns.messages.map(m => `${m.role}:${m.text}`)).toEqual([
      'user:分析协议差异',
      'assistant:已找到 thread/name/updated 协议定义。',
    ])
    expect(childFromTurns.events?.some(ev => ev.type === 'tool_call' && ev.kind === 'shell')).toBe(true)

    const childFromRollout = await adapter.childHistory!({ childRef: 'thr-child-rollout' })
    expect(childFromRollout.messages.map(m => `${m.role}:${m.text}`)).toEqual([
      'user:rollout 用户消息',
      'assistant:rollout 助手回复',
    ])

    // fork：调用 thread/fork 并透传 beforeTurnId
    const forked = await adapter.fork!({ nativeSession: 'thr-1', codex: { turnId: 'turn-1' } })
    expect(forked).toEqual({ resumeId: 'thr-forked-turn-1' })
  })

  it('CodexSubagentUsageTracker：早到 turn/completed 不导致 collab 卡片永久卡 running，failRunningCards 收尾残留卡片', () => {
    const emitted: AdapterEvent[] = []
    const tracker = new CodexSubagentUsageTracker({
      getMainThreadId: () => 'thr-main',
      getFallbackModel: () => 'gpt-5.4',
      isActive: () => true,
      requestThreadRead: async () => ({}),
      emitEvent: ev => emitted.push(ev),
    })

    // 1. 子线程 turn/completed 早于主线程 item/completed(collabAgentToolCall) 到达
    tracker.handleNotification('thr-child-early', 'turn/completed', {
      turn: { id: 'ct-1', status: 'completed' },
    })

    const earlyCard = tracker.trackRunningCollabCard(
      {
        type: 'tool_call',
        id: 'collab-1',
        name: 'spawnAgent',
        status: 'running',
        summary: '子代理检查',
        kind: 'task',
      },
      {
        item: {
          type: 'collabAgentToolCall',
          id: 'collab-1',
          agentsStates: {
            'thr-child-early': { status: 'running' },
          },
        },
      },
      Date.now() - 50,
    )
    expect(earlyCard.status).toBe('succeeded')

    // 2. 仍在运行的 collab 卡片在引擎退出时由 failRunningCards 统一收尾为 failed
    const activeCard = tracker.trackRunningCollabCard(
      {
        type: 'tool_call',
        id: 'collab-2',
        name: 'spawnAgent',
        status: 'running',
        summary: '仍在运行的子代理',
        kind: 'task',
      },
      {
        item: {
          type: 'collabAgentToolCall',
          id: 'collab-2',
          agentsStates: {
            'thr-child-still-running': { status: 'running' },
          },
        },
      },
      Date.now() - 100,
    )
    expect(activeCard.status).toBe('running')

    tracker.failRunningCards('引擎已退出，子代理未完成')
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        id: 'collab-2',
        status: 'failed',
        output: '引擎已退出，子代理未完成',
      }),
    )
  })

  it('CodexInteractionStore.answer 写入失败（not-sent）时保留 pendingApprovals，允许后续重试成功', async () => {
    const written: unknown[] = []
    let allowWrite = false
    const store = new CodexInteractionStore({
      getThreadId: () => 'thr-retry-1',
      isActive: () => true,
      writeLine: message => {
        if (!allowWrite) return false
        written.push(message)
        return true
      },
      emitEvent: () => undefined,
    })

    store.handleServerRequest(42, 'item/commandExecution/requestApproval', {
      command: 'ls -la',
    })
    await expect(store.answer('42', 'once')).rejects.toThrow(/failed to answer codex approval/)

    allowWrite = true
    await store.answer('42', 'once')
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ id: 42 })
  })

  it('start() 前置异步阶段被 close() 中止时，绝不继续 spawn 孤儿子进程', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-codex-preclose-'))
    dirs.push(dir)
    const marker = join(dir, 'spawned.txt')
    const fakeBin = join(dir, 'fake-codex.sh')
    await writeFile(fakeBin, `#!/bin/sh\necho spawned > "${marker}"\nsleep 30\n`, 'utf8')
    await chmod(fakeBin, 0o755)
    const adapter = createTrackedCodexAdapter()
    const controller = new AbortController()
    const startPromise = adapter.start({
      chatId: 'codex-preclose',
      cwd: dir,
      mode: 'full-access',
      runtime: {
        engine: 'codex',
        version: '0.162.1',
        binPath: fakeBin,
        configDir: dir,
        configRev: 1,
        model: 'gpt-5',
        env: {},
      },
      signal: controller.signal,
    })
    await adapter.close()
    await expect(startPromise).rejects.toThrow(/closed|aborted/i)
    await new Promise(resolve => setTimeout(resolve, 60))
    await expect(readFile(marker, 'utf8')).rejects.toThrow()
  })

  it('STARHIVE_TASK_MODE 下向 thread/start 注入 developerInstructions（非 PR 交付模式不注入）', async () => {
    const context = await newFakeContext()
    const adapter = createTrackedCodexAdapter()
    const controller = new AbortController()
    await adapter.start({
      chatId: 'codex-task-brief',
      cwd: context.cwd,
      mode: 'full-access',
      runtime: {
        engine: 'codex',
        version: '0.162.1',
        binPath: context.binPath,
        configDir: context.configDir,
        configRev: 1,
        model: 'group/main',
        env: {
          FAKE_CODEX_LOG: context.logPath,
          STARHIVE_TASK_MODE: '1',
          STARHIVE_TASK_DELIVERY_MODE: 'pr',
        },
        taskDeliveryBrief: '## Starhive Task 交付\n确认后执行 starhive-task push',
      },
      signal: controller.signal,
    })
    await eventCursor(adapter).until('engine_session')
    const messages = await readMessages(context)
    const threadStart = messages.find(message => message.method === 'thread/start')
    expect(threadStart?.params).toMatchObject({
      developerInstructions: '## Starhive Task 交付\n确认后执行 starhive-task push',
    })
    await adapter.close()
  })

  it('reasoning_delta/text_delta/assistant_message/file_diff/todo/title 均经 redactionGuard 脱敏无旁路泄漏', async () => {
    const context = await newFakeContext()
    const adapter = await startAdapter(context, 'full-access', undefined, {
      titleFallbackDelayMs: 60_000,
    })
    const cursor = eventCursor(adapter)

    await adapter.send({ text: 'leak-events' })
    const events = await cursor.until('turn_finished')

    expect(JSON.stringify(events)).not.toContain(SECRET)
    expect(events.find(e => e.type === 'reasoning_delta')).toMatchObject({ text: 'think [REDACTED]' })
    expect(events.find(e => e.type === 'text_delta')).toMatchObject({ text: 'delta [REDACTED]' })
    expect(events.find(e => e.type === 'assistant_message')).toMatchObject({ text: 'final [REDACTED]' })
    expect(events.find(e => e.type === 'file_diff')).toMatchObject({
      path: 'src/a.ts',
      patch: '@@ -1 +1 @@\n+[REDACTED]\n',
    })
    expect(events.find(e => e.type === 'todo')).toMatchObject({
      items: [{ text: 'step [REDACTED]', status: 'in_progress' }],
    })
    expect(events.find(e => e.type === 'title')).toEqual({ type: 'title', title: 'title [REDACTED]' })
  })

  it('editCodexQueue(steer) 拒绝 shell/command、标记 sending（失败恢复 queued），且 peekQueued 跳过 sending 项', async () => {
    const pendingQueue = new AdapterPendingQueue({ engineLabel: 'codex', previewLimit: 500 })
    const queueSnapshots: Array<Array<{ clientMessageId: string; state: string }>> = []
    const emitted: AdapterEvent[] = []
    let steerResolver: (() => void) | null = null
    let steerRejecter: ((err: Error) => void) | null = null

    const host = {
      isClosed: () => false,
      isExitEmitted: () => false,
      getThreadId: () => 'thr-steer',
      getActiveTurnId: () => 'turn-active',
      setInterruptingForSend: () => undefined,
      request: () =>
        new Promise<unknown>((resolve, reject) => {
          steerResolver = () => resolve({})
          steerRejecter = reject
        }),
      emitEvent: (ev: AdapterEvent) => emitted.push(ev),
      emitQueue: () =>
        queueSnapshots.push(
          pendingQueue.toProtocolItems().map(i => ({ clientMessageId: i.clientMessageId, state: i.state })),
        ),
      catalogManager: { skillMap: new Map() },
      pendingQueue,
    } as unknown as CodexSessionOpsHost

    // 1) 拒绝 shell / command 消息 steer
    pendingQueue.enqueue({ text: '', shell: { command: 'ls' }, clientMessageId: 'cm-shell', delivery: 'queue' })
    pendingQueue.enqueue({ text: '', command: { name: 'review' }, clientMessageId: 'cm-cmd', delivery: 'queue' })
    await expect(editCodexQueue(host, { op: 'steer', clientMessageId: 'cm-shell', version: 1 })).rejects.toThrow(/shell or command/)
    await expect(editCodexQueue(host, { op: 'steer', clientMessageId: 'cm-cmd', version: 1 })).rejects.toThrow(/shell or command/)
    pendingQueue.cancel('cm-shell')
    pendingQueue.cancel('cm-cmd')

    // 2) 普通消息 steer：先标 sending，期间 peekQueued 跳过 sending 项；失败后 restoreQueued
    pendingQueue.enqueue({ text: 'first-steer', clientMessageId: 'cm-1', delivery: 'queue' })
    pendingQueue.enqueue({ text: 'second-queued', clientMessageId: 'cm-2', delivery: 'queue' })
    const failPromise = editCodexQueue(host, { op: 'steer', clientMessageId: 'cm-1', version: 1 })
    expect(queueSnapshots.at(-1)).toEqual([
      { clientMessageId: 'cm-1', state: 'sending' },
      { clientMessageId: 'cm-2', state: 'queued' },
    ])
    // drainNextQueued 使用 peekQueued()，跳过 sending 的 cm-1
    expect(pendingQueue.peekQueued()?.clientMessageId).toBe('cm-2')

    steerRejecter!(new Error('steer failed'))
    await expect(failPromise).rejects.toThrow(/steer failed/)
    expect(queueSnapshots.at(-1)).toEqual([
      { clientMessageId: 'cm-1', state: 'queued' },
      { clientMessageId: 'cm-2', state: 'queued' },
    ])

    // 3) 重试 steer 成功：移除队列项并发 user_message_delivered
    const okPromise = editCodexQueue(host, { op: 'steer', clientMessageId: 'cm-1', version: 1 })
    steerResolver!()
    await okPromise
    expect(pendingQueue.toProtocolItems().map(i => i.clientMessageId)).toEqual(['cm-2'])
    expect(emitted).toContainEqual({ type: 'user_message_delivered', clientMessageId: 'cm-1' })
  })

  it('buildUserInput：图片走 localImage，通用附件结构化注入文本且不进入 localImage', () => {
    const attachments: ChatAttachment[] = [
      { kind: 'image', path: '/tmp/pic.png', mimeType: 'image/png' },
      { kind: 'file', path: '/w/src/app.ts', text: 'export {}' },
      {
        kind: 'attachment',
        path: '/home/u/.cache/starhive/chat-attachments/s1/data.csv',
        name: 'data.csv',
        mimeType: 'text/csv',
        sizeBytes: 4096,
      },
    ]
    const items = buildUserInput('请核对', attachments) as Array<Record<string, unknown>>
    expect(items).toHaveLength(2)
    expect(items[0]).toEqual({ type: 'localImage', path: '/tmp/pic.png' })
    expect(items[1]).toMatchObject({ type: 'text' })
    const text = String(items[1]?.text ?? '')
    expect(text).toContain('请核对')
    expect(text).toContain('- /w/src/app.ts')
    expect(text).toContain(
      '附加的用户上传文件（已落盘，可直接读取或使用工具处理）：\n' +
        '- data.csv | text/csv | 4 KiB | /home/u/.cache/starhive/chat-attachments/s1/data.csv',
    )
    expect(text).not.toContain('/tmp/pic.png')

    const onlyGeneric = buildUserInput('', [attachments[2]!]) as Array<Record<string, unknown>>
    expect(onlyGeneric).toEqual([
      {
        type: 'text',
        text:
          '附加的用户上传文件（已落盘，可直接读取或使用工具处理）：\n' +
          '- data.csv | text/csv | 4 KiB | /home/u/.cache/starhive/chat-attachments/s1/data.csv',
      },
    ])
  })

  it('handleCodexTurnCompleted 收口丢了 item/completed 的主线程普通工具，不触碰子代理卡片（T7）', () => {
    const emitted: AdapterEvent[] = []
    const activeTools = new Map<string, CodexActiveToolRecord>()
    let activeTurnId: string | undefined = 'turn-codex-1'
    const host = {
      subagents: {
        trackCollabItem: () => undefined,
        trackSubagentActivity: () => undefined,
        trackRunningCollabCard: (ev: AdapterEvent) => ev,
        hasKnownChildren: () => false,
        reconcileAll: () => undefined,
      },
      interactions: { onServerRequestResolved: () => undefined },
      titles: { handleNotification: () => false, scheduleFallbackIfNeeded: () => undefined },
      pendingQueue: { isEmpty: () => true },
      itemStartedAt: new Map<string, number>(),
      activeTools,
      toolOutputCursors: new Map<string, number>(),
      finishedTurnIds: new Set<string>(),
      getThreadId: () => 'thr-main',
      getModel: () => 'gpt-5',
      getFirstUserPrompt: () => 'hi',
      getActiveTurnId: () => activeTurnId,
      setActiveTurnId: (id: string | undefined) => { activeTurnId = id },
      isClosed: () => false,
      isExitEmitted: () => false,
      getInterruptingForSend: () => false,
      setInterruptingForSend: () => undefined,
      getAutoDrainPaused: () => false,
      setAutoDrainPaused: () => undefined,
      getFinalAssistantText: () => 'ok',
      setFinalAssistantText: () => undefined,
      getDeltaText: () => '',
      appendDeltaText: () => undefined,
      resetDeltaText: () => undefined,
      getLastError: () => undefined,
      setLastError: () => undefined,
      getCommittedTotalUsage: () => null,
      setCommittedTotalUsage: () => undefined,
      getPendingTurnUsage: () => null,
      setPendingTurnUsage: () => undefined,
      resetTurnCompaction: () => undefined,
      markTurnStarted: () => undefined,
      pushReasoningDelta: () => undefined,
      flushReasoning: () => undefined,
      emitCompactionStarted: () => undefined,
      emitCompactionCompleted: () => undefined,
      drainNextQueued: async () => undefined,
      emitEvent: (ev: AdapterEvent) => emitted.push(ev),
      redact: (t: string) => t,
    } as unknown as CodexNotificationHost

    handleCodexNotification(host, 'item/started', {
      threadId: 'thr-main',
      turnId: 'turn-codex-1',
      item: { id: 'cmd_lost', type: 'commandExecution', command: 'echo hi', status: 'inProgress' },
    })
    handleCodexNotification(host, 'item/started', {
      threadId: 'thr-main',
      turnId: 'turn-codex-1',
      item: { id: 'collab_1', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress' },
    })
    expect(activeTools.has('cmd_lost')).toBe(true)
    expect(activeTools.has('collab_1')).toBe(false)

    handleCodexNotification(host, 'turn/completed', {
      threadId: 'thr-main',
      turn: { id: 'turn-codex-1', status: 'completed' },
    })

    expect(activeTools.size).toBe(0)
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'tool_call',
      id: 'cmd_lost',
      status: 'failed',
      output: '本轮已结束，未收到工具完成回执',
    }))
    expect(emitted.some(e => e.type === 'tool_call' && e.id === 'collab_1' && e.status === 'failed')).toBe(false)
  })
})
