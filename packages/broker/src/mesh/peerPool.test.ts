import { createServer as createHttpsServer } from 'node:https'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DeviceSummary, PeerDirectoryDocument } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'

import { generateDeviceIdentity } from '../workspace/crypto.js'
import { ensureWorkspaceSelfSignedTls } from '../workspace/tls.js'
import { MtlsPeerPool } from './peerPool.js'

describe('MtlsPeerPool onPeerInfoRefreshed contract', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('does NOT fire onPeerInfoRefreshed on ws.open with stale version, and fires it only after /peer/info returns real version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-test-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const selfId = generateDeviceIdentity()
    const peerId = generateDeviceIdentity()
    const selfTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'self'),
      identity: selfId,
      persistKey: false,
    })
    const peerTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'peer'),
      identity: peerId,
      persistKey: false,
    })

    let releasePeerInfo: (() => void) | null = null
    const peerInfoGate = new Promise<void>(resolve => {
      releasePeerInfo = resolve
    })

    const server = createHttpsServer(
      {
        key: peerTls.keyPem,
        cert: peerTls.certPem,
        requestCert: true,
        rejectUnauthorized: false,
      },
      async (req, res) => {
        if (req.url === '/peer/info') {
          await peerInfoGate
          const device: DeviceSummary = {
            deviceId: peerId.deviceId,
            hostname: 'peer-host',
            os: 'linux',
            arch: 'x64',
            version: '0.27.0',
            status: 'online',
            lastSeenAt: new Date().toISOString(),
            caps: ['fs', 'chat'],
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ device }))
          return
        }
        res.writeHead(404)
        res.end()
      },
    )

    const wss = new WebSocketServer({ server, path: '/ws/peer' })
    cleanups.push(async () => {
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    const changedVersions: string[] = []
    const refreshedVersions: string[] = []

    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      callbacks: {
        onDeviceChanged: summary => {
          changedVersions.push(summary.version)
        },
        onPeerInfoRefreshed: summary => {
          refreshedVersions.push(summary.version)
        },
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    const nowIso = new Date().toISOString()
    const doc: PeerDirectoryDocument = {
      version: 1,
      epoch: 1,
      generatedAt: nowIso,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 'salt', hash: 'hash', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-host',
          os: 'linux',
          arch: 'x64',
          version: '0.26.0', // stale cached version from before upgrade
          lastSeenAt: nowIso,
          peerPort: port,
          caps: ['fs'],
          features: [],
          webEnabled: false,
        },
      ],
    }

    pool.setActive(true)
    pool.syncDirectory(doc)
    expect(await pool.ensureConnected(peerId.deviceId, 5_000)).toBe(true)

    // ws.open fired onDeviceChanged immediately with cached version 0.26.0,
    // but onPeerInfoRefreshed MUST NOT have fired yet.
    expect(changedVersions).toEqual(['0.26.0'])
    expect(refreshedVersions).toEqual([])

    // Now unblock /peer/info returning real upgraded version 0.27.0
    releasePeerInfo!()
    const deadline = Date.now() + 3_000
    while (refreshedVersions.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }

    expect(refreshedVersions).toEqual(['0.27.0'])
    expect(changedVersions).toEqual(['0.26.0', '0.27.0'])
  })
})
