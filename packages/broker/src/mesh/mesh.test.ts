import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BROKER_FEATURES, type BrokerEvtBody, type BrokerEvtOp } from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { LocalControlServer, sendControlCommand } from './controlSocket.js'
import { LocalProjectsStore, normalizeLocalProjectPath } from './localProjects.js'
import { LocalUsageStore } from './localUsage.js'
import { DeviceRuntime } from './peerSession.js'

describe('Phase 1 broker local stores & control socket', () => {
  const dirs: string[] = []
  const servers: LocalControlServer[] = []

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'sh-p1-'))
    dirs.push(dir)
    return dir
  }

  it('persists local projects idempotently and merges migrated projects', () => {
    const root = makeDir()
    expect(normalizeLocalProjectPath('/home/user/repo///')).toBe('/home/user/repo')
    expect(normalizeLocalProjectPath('/')).toBe('/')

    const store = new LocalProjectsStore(root)
    const changes: number[] = []
    store.onChange(items => changes.push(items.length))

    const added = store.add('/home/user/app/', '2026-11-25T10:00:00.000Z')
    expect(added.changed).toBe(true)
    expect(added.project.path).toBe('/home/user/app')
    expect(store.add('/home/user/app', '2026-11-25T11:00:00.000Z').changed).toBe(false)

    // Reload from disk
    const reloaded = new LocalProjectsStore(root)
    expect(reloaded.list()).toEqual([{ path: '/home/user/app', addedAt: '2026-11-25T10:00:00.000Z' }])

    expect(
      reloaded.mergeFromRemote([
        { path: '/home/user/app', addedAt: '2026-11-20T00:00:00.000Z' },
        { path: '/home/user/other', addedAt: '2026-11-21T00:00:00.000Z' },
      ]),
    ).toBe(true)
    expect(reloaded.list().map(p => p.path)).toEqual(['/home/user/other', '/home/user/app'])

    expect(reloaded.remove('/home/user/other')).toBe(true)
    expect(reloaded.list().map(p => p.path)).toEqual(['/home/user/app'])
    expect(changes).toEqual([1])
  })

  it('persists and queries local usage ledger by sinceMs', async () => {
    const root = makeDir()
    const usage = new LocalUsageStore(root)
    usage.record({
      chatId: 'chat12345678',
      seq: 1,
      ts: '2026-11-24T00:00:00.000Z',
      cwd: '/repo',
      engine: 'claude',
      authMode: 'provider',
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 150,
    })
    usage.record({
      chatId: 'chat12345678',
      seq: 2,
      ts: '2026-11-25T12:00:00.000Z',
      cwd: '/repo',
      engine: 'claude',
      authMode: 'provider',
      inputTokens: 200,
      outputTokens: 80,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 280,
    })
    await usage.flush()

    const reloaded = new LocalUsageStore(root)
    const all = await reloaded.query()
    expect(all).toHaveLength(2)
    const recent = await reloaded.query(Date.parse('2026-11-25T00:00:00.000Z'))
    expect(recent).toHaveLength(1)
    expect(recent[0]?.seq).toBe(2)
  })

  it('handles local CLI control commands over 0600 Unix domain socket', async () => {
    const root = makeDir()
    const srv = new LocalControlServer({
      root,
      handler: (action, params) => ({ echo: action, params }),
    })
    servers.push(srv)
    await srv.listen()

    const res = await sendControlCommand<{ echo: string; params: Record<string, unknown> }>(
      root,
      'web.enable',
      { bind: 'loopback', port: 8443 },
    )
    expect(res).toEqual({ echo: 'web.enable', params: { bind: 'loopback', port: 8443 } })
  })

  it('fans out live summary-affecting chat events to unsubscribed chat.v2 peer sessions', async () => {
    const runtime = new DeviceRuntime({
      deviceId: 'dev-a',
      home: '/tmp',
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: true,
      tmux: {} as never,
      git: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: null,
      localUsage: null,
    })
    const sent: Array<{ op: BrokerEvtOp; body: unknown }> = []
    const session = runtime.createSession({
      peerDeviceId: 'dev-b',
      negotiated: BROKER_FEATURES,
      sink: {
        sendEvent: <Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>) => {
          sent.push({ op, body })
          return true
        },
        sendBinary: () => undefined,
        bufferedAmount: () => 0,
      },
    })

    // 未订阅该 chatId 时，高频 text_delta 与定向回放帧不扇出；但影响侧栏状态的 turn_state / question_res 应扇出。
    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 1,
      event: { type: 'text_delta', text: 'hello' },
    })
    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 2,
      subscriptionId: 'sub-other',
      event: { type: 'turn_state', state: 'running', turnId: 't1' },
    })
    expect(sent).toHaveLength(0)

    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 3,
      event: { type: 'turn_state', state: 'running', turnId: 't1' },
    })
    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 4,
      event: { type: 'question_res', requestId: 'abcd1234-1', status: 'answered', by: 'user' },
    })
    expect(sent).toHaveLength(2)
    expect(sent.map(item => (item.body as BrokerEvtBody<'chat.event'>).event.type)).toEqual([
      'turn_state',
      'question_res',
    ])
    await session.close()
  })
})
