import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DeviceSummary } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkspaceRuntime } from '../workspace/runtime.js'
import { dispatchBrokerControlAction } from './clientMeshHelpers.js'
import {
  controlEndpointFilePath,
  createRandomControlPipePath,
  LocalControlServer,
  readControlEndpointFile,
  sanitizeControlPeerDevice,
  sendControlCommand,
  verifyControlToken,
  type ControlAction,
  type ControlPeerDevicesResponse,
} from './controlSocket.js'

function sendRawLine(socketPath: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buf = ''
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', chunk => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx === -1) return
      socket.destroy()
      resolve(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>)
    })
    socket.once('error', reject)
  })
}

describe('LocalControlServer Named Pipe token authentication', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('derives random unpredictable Windows Named Pipe names per listen', () => {
    const a = createRandomControlPipePath('/tmp/starhive-win-a')
    const b = createRandomControlPipePath('/tmp/starhive-win-a')
    expect(a).toMatch(/^\\\\\.\\pipe\\starhive-control-[0-9a-f]{12}-[0-9a-f]{16}$/)
    expect(b).toMatch(/^\\\\\.\\pipe\\starhive-control-[0-9a-f]{12}-[0-9a-f]{16}$/)
    expect(a).not.toBe(b)
  })

  it('writes 0600 control.endpoint.json, rejects missing/wrong token with UNAUTHORIZED, accepts valid token, and cleans up on close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-ctrl-auth-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const handler = vi.fn(async (action: string) => ({ action, ok: true }))
    const server = new LocalControlServer({
      root,
      handler,
      requireTokenAuth: true,
    })
    await server.listen()
    cleanups.push(() => server.close())

    const endpointFile = controlEndpointFilePath(root)
    expect(existsSync(endpointFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(endpointFile).mode & 0o777).toBe(0o600)
    }

    const descriptor = readControlEndpointFile(root)
    expect(descriptor).not.toBeNull()
    expect(descriptor!.endpoint).toBe(server.path)
    expect(descriptor!.token).toMatch(/^[0-9a-f]{64}$/)
    expect(verifyControlToken(descriptor!.token, descriptor!.token)).toBe(true)
    expect(verifyControlToken('wrong', descriptor!.token)).toBe(false)
    expect(verifyControlToken(undefined, descriptor!.token)).toBe(false)

    // Missing token -> UNAUTHORIZED without invoking handler
    const resNoAuth = await sendRawLine(server.path, { id: '1', action: 'web.status' })
    expect(resNoAuth).toEqual({ id: '1', ok: false, error: 'UNAUTHORIZED' })
    expect(handler).not.toHaveBeenCalled()

    // Wrong token -> UNAUTHORIZED without invoking handler
    const resBadAuth = await sendRawLine(server.path, {
      id: '2',
      action: 'web.status',
      auth: '0'.repeat(64),
    })
    expect(resBadAuth).toEqual({ id: '2', ok: false, error: 'UNAUTHORIZED' })
    expect(handler).not.toHaveBeenCalled()

    // Client helper automatically loads control.endpoint.json and sends valid token
    const result = await sendControlCommand<{ action: string; ok: boolean }>(root, 'web.status')
    expect(result).toEqual({ action: 'web.status', ok: true })
    expect(handler).toHaveBeenCalledTimes(1)

    const rawFile = JSON.parse(readFileSync(endpointFile, 'utf8')) as { endpoint: string; token: string }
    expect(rawFile.token).toBe(descriptor!.token)

    await server.close()
    expect(existsSync(endpointFile)).toBe(false)
  })

  it('destroys active idle client sockets during close() instead of hanging shutdown', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-ctrl-close-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const server = new LocalControlServer({
      root,
      handler: async () => ({ ok: true }),
    })
    await server.listen()
    cleanups.push(() => server.close())

    const idleClient = connect(server.path)
    await new Promise<void>((resolve, reject) => {
      idleClient.once('connect', resolve)
      idleClient.once('error', reject)
    })
    cleanups.push(() => {
      if (!idleClient.destroyed) idleClient.destroy()
    })

    const startedAt = Date.now()
    await server.close()
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('workspace.exportMember over LocalControlServer mutates live WorkspaceRuntime and broadcasts ns1 delta to online peers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-export-live-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime } = WorkspaceRuntime.initRoot({
      root,
      label: 'root-node',
      webPassphrase: 'passphrase-strong-1234',
    })
    const sent: Array<{ peerId: string; type: string; hasNewMember: boolean }> = []
    let directoryChanges = 0
    runtime.addListeners({
      onDirectoryChanged: () => {
        directoryChanges += 1
      },
    })
    runtime.attachTransport({
      listOnlinePeers: () => ['peer-slave-1'],
      send: (peerId, msg) => {
        const hasNewMember =
          msg.type === 'sync.delta' &&
          Boolean(msg.delta.ns1?.members?.some(m => m.data.deviceId === 'dev-live-member'))
        sent.push({ peerId, type: msg.type, hasNewMember })
      },
      disconnectPeer: () => {},
    })
    const outPath = join(root, 'member-bundle.json')
    const control = new LocalControlServer({
      root,
      handler: (action, params) =>
        dispatchBrokerControlAction(action, params, {
          deviceId: runtime.deviceId,
          zeroHub: true,
          peerPort: 8445,
          activePeers: 1,
          directoryEpoch: 1,
          hasCert: true,
          hasTailnetAdmin: false,
          workspace: runtime,
          webController: null,
          localWebService: null,
        }),
    })
    await control.listen()
    cleanups.push(() => control.close())

    const res = await sendControlCommand<{ deviceId: string; outPath: string }>(
      root,
      'workspace.exportMember',
      { deviceId: 'dev-live-member', label: 'Live Member', role: 'member', outPath },
    )
    expect(res.deviceId).toBe('dev-live-member')
    expect(existsSync(outPath)).toBe(true)
    expect(directoryChanges).toBeGreaterThanOrEqual(1)
    expect(sent).toContainEqual({
      peerId: 'peer-slave-1',
      type: 'sync.delta',
      hasNewMember: true,
    })

    await runtime.putConfig('test.after_export', { ok: true })
    const reloaded = WorkspaceRuntime.load({ root })
    expect(reloaded?.store.getSnapshot().ns1.members['dev-live-member']).toBeDefined()
  })

  it('peer.devices aggregates self + peers, filters includeOffline, sanitizes sensitive fields, and rejects unknown actions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-ctrl-devices-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const selfSummary = {
      deviceId: 'dev-self', hostname: 'hub-node', os: 'linux', arch: 'x64', version: '0.197.0',
      status: 'online', linkMode: 'local', lastSeenAt: '2026-12-29T08:00:00.000Z',
      home: '/home/user', configRev: 42, peerPort: 8445, webEnabled: true,
      tailnet: { ip: '100.64.0.1', name: 'hub-node.tailnet.local' },
      tools: { codex: true, agy: true },
      engines: {
        codex: { status: 'ready', activeVersion: '0.1.0', auth: { loggedIn: true, account: 'user@example.com' }, error: 'trace' },
      },
      metrics: {
        cpuLoad: { load1: 0.4, load5: 0.3, load15: 0.2 }, cpuPercent: 18.5, cpuCores: 8,
        mem: { totalBytes: 16_000_000_000, usedBytes: 6_000_000_000 },
        disk: { totalBytes: 500_000_000_000, usedBytes: 120_000_000_000 }, uptimeSec: 7200,
      },
      signPubKey: 'ed25519-pub', boxPubKey: 'x25519-pub',
      lanEndpoints: ['192.168.1.20:8445'], certPem: '-----BEGIN CERTIFICATE-----', token: 'secret-tok',
    } as unknown as DeviceSummary
    const onlinePeer: DeviceSummary = {
      deviceId: 'dev-mac', hostname: 'mac-box', os: 'darwin', arch: 'arm64', version: '0.197.0',
      status: 'online', linkMode: 'direct', lastSeenAt: '2026-12-29T07:59:55.000Z', home: '/Users/alice',
      tailnet: { ip: '100.64.0.8', name: 'mac-box.tailnet.local' }, peerPort: 8445, webEnabled: false,
    }
    const offlinePeer: DeviceSummary = {
      deviceId: 'dev-off', hostname: 'offline-node', os: 'linux', arch: 'arm64', version: '0.196.0',
      status: 'offline', lastSeenAt: '2026-12-28T12:00:00.000Z',
      tailnet: { ip: '203.0.113.10', name: 'public-host' },
    }

    const control = new LocalControlServer({
      root,
      handler: (action, params) =>
        dispatchBrokerControlAction(action, params, {
          deviceId: 'dev-self', zeroHub: true, peerPort: 8445, activePeers: 1, directoryEpoch: 3,
          hasCert: true, hasTailnetAdmin: false, workspace: null, webController: null, localWebService: null,
          listDeviceSummaries: () => [selfSummary, onlinePeer, offlinePeer],
        }),
    })
    await control.listen()
    cleanups.push(() => control.close())

    const allRes = await sendControlCommand<ControlPeerDevicesResponse>(root, 'peer.devices')
    expect(allRes.selfDeviceId).toBe('dev-self')
    expect(Number.isNaN(Date.parse(allRes.generatedAt))).toBe(false)
    expect(allRes.devices.map(d => d.deviceId)).toEqual(['dev-self', 'dev-mac', 'dev-off'])

    const selfOut = allRes.devices[0]!
    expect(selfOut).toMatchObject({
      isSelf: true, linkMode: 'local', peerPort: 8445, webEnabled: true,
      tailnet: { ip: '100.64.0.1', name: 'hub-node.tailnet.local' },
    })
    expect(selfOut.metrics?.cpuPercent).toBe(18.5)

    const selfRecord = selfOut as unknown as Record<string, unknown>
    for (const key of ['home', 'engines', 'tools', 'configRev', 'signPubKey', 'boxPubKey', 'lanEndpoints', 'certPem', 'token']) {
      expect(selfRecord[key]).toBeUndefined()
    }
    expect(JSON.stringify(allRes)).not.toContain('user@example.com')
    expect(JSON.stringify(allRes)).not.toContain('203.0.113.10')
    expect(allRes.devices[2]?.tailnet).toBeUndefined()
    expect(sanitizeControlPeerDevice(offlinePeer, 'dev-self').tailnet).toBeUndefined()

    const onlineOnly = await sendControlCommand<ControlPeerDevicesResponse>(root, 'peer.devices', { includeOffline: false })
    expect(onlineOnly.devices.map(d => d.deviceId)).toEqual(['dev-self', 'dev-mac'])
    expect(onlineOnly.devices[1]?.isSelf).toBe(false)

    const unknownRes = await sendRawLine(control.path, { id: '99', action: 'peer.nonexistent' as ControlAction })
    expect(unknownRes).toEqual({ id: '99', ok: false, error: 'unsupported control action: peer.nonexistent' })
  })
})
