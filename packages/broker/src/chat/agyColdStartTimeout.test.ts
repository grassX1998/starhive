import { execFile } from 'node:child_process'
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BROKER_FEATURES, type BrokerReqOp, type DeviceSummary } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import type { MtlsPeerPool } from '../mesh/peerPool.js'
import { defaultTimeoutForMeshOp, MeshPeerRouter } from '../mesh/peerRouter.js'
import type { DeviceRuntime, PeerSession } from '../mesh/peerSession.js'
import { createNoopPeerPoolCallbacks } from '../mesh/subtaskTransport.js'
import { createAgyAdapter } from './adapters/agy.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentRuntimeProvider } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { createChatManager, type ChatManager } from './manager.js'

/** 模拟 session/new 延迟的 AGY ACP 子进程：延迟时长由 FAKE_AGY_INIT_DELAY_MS 控制。 */
const SLOW_AGY_SCRIPT = String.raw`#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
const readline = require('node:readline')

const logPath = process.env.FAKE_AGY_LOG
const delayMs = Number(process.env.FAKE_AGY_INIT_DELAY_MS || '0')
const sessionId = 'agy-slow-session-1'

function log(entry) {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\n')
}
function send(value) {
  process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, value)) + '\n')
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  log({ method: msg.method, id: msg.id })
  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'agy', version: '1.5.14-test' },
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    setTimeout(() => {
      send({
        id: msg.id,
        result: {
          sessionId,
          models: {
            availableModels: [{ modelId: 'm-high', name: 'M (High)' }],
            currentModelId: 'm-high',
          },
          modes: {
            currentModeId: 'default',
            availableModes: [{ id: 'default', name: 'Default' }],
          },
        },
      })
    }, delayMs)
    return
  }
  if (msg.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
      },
    })
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`

class InProcessAgyLauncher implements AgentHostLauncher {
  private readonly hosts = new Map<string, AgentHostHandle>()

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.hosts.has(input.chatId)) return
    const host = startAgentHost({
      chatId: input.chatId,
      root: input.root,
      adapterFactory: () => createAgyAdapter(),
      logger: silentLogger,
      checkLock: false,
      connectRetryMs: 25,
    })
    this.hosts.set(input.chatId, host)
  }

  async stop(chatId: string): Promise<void> {
    this.hosts.get(chatId)?.hardStop()
    this.hosts.delete(chatId)
  }

  async isAlive(chatId: string): Promise<boolean> {
    return this.hosts.has(chatId)
  }

  stopAll(): void {
    for (const host of this.hosts.values()) host.hardStop()
    this.hosts.clear()
  }
}

const dirs: string[] = []
const managers: ChatManager[] = []
const launchers: InProcessAgyLauncher[] = []

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

async function createRepo(): Promise<string> {
  const dir = await newDir('starhive-agy-cold-repo-')
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 'test@example.com'])
  await runGit(dir, ['config', 'user.name', 'Test'])
  await writeFile(join(dir, 'README.md'), 'hello\n')
  await runGit(dir, ['add', '--', 'README.md'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
  return dir
}

async function createFakeAgyBinary(dir: string): Promise<string> {
  const binPath = join(dir, 'fake-agy')
  await writeFile(binPath, SLOW_AGY_SCRIPT, 'utf8')
  await chmod(binPath, 0o755)
  return binPath
}

function createLocalRouter(manager: ChatManager, selfDeviceId = 'self-dev'): MeshPeerRouter {
  const runtime = {
    createSession: () =>
      ({
        negotiated: BROKER_FEATURES,
        hasFeature: () => true,
        dispatch: (frame: { op: string; body: unknown }) => manager.dispatch(frame.op, frame.body),
        writeTerminal: () => false,
      }) as unknown as PeerSession,
    deps: { projects: null },
  } as unknown as DeviceRuntime

  const selfSummary: DeviceSummary = {
    deviceId: selfDeviceId,
    hostname: 'self-host',
    os: 'linux',
    arch: 'x64',
    version: '0.0.0-test',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    caps: ['chat', 'git'],
    tools: { codex: false, claude: false, opencode: false },
  }

  return new MeshPeerRouter({
    selfDeviceId,
    runtime,
    getSelfSummary: () => selfSummary,
    pool: {
      isOnline: () => false,
      hasCap: () => false,
      hasFeature: () => false,
      currentGen: () => undefined,
      getSummary: () => undefined,
      listSummaries: () => [],
    } as unknown as MtlsPeerPool,
    callbacks: createNoopPeerPoolCallbacks(),
  })
}

async function readLoggedMethods(logPath: string): Promise<string[]> {
  try {
    const raw = await readFile(logPath, 'utf8')
    return raw
      .split('\n')
      .filter(Boolean)
      .map(line => (JSON.parse(line) as { method?: string }).method ?? '')
  } catch {
    return []
  }
}

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop().catch(() => undefined)
  for (const launcher of launchers.splice(0)) launcher.stopAll()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

describe('MeshPeerRouter long timeout policy & AGY cold-start resilience', () => {
  it.each<[BrokerReqOp, number]>([
    ['chat.send', 120_000],
    ['chat.catalog', 120_000],
    ['chat.setModel', 120_000],
    ['chat.setMode', 120_000],
    ['chat.compact', 120_000],
    ['chat.mcp', 120_000],
    ['chat.fork', 120_000],
    ['chat.rewindFiles', 120_000],
    ['chat.revert', 120_000],
    ['subtask.dispatch', 120_000],
    ['task.create', 180_000],
    ['subtask.create', 180_000],
  ])('defaultTimeoutForMeshOp(%s) returns %d ms', (op, expected) => {
    expect(defaultTimeoutForMeshOp(op)).toBe(expected)
    expect(defaultTimeoutForMeshOp(op, 2_000)).toBe(2_000)
  })

  it('经 MeshPeerRouter 触发 session/new 延迟 20s 的 AGY chat.send 与 task.create 均成功且保留 worktree', async () => {
    const root = await newDir('starhive-agy-cold-root-')
    const repo = await createRepo()
    const binPath = await createFakeAgyBinary(root)
    const logPath = join(root, 'agy-20s.log')
    const launcher = new InProcessAgyLauncher()
    launchers.push(launcher)

    const runtimeProvider: AgentRuntimeProvider = {
      async resolve(engine) {
        return {
          engine,
          version: '1.5.14-test',
          binPath,
          configDir: root,
          configRev: 1,
          env: {
            FAKE_AGY_LOG: logPath,
            FAKE_AGY_INIT_DELAY_MS: '20000',
          },
        }
      },
    }

    const manager = createChatManager({
      root,
      home: root,
      git: createGitManager({ worktreesDir: join(root, 'worktrees') }),
      worktreesDir: join(root, 'worktrees'),
      runtimeProvider,
      launcher,
      sink: { sendEvent: () => true },
      logger: silentLogger,
      systemEnginesAllowed: () => true,
    })
    managers.push(manager)
    const router = createLocalRouter(manager)

    const { chatId } = await router.request('self-dev', 'chat.create', {
      engine: 'agy',
      cwd: repo,
    })

    // 并行触发 chat.send 与 task.create，双方均经历 20s session/new（突破旧 10s/15s 上限）
    const [, taskRes] = await Promise.all([
      router.request('self-dev', 'chat.send', {
        chatId,
        text: 'cold-start-chat-send',
      }),
      router.request('self-dev', 'task.create', {
        opId: 'op-agy-cold-20s',
        projectPath: repo,
        engine: 'agy',
        initialInput: {
          clientMessageId: 'msg-cold-task-1',
          text: 'cold-start-task-prompt',
        },
      }),
    ])

    expect(taskRes.worktree?.path).toBeDefined()
    const wtStat = await lstat(taskRes.worktree!.path)
    expect(wtStat.isDirectory()).toBe(true)

    await vi.waitFor(
      async () => {
        const methods = await readLoggedMethods(logPath)
        expect(methods.filter(m => m === 'session/new')).toHaveLength(2)
        expect(methods.filter(m => m === 'session/prompt')).toHaveLength(2)
      },
      { timeout: 5_000 },
    )
  }, 45_000)

  it('显式超时取消后 agent-host 丢弃滞留 send，不会发生延迟幽灵发送', async () => {
    const root = await newDir('starhive-agy-ghost-root-')
    const binPath = await createFakeAgyBinary(root)
    const logPath = join(root, 'agy-ghost.log')
    const launcher = new InProcessAgyLauncher()
    launchers.push(launcher)

    const runtimeProvider: AgentRuntimeProvider = {
      async resolve(engine) {
        return {
          engine,
          version: '1.5.14-test',
          binPath,
          configDir: root,
          configRev: 1,
          env: {
            FAKE_AGY_LOG: logPath,
            FAKE_AGY_INIT_DELAY_MS: '1200',
          },
        }
      },
    }

    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher,
      sink: { sendEvent: () => true },
      logger: silentLogger,
      systemEnginesAllowed: () => true,
      hostOpTimeoutMs: 300,
    })
    managers.push(manager)
    const router = createLocalRouter(manager)

    const { chatId } = await router.request('self-dev', 'chat.create', {
      engine: 'agy',
      cwd: root,
    })

    await expect(
      router.request('self-dev', 'chat.send', {
        chatId,
        text: 'should-be-cancelled-before-prompt',
      }),
    ).rejects.toThrow(/timed out/i)

    // 等待 fake AGY 完成 1200ms 的 session/new，确认不会延迟执行滞留的 session/prompt
    await new Promise(resolve => setTimeout(resolve, 1_500))
    const methods = await readLoggedMethods(logPath)
    expect(methods).toContain('session/new')
    expect(methods).not.toContain('session/prompt')
  }, 15_000)
})
