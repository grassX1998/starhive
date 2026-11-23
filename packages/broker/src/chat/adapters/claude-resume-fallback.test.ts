import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import type { AdapterEvent, EngineRuntime } from '../contracts.js'
import { createClaudeAdapter } from './claude.js'
import { ClaudeCatalogStore } from './claude/catalog.js'
import type { SpawnLike } from './claude/types.js'

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null

  constructor() {
    super()
    this.stdin.once('finish', () => {
      if (this.exitCode === null) {
        this.exitCode = 0
        this.emit('close', 0, null)
      }
    })
  }

  kill(): boolean {
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('close', 0, null)
    }
    return true
  }
}

function makeRuntime(): EngineRuntime {
  return {
    engine: 'claude',
    binPath: '/usr/local/bin/claude',
    configDir: '/tmp/claude-test-cfg',
    env: {},
    version: '2.1.330',
    configRev: 1,
  }
}

describe('ClaudeAdapter --resume 失效自愈与无头命令过滤', () => {
  it('catalog 自动过滤 /resume 等仅 TUI 可用的斜杠命令', () => {
    const store = new ClaudeCatalogStore(() => undefined)
    store.setRichCommands([
      { name: 'compact', description: '压缩上下文', builtin: true },
      { name: 'resume', description: '恢复对话', builtin: true },
      { name: 'login', description: '登录', builtin: true },
      { name: 'custom', description: '自定义命令' },
    ])
    const names = (store.buildCatalog().commands ?? []).map(cmd => cmd.name)
    expect(names).toEqual(['compact', 'custom'])
  })

  it('带无效 resumeId 退出并报 No conversation found 时自动去掉 --resume 重拉一次', async () => {
    const spawns: Array<{ args: readonly string[]; child: FakeChild }> = []
    const spawnImpl: SpawnLike = (_cmd, args) => {
      const child = new FakeChild()
      spawns.push({ args: [...args], child })
      return child as unknown as ChildProcessWithoutNullStreams
    }

    const adapter = createClaudeAdapter({ spawn: spawnImpl })
    const abort = new AbortController()
    const events: AdapterEvent[] = []
    const consume = (async () => {
      for await (const event of adapter.events()) {
        events.push(event)
      }
    })()

    await adapter.start({
      chatId: 'chat-resume-recover',
      cwd: '/tmp/repo',
      mode: 'bypassPermissions',
      resumeId: 'missing-session-id',
      runtime: makeRuntime(),
      signal: abort.signal,
    })

    expect(spawns).toHaveLength(1)
    expect(spawns[0]!.args).toContain('--resume')
    expect(spawns[0]!.args).toContain('missing-session-id')

    // 首次带 --resume 启动失败退出
    spawns[0]!.child.stderr.write('No conversation found with session ID: missing-session-id\n')
    spawns[0]!.child.exitCode = 1
    spawns[0]!.child.emit('close', 1, null)

    // 自动以无 --resume 重拉第二次，且不上报 error / exited
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(spawns).toHaveLength(2)
    expect(spawns[1]!.args).not.toContain('--resume')
    expect(events.some(e => e.type === 'error')).toBe(false)
    expect(events.some(e => e.type === 'exited')).toBe(false)
    expect(events).toContainEqual({ type: 'anchor_generation', reason: 'rebuild' })

    // 第二次正常 init 并上报新的 session_id
    spawns[1]!.child.stdout.write(
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fresh-sess-2', slash_commands: ['compact', 'resume'] })}\n`,
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(events).toContainEqual({ type: 'engine_session', resumeId: 'fresh-sess-2' })

    await adapter.close()
    await consume
  })
})
