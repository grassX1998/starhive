import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../log.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { MEMBER_BUNDLE_VERSION } from '../workspace/memberBundle.js'
import { computeCertSpkiPin, encodePairingToken } from '../workspace/pairing.js'
import { WorkspaceRuntime, workspaceSnapshotPath } from '../workspace/runtime.js'
import { createDesktopHost } from './desktopHost.js'

const DESKTOP_SECRET = 'desktop-host-test-secret-0123456789'

describe('createDesktopHost pairing atomicity & polling error separation', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  function setupDirs() {
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-desktophost-test-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const root = join(tmp, 'desktop-data')
    const webDir = join(tmp, 'web')
    const peerRoot = join(tmp, 'peer-root')
    mkdirSync(root, { recursive: true })
    mkdirSync(webDir, { recursive: true })
    mkdirSync(peerRoot, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')
    return { root, webDir, peerRoot }
  }

  function authedHeaders(origin: string) {
    return {
      cookie: `starhive_desktop_session=${DESKTOP_SECRET}`,
      origin,
      'content-type': 'application/json',
    }
  }

  it('validates & imports snapshot BEFORE persisting identity, and rolls back snapshot when onPersistIdentity fails', async () => {
    const { root, webDir, peerRoot } = setupDirs()
    const { runtime: adminWs } = WorkspaceRuntime.initRoot({
      root: peerRoot,
      label: 'admin-node',
      webPassphrase: 'passphrase-for-test-1234',
      logger: silentLogger,
    })
    cleanups.push(() => adminWs.close())

    // Case 1: invalid/tampered snapshot fails importSnapshot BEFORE onPersistIdentity is called
    const onPersistSpy = vi.fn().mockResolvedValue(undefined)
    const host1 = await createDesktopHost({
      root,
      webDir,
      version: '0.28.0',
      desktopSecret: DESKTOP_SECRET,
      onPersistIdentity: onPersistSpy,
      logger: silentLogger,
    })
    cleanups.push(() => host1.close())

    const tamperedSnap = structuredClone(adminWs.store.getSnapshot())
    // Tamper signature on root member record so WorkspaceStore rejects snapshot integrity
    const rootMember = tamperedSnap.ns1.members[adminWs.deviceId]!
    rootMember.signature =
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
    const badBundle = {
      version: MEMBER_BUNDLE_VERSION,
      identity: adminWs.identity,
      snapshot: tamperedSnap,
      trustKeys: [],
    }
    const badRes = await fetch(`${host1.origin}/api/desktop/pair/import-bundle`, {
      method: 'POST',
      headers: authedHeaders(host1.origin),
      body: JSON.stringify({ bundleJson: JSON.stringify(badBundle) }),
    })
    expect(badRes.ok).toBe(false)
    expect(onPersistSpy).not.toHaveBeenCalled()
    expect(host1.getMode()).toBe('unpaired')
    expect(existsSync(workspaceSnapshotPath(root))).toBe(false)

    // Case 2: valid snapshot, but onPersistIdentity (Keychain) fails -> snapshot is rolled back & mode stays unpaired
    const root2 = mkdtempSync(join(tmpdir(), 'starhive-desktophost-rollback-'))
    cleanups.push(() => rmSync(root2, { recursive: true, force: true }))
    const host2 = await createDesktopHost({
      root: root2,
      webDir,
      version: '0.28.0',
      desktopSecret: DESKTOP_SECRET,
      onPersistIdentity: async () => {
        throw new Error('OS keychain locked')
      },
      logger: silentLogger,
    })
    cleanups.push(() => host2.close())

    const validBundle = {
      version: MEMBER_BUNDLE_VERSION,
      identity: adminWs.identity,
      snapshot: adminWs.store.getSnapshot(),
      trustKeys: [],
    }
    const failPersistRes = await fetch(`${host2.origin}/api/desktop/pair/import-bundle`, {
      method: 'POST',
      headers: authedHeaders(host2.origin),
      body: JSON.stringify({ bundleJson: JSON.stringify(validBundle) }),
    })
    expect(failPersistRes.ok).toBe(false)
    expect(host2.getMode()).toBe('unpaired')
    expect(existsSync(workspaceSnapshotPath(root2))).toBe(false)
  })

  it('transitions pairingState to failed and stops polling immediately when completePairing fails after approval', async () => {
    const { root, webDir, peerRoot } = setupDirs()
    const { runtime: adminWs } = WorkspaceRuntime.initRoot({
      root: peerRoot,
      label: 'admin-peer',
      webPassphrase: 'passphrase-for-test-1234',
      logger: silentLogger,
    })
    cleanups.push(() => adminWs.close())
    const tls = adminWs.ensureTlsMaterial('127.0.0.1')
    const serverPin = computeCertSpkiPin(tls.certPem)

    let pollHits = 0
    // Fake pairing peer HTTPS server that immediately returns 'approved' with a snapshot missing the new client
    // (or triggers Keychain failure inside completePairing).
    const peerServer = createHttpsServer({ key: tls.keyPem, cert: tls.certPem }, (req, res) => {
      if (req.method === 'POST' && req.url === '/peer/pair/request') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          res.setHeader('content-type', 'application/json')
          res.end(
            JSON.stringify({
              requestId: 'req-1',
              pollToken: 'poll-tok-1234567890',
              sasCode: '123456',
              status: 'pending',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          )
        })
        return
      }
      if (req.method === 'GET' && req.url === '/peer/pair/status/req-1') {
        pollHits += 1
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            status: 'approved',
            role: 'untrusted',
            snapshot: adminWs.store.getSnapshot(),
            trustKeys: [],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>(r => peerServer.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise<void>(r => peerServer.close(() => r())))
    const peerPort = (peerServer.address() as { port: number }).port

    const token = encodePairingToken({
      v: 1,
      workspaceId: adminWs.workspaceId,
      inviteCode: 'INVITE123456',
      endpoints: [{ host: '127.0.0.1', port: peerPort }],
      serverPin,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })

    const onPersistSpy = vi.fn().mockRejectedValue(new Error('keychain unavailable'))
    const host = await createDesktopHost({
      root,
      webDir,
      version: '0.28.0',
      desktopSecret: DESKTOP_SECRET,
      pairPollIntervalMs: 100,
      onPersistIdentity: onPersistSpy,
      logger: silentLogger,
    })
    cleanups.push(() => host.close())

    const startRes = await fetch(`${host.origin}/api/desktop/pair/start`, {
      method: 'POST',
      headers: authedHeaders(host.origin),
      body: JSON.stringify({ pairingToken: token, label: 'test-desktop' }),
    })
    expect(startRes.status).toBe(200)

    // Wait enough time for multiple poll intervals (100ms * 4) to prove polling stopped after 1 hit!
    await new Promise(r => setTimeout(r, 420))

    const statusRes = await fetch(`${host.origin}/api/desktop/status`, {
      headers: authedHeaders(host.origin),
    })
    const statusJson = (await statusRes.json()) as {
      mode: string
      pairing: { phase: string; message?: string }
    }
    expect(statusJson.mode).toBe('unpaired')
    expect(statusJson.pairing.phase).toBe('failed')
    expect(statusJson.pairing.message).toContain('本地激活失败')
    expect(pollHits).toBe(1)
    // Snapshot did not contain the newly generated client identity, so onPersistIdentity wasn't even reached!
    expect(onPersistSpy).not.toHaveBeenCalled()
    expect(generateDeviceIdentity).toBeDefined()
  })
})
