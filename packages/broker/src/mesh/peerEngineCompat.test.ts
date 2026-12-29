import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FEATURE_HEADER,
  type DeviceSummary,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

import { silentLogger } from '../log.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { PeerServer } from './peerServer.js'
import { DeviceRuntime } from './peerSession.js'

function makeSummary(deviceId: string): DeviceSummary {
  return {
    deviceId,
    hostname: deviceId,
    os: 'linux',
    arch: 'x64',
    version: '0.138.0',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    caps: ['fs', 'git'],
  }
}

describe('PeerServer engines.ensure 前向兼容真实 WS 不踢断回归', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('收到已下线 omo（含历史 GitHub lockEntry）返回 UNSUPPORTED_BY_DEVICE、不触发 close(1002)，同连接后续合法 RPC 正常成功', async () => {
    const serverDir = mkdtempSync(join(tmpdir(), 'starhive-eng-compat-srv-'))
    const peerDir = mkdtempSync(join(tmpdir(), 'starhive-eng-compat-peer-'))
    temps.push(serverDir, peerDir)

    const { runtime: serverWs } = WorkspaceRuntime.initRoot({
      root: serverDir,
      label: 'nas-vm-ubuntu-proxy',
      webPassphrase: 'test-passphrase-12345',
      deviceId: 'dev-nas',
    })
    closers.push(async () => serverWs.close())
    const serverTls = serverWs.ensureTlsMaterial('127.0.0.1')

    const peerId = generateDeviceIdentity('dev-mba-m4')
    const { snapshot: peerSnap } = await serverWs.approveDevice({
      deviceId: peerId.deviceId,
      signPubKey: peerId.sign.pubKey,
      boxPubKey: peerId.box.pubKey,
      role: 'member',
      label: 'mba-m4',
    })
    const peerWs = WorkspaceRuntime.importSnapshot({
      root: peerDir,
      identity: peerId,
      snapshot: peerSnap,
    })
    closers.push(async () => peerWs.close())
    const peerTls = peerWs.ensureTlsMaterial('127.0.0.1')

    const ensureSpy = vi.fn(async () => 'accepted')
    const runtime = new DeviceRuntime({
      deviceId: serverWs.deviceId,
      home: serverDir,
      brokerRoot: serverDir,
      toolsEnv: process.env,
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: false,
      tmux: { list: async () => [] } as never,
      git: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: {
        ensure: ensureSpy,
        status: () => ({}),
        statusOf: () => ({ status: 'missing' }),
      } as never,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: null,
      localUsage: null,
      workspace: serverWs,
    })

    const peerServer = new PeerServer({
      runtime,
      tls: serverTls,
      isRevoked: id => serverWs.isRevoked(id),
      classifyPeerCert: cert => serverWs.classifyPeerCert(cert),
      getSummary: () => makeSummary(serverWs.deviceId),
      logger: silentLogger,
    })
    const listen = await peerServer.listen(['127.0.0.1'], 0)
    closers.push(() => peerServer.close())

    const ws = new WebSocket(`wss://127.0.0.1:${listen.port}/ws/peer`, {
      cert: peerTls.certPem,
      key: peerTls.keyPem,
      rejectUnauthorized: false,
      headers: {
        [FEATURE_HEADER]: 'engines.v1,engines.v2,mesh.v1',
      },
    })
    closers.push(
      () =>
        new Promise<void>(resolve => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolve()
            return
          }
          ws.once('close', () => resolve())
          ws.close()
        }),
    )

    const closeEvents: Array<{ code: number; reason: string }> = []
    ws.on('close', (code, reason) => {
      closeEvents.push({ code, reason: reason.toString('utf8') })
    })

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    const sendAndWaitRes = (frame: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting res for ${String(frame.id)}`)), 3_000)
        const onMessage = (raw: Buffer | string) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>
          if (msg.t === 'res' && msg.id === frame.id) {
            clearTimeout(timer)
            ws.off('message', onMessage)
            resolve(msg)
          }
        }
        ws.on('message', onMessage)
        ws.send(JSON.stringify(frame))
      })

    const legacyLockEntry = {
      version: '5.1.193',
      tarballUrl:
        'https://github.com/code-yeongyu/oh-my-openagent/releases/download/v5.1.193/omo-linux-x64',
      integrity: `sha256-${Buffer.alloc(32, 3).toString('base64')}`,
      bin: 'omo',
      unpackedSize: 1024,
    }

    // 1. 旧节点发送 omo + 历史 GitHub lockEntry：单帧返回 UNSUPPORTED_BY_DEVICE，不踢断连接
    const omoRes = await sendAndWaitRes({
      t: 'req',
      id: 'omo-1',
      op: 'engines.ensure',
      body: { engine: 'omo', version: '5.1.193', lockEntry: legacyLockEntry },
    })
    expect(omoRes).toMatchObject({
      t: 'res',
      id: 'omo-1',
      ok: false,
      error: { code: 'UNSUPPORTED_BY_DEVICE' },
    })
    expect(closeEvents).toEqual([])
    expect(ws.readyState).toBe(WebSocket.OPEN)
    expect(ensureSpy).not.toHaveBeenCalled()

    // 2. 已知引擎携带非白名单 lockEntry：单帧返回 BAD_REQUEST，同样不踢断连接且不调用安装器
    const badLockRes = await sendAndWaitRes({
      t: 'req',
      id: 'codex-bad-1',
      op: 'engines.ensure',
      body: { engine: 'codex', version: '0.172.0', lockEntry: legacyLockEntry },
    })
    expect(badLockRes).toMatchObject({
      t: 'res',
      id: 'codex-bad-1',
      ok: false,
      error: { code: 'BAD_REQUEST' },
    })
    expect(closeEvents).toEqual([])
    expect(ensureSpy).not.toHaveBeenCalled()

    // 3. 同一 WS 连接后续合法 RPC 正常成功
    const okRes = await sendAndWaitRes({
      t: 'req',
      id: 'ok-1',
      op: 'session.list',
      body: {},
    })
    expect(okRes).toEqual({
      t: 'res',
      id: 'ok-1',
      ok: true,
      body: { sessions: [] },
    })
    expect(closeEvents).toEqual([])
    expect(ws.readyState).toBe(WebSocket.OPEN)
  })
})
