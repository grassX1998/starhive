import './ensure-build.js'

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { waitFor, WsClient, type TerminalBinary } from './test-utils.js'
import {
  buildSystemBundles,
  startSystemStack,
  type StartStackOptions,
  type SystemBundles,
  type SystemStack,
} from './system-e2e-utils.js'

// 系统级热更新 e2e：真实 build-release 制品 + 真实 launcher + 真实 gateway/broker。
// 时限全部注入短值：launcher 确认期、gateway 心跳/在线阈值；每个用例独立 root/端口。

let baseDir: string
let bundles: SystemBundles

beforeAll(async () => {
  baseDir = mkdtempSync(join(tmpdir(), 'starhive-system-bundles-'))
  bundles = await buildSystemBundles(baseDir)
}, 300_000)

afterAll(() => {
  if (baseDir !== undefined) rmSync(baseDir, { recursive: true, force: true })
})

function connectUi(stack: SystemStack): Promise<WsClient> {
  return WsClient.connect(`${stack.url.replace(/^http/, 'ws')}/ws/ui`, {
    cookie: stack.cookie,
    origin: stack.url,
  })
}

function tmux(stack: SystemStack, args: string[]): string {
  return execFileSync('tmux', ['-L', stack.tmuxSocket, '-f', '/dev/null', ...args], {
    encoding: 'utf8',
  })
}

function sendKeys(stack: SystemStack, session: string, text: string): void {
  tmux(stack, ['send-keys', '-t', session, text, 'Enter'])
}

function capturePane(stack: SystemStack, session: string): string {
  return tmux(stack, ['capture-pane', '-p', '-t', session])
}

const ANSI_PATTERNS = [
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g,
  /\x1bP[^\x1b]*\x1b\\/g,
  /\x1b[()][0-9A-Za-z]/g,
  /\x1b\[[0-?]*[ -/]*[@-~]/g,
  /\x1b[@-Z\\-_]/g,
]

function normalizeTerminal(input: string): string {
  let output = input
  for (const pattern of ANSI_PATTERNS) output = output.replace(pattern, '')
  return output.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

async function collectTerminal(ui: WsClient, marker: string, timeoutMs: number): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const message: TerminalBinary = await ui.nextBinary(
        () => true,
        Math.min(250, Math.max(1, deadline - Date.now())),
      )
      text += decoder.decode(message.payload, { stream: true })
      if (normalizeTerminal(text).includes(marker)) return text
    } catch {
      // 片段之间可能暂时没有数据；继续等到 deadline。
    }
  }
  throw new Error(`terminal output did not contain ${marker}; got: ${normalizeTerminal(text).slice(-400)}`)
}

function brokerConnGen(stack: SystemStack): number | undefined {
  const matches = [...stack.readLauncherOutput('broker').matchAll(/hello accepted: connGen=(\d+)/g)]
  const last = matches.at(-1)
  return last === undefined ? undefined : Number(last[1])
}

function brokerHelloCount(stack: SystemStack): number {
  return [...stack.readLauncherOutput('broker').matchAll(/hello accepted: connGen=(\d+)/g)].length
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

async function waitDevice(
  stack: SystemStack,
  predicate: (device: { status: string; version: string; configRev?: number }) => boolean,
  timeoutMs = 15000,
): Promise<{ status: string; version: string; configRev?: number }> {
  return waitFor(
    async () => {
      try {
        const device = await stack.device()
        return device !== undefined && predicate(device) ? device : undefined
      } catch {
        return undefined
      }
    },
    { timeoutMs, intervalMs: 100, label: 'device condition' },
  )
}

function readTxn(root: string): { phase: string; txnId: string } {
  return JSON.parse(readFileSync(join(root, 'state', 'update-txn.json'), 'utf8')) as {
    phase: string
    txnId: string
  }
}

async function withStack(
  options: StartStackOptions,
  body: (stack: SystemStack) => Promise<void>,
): Promise<void> {
  const stack = await startSystemStack(options)
  try {
    await body(stack)
  } finally {
    await stack.stop()
  }
}

describe('system hot update e2e (real gateway + real broker + real launcher)', () => {
  it(
    '10. broker 热更新：succeeded、设备 v2、tmux 会话/pid 不变、/ws/ui 重连看到标记',
    async () => {
      await withStack({ bundles }, async stack => {
        const session = await stack.createSession({
          kind: 'shell',
          cwd: stack.brokerRoot,
          name: 'keep',
        })
        const sessionPid = session.pid
        expect(sessionPid).toBeGreaterThan(0)

        const marker = `MARKER-${Date.now()}`
        sendKeys(stack, 'keep', `echo ${marker}`)
        await waitFor(() => (capturePane(stack, 'keep').includes(marker) ? true : undefined), {
          timeoutMs: 3000,
          label: 'shell marker',
        })

        const ui = await connectUi(stack)
        ui.sendRequest('open-1', 'term.open', {
          deviceId: stack.deviceId,
          session: 'keep',
          cols: 100,
          rows: 30,
        })
        const opened = await ui.nextResponse('open-1', 5000)
        expect(opened.ok).toBe(true)

        await stack.uploadArtifact('broker', bundles.v2.broker)
        const update = await stack.triggerUpdate(stack.deviceId, bundles.v2.broker.version)

        const closed = await ui.nextEvent('term.closed', 20000)
        expect(closed.body.reason).toBe('broker_updating')

        const finished = await stack.waitUpdate(update.updateId, ['succeeded'], 30000)
        expect(finished).toMatchObject({ target: stack.deviceId, status: 'succeeded' })

        await waitDevice(
          stack,
          device => device.status === 'online' && device.version === bundles.v2.broker.version,
        )
        const kept = (await stack.sessions()).find(item => item.name === 'keep')
        expect(kept?.pid).toBe(sessionPid)
        expect(capturePane(stack, 'keep')).toContain(marker)

        ui.sendRequest('open-2', 'term.open', {
          deviceId: stack.deviceId,
          session: 'keep',
          cols: 100,
          rows: 30,
        })
        const reopened = await ui.nextResponse('open-2', 5000)
        expect(reopened.ok).toBe(true)
        const output = await collectTerminal(ui, marker, 10000)
        expect(normalizeTerminal(output)).toContain(marker)
        ui.close()
      })
    },
    60_000,
  )

  it(
    '11. broker 回滚：坏版本自动回到 v1，记录 rolled_back，设备重新 online',
    async () => {
      await withStack({ bundles }, async stack => {
        await stack.uploadArtifact('broker', bundles.badBroker)
        const update = await stack.triggerUpdate(stack.deviceId, bundles.badBroker.version)
        const finished = await stack.waitUpdate(
          update.updateId,
          ['rolled_back', 'failed', 'halted'],
          40000,
        )
        expect(finished.status).toBe('rolled_back')

        await waitDevice(
          stack,
          device => device.status === 'online' && device.version === bundles.v1.broker.version,
        )
        expect(stack.currentTarget('broker')).toBe(`releases/${bundles.v1.broker.version}`)
        expect(readTxn(stack.brokerRoot).phase).toBe('rolled_back')
      })
    },
    60_000,
  )

  it(
    '12. gateway 热更新：DB 行保留、broker 重连 connGen 变化、/ws/ui resume 看到 tmux 标记',
    async () => {
      await withStack({ bundles }, async stack => {
        const session = await stack.createSession({
          kind: 'shell',
          cwd: stack.hubRoot,
          name: 'keep',
        })
        const sessionPid = session.pid
        const marker = `MARKER-${Date.now()}`
        sendKeys(stack, 'keep', `echo ${marker}`)
        await waitFor(() => (capturePane(stack, 'keep').includes(marker) ? true : undefined), {
          timeoutMs: 3000,
          label: 'shell marker',
        })

        const connBefore = brokerConnGen(stack)
        if (connBefore === undefined) throw new Error('broker did not report connGen before update')
        expect(connBefore).toBeGreaterThan(0)
        const hellosBefore = brokerHelloCount(stack)

        await stack.uploadArtifact('gateway', bundles.v2.gateway)
        const update = await stack.triggerUpdate('gateway', bundles.v2.gateway.version)
        const finished = await stack.waitUpdate(update.updateId, ['succeeded'], 60000)
        expect(finished).toMatchObject({ target: 'gateway', status: 'succeeded' })
        expect(stack.currentTarget('gateway')).toBe(`releases/${bundles.v2.gateway.version}`)

        const rows = stack.query<{ id: string }>('SELECT id FROM devices')
        expect(rows.map(row => row.id)).toContain(stack.deviceId)

        // connGen 已持久化播种，gateway 重启后 broker 新连接必须拿到严格更大的值。
        await waitFor(
          () => {
            if (brokerHelloCount(stack) <= hellosBefore) return undefined
            const current = brokerConnGen(stack)
            return current !== undefined && current > connBefore ? current : undefined
          },
          { timeoutMs: 20000, intervalMs: 100, label: 'broker reconnect with a larger connGen' },
        )
        await waitDevice(stack, device => device.status === 'online')

        const ui = await connectUi(stack)
        ui.sendRequest('resume-1', 'resume', {
          terminals: [{ deviceId: stack.deviceId, session: 'keep', cols: 100, rows: 30 }],
        })
        const resumed = await ui.nextResponse('resume-1', 10000)
        expect(resumed.ok).toBe(true)
        expect(resumed.body.terminals).toHaveLength(1)
        const output = await collectTerminal(ui, marker, 10000)
        expect(normalizeTerminal(output)).toContain(marker)
        ui.close()

        const kept = (await stack.sessions()).find(item => item.name === 'keep')
        expect(kept?.pid).toBe(sessionPid)
        expect(capturePane(stack, 'keep')).toContain(marker)
      })
    },
    90_000,
  )

  it(
    '13. gateway 回滚：selfcheck 通过但启动不 ready，自动回 v1、rolled_back、broker 重新 online',
    async () => {
      await withStack({ bundles }, async stack => {
        await stack.uploadArtifact('gateway', bundles.badGateway)
        const update = await stack.triggerUpdate('gateway', bundles.badGateway.version)
        const finished = await stack.waitUpdate(
          update.updateId,
          ['rolled_back', 'failed', 'halted'],
          60000,
        )
        expect(finished.status).toBe('rolled_back')
        expect(stack.currentTarget('gateway')).toBe(`releases/${bundles.v1.gateway.version}`)

        await waitDevice(stack, device => device.status === 'online')
        const rows = stack.query<{ id: string }>('SELECT id FROM devices')
        expect(rows.map(row => row.id)).toContain(stack.deviceId)
        expect(readTxn(stack.hubRoot).phase).toBe('rolled_back')
      })
    },
    90_000,
  )

  it(
    '14. 热加载：PUT /api/config 后 5s 内设备 applied rev 更新、心跳间隔变化、connGen 不变',
    async () => {
      await withStack({ bundles, heartbeatIntervalMs: 200 }, async stack => {
        const ui = await connectUi(stack)
        const connBefore = await waitFor(() => brokerConnGen(stack), {
          timeoutMs: 5000,
          intervalMs: 50,
          label: 'broker hello accepted connGen',
        })
        expect(connBefore).toBeGreaterThan(0)

        const before = (await (await stack.api('/api/config')).json()) as { rev: number }
        const response = await stack.api('/api/config', {
          method: 'PUT',
          body: { params: { heartbeatIntervalMs: 800 } },
        })
        expect(response.status).toBe(200)
        const after = (await response.json()) as { rev: number; params: { heartbeatIntervalMs: number } }
        expect(after.rev).toBeGreaterThan(before.rev)
        expect(after.params.heartbeatIntervalMs).toBe(800)

        await waitFor(
          async () => {
            try {
              const device = await stack.device()
              return device?.configRev === after.rev ? device : undefined
            } catch {
              return undefined
            }
          },
          { timeoutMs: 5000, intervalMs: 100, label: `device applied config rev ${after.rev}` },
        )

        // 丢弃切换前积压的 device.status，再按新心跳间隔采样 3s。
        ui.textQueue.splice(0, ui.textQueue.length)
        const timestamps: number[] = []
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          try {
            await ui.nextEvent('device.status', Math.max(1, deadline - Date.now()))
            timestamps.push(Date.now())
          } catch {
            if (Date.now() >= deadline) break
          }
        }
        const gaps: number[] = []
        for (let index = 1; index < timestamps.length; index += 1) {
          gaps.push((timestamps[index] as number) - (timestamps[index - 1] as number))
        }
        expect(gaps.length).toBeGreaterThan(0)
        const median = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] as number
        expect(median).toBeGreaterThanOrEqual(500)
        expect(brokerConnGen(stack)).toBe(connBefore)
        ui.close()
      })
    },
    30_000,
  )

  it(
    '17. 互斥与幂等：broker 升级中 gateway 自升级 409；同设备连点返回同一 updateId',
    async () => {
      await withStack({ bundles }, async stack => {
        await stack.uploadArtifact('broker', bundles.v2.broker)
        await stack.uploadArtifact('gateway', bundles.v2.gateway)

        const exec = await stack.api(`/api/devices/${encodeURIComponent(stack.deviceId)}/exec`, {
          method: 'POST',
          body: { cmd: 'sleep 2' },
        })
        expect(exec.status).toBe(200)

        const update = await stack.triggerUpdate(stack.deviceId, bundles.v2.broker.version)
        const duplicate = await stack.triggerUpdate(stack.deviceId, bundles.v2.broker.version)
        expect(duplicate.updateId).toBe(update.updateId)

        const conflict = await stack.api('/api/updates', {
          method: 'POST',
          body: { target: 'gateway', version: bundles.v2.gateway.version },
        })
        expect(conflict.status).toBe(409)
        const body = (await conflict.json()) as { error: { code: string } }
        expect(body.error.code).toBe('CONFLICT')

        const finished = await stack.waitUpdate(update.updateId, ['succeeded'], 30000)
        expect(finished.status).toBe('succeeded')
      })
    },
    40_000,
  )

  it(
    '18. 升级中断线：drain 期间断开 broker WS，exec 立即被杀，升级完成并成功对账',
    async () => {
      await withStack({ bundles, useBrokerProxy: true, drainMs: 5000 }, async stack => {
        await stack.uploadArtifact('broker', bundles.v2.broker)
        const pgidFile = join(stack.baseDir, 'exec.pgid')
        const exec = await stack.api(`/api/devices/${encodeURIComponent(stack.deviceId)}/exec`, {
          method: 'POST',
          body: { cmd: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30` },
        })
        expect(exec.status).toBe(200)
        const pgid = await waitFor(
          () => {
            try {
              const value = Number.parseInt(readFileSync(pgidFile, 'utf8').trim(), 10)
              return Number.isSafeInteger(value) && value > 0 ? value : undefined
            } catch {
              return undefined
            }
          },
          { timeoutMs: 3000, intervalMs: 50, label: 'exec pgid' },
        )

        const update = await stack.triggerUpdate(stack.deviceId, bundles.v2.broker.version)
        await waitFor(
          async () => {
            try {
              const response = await stack.api(`/api/updates/${encodeURIComponent(update.updateId)}`)
              if (response.status !== 200) return undefined
              const current = ((await response.json()) as {
                update: { detail?: string }
              }).update
              // UpdateRecord DTO 不暴露 phase；onUpdateProgress 把 phase 写进 detail。
              return current.detail === 'draining' ? current : undefined
            } catch {
              return undefined
            }
          },
          { timeoutMs: 10000, intervalMs: 50, label: 'broker update draining' },
        )

        stack.dropBrokerConnections()
        await waitFor(() => (isProcessGroupAlive(pgid) ? undefined : true), {
          timeoutMs: 5000,
          intervalMs: 50,
          label: 'exec process group killed on disconnect',
        })

        const finished = await stack.waitUpdate(update.updateId, ['succeeded'], 30000)
        expect(finished.status).toBe('succeeded')
        await waitDevice(
          stack,
          device => device.status === 'online' && device.version === bundles.v2.broker.version,
        )
      })
    },
    60_000,
  )
})
