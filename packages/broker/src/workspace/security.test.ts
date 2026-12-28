import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  WORKSPACE_DOMAIN_SEP,
  type SignedMemberRecord,
  type SignedRevokeRecord,
  type WorkspaceSyncMessage,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { createPeerHttpsAgent, fetchPeerInfo } from '../mesh/peerPoolTransport.js'
import { WorkspaceBlobStore } from './blobStore.js'
import { sha256Hex } from './canonical.js'
import { generateDeviceIdentity, signCanonical } from './crypto.js'
import { WorkspaceStore } from './store.js'
import { verifyMemberRecord, verifyNs1StateIntegrity, verifyRevokeRecord } from './storeVerify.js'
import { WorkspaceSyncEngine } from './syncEngine.js'
import { ensureWorkspaceSelfSignedTls } from './tls.js'

function setupCluster() {
  let nowMs = 1_750_000_000_000
  const clock = () => {
    nowMs += 10
    return nowMs
  }
  const rootId = generateDeviceIdentity('dev-root')
  const { store: rootStore } = WorkspaceStore.initRoot({
    identity: rootId,
    label: 'Root',
    webPassphrase: 'root-passphrase-1234',
    now: clock,
  })
  const trustedId = generateDeviceIdentity('dev-trusted')
  rootStore.approveDevice({
    deviceId: trustedId.deviceId,
    signPubKey: trustedId.sign.pubKey,
    boxPubKey: trustedId.box.pubKey,
    role: 'trusted',
    label: 'Trusted-1',
  })
  const untrustedId = generateDeviceIdentity('dev-untrusted')
  rootStore.approveDevice({
    deviceId: untrustedId.deviceId,
    signPubKey: untrustedId.sign.pubKey,
    boxPubKey: untrustedId.box.pubKey,
    role: 'untrusted',
    label: 'Worker-1',
  })
  const trustedStore = new WorkspaceStore({
    identity: trustedId,
    snapshot: rootStore.getSnapshot(),
    now: clock,
  })
  const untrustedStore = new WorkspaceStore({
    identity: untrustedId,
    snapshot: rootStore.getSnapshot(),
    now: clock,
  })
  return { rootId, trustedId, untrustedId, rootStore, trustedStore, untrustedStore, clock }
}

describe('Zero-Hub Workspace Governance & Sync Security (Batch 1)', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('P0-2: blocks secondary trusted node from downgrading Root or swapping any member public keys', () => {
    const { rootId, trustedId, untrustedId, rootStore } = setupCluster()
    const attackerId = generateDeviceIdentity('dev-attacker')
    const baseSnap = rootStore.getSnapshot()
    const highHlc = { pt: Date.now() + 5_000, lc: 10, nodeId: trustedId.deviceId }

    // 1. Trusted tries to downgrade Root to untrusted and replace Root's pubkey
    const forgedRootData: SignedMemberRecord['data'] = {
      workspaceId: rootStore.workspaceId,
      deviceId: rootId.deviceId,
      signPubKey: attackerId.sign.pubKey,
      boxPubKey: attackerId.box.pubKey,
      role: 'untrusted',
      label: 'Hijacked Root',
      approvedAt: new Date().toISOString(),
      approvedBy: trustedId.deviceId,
      hlc: highHlc,
    }
    const forgedRoot: SignedMemberRecord = {
      data: forgedRootData,
      signerDeviceId: trustedId.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, forgedRootData, trustedId.sign.privKey),
    }

    const resRoot = rootStore.mergeDelta({ ns1: { members: [forgedRoot] } })
    expect(resRoot.hasChanges).toBe(false)
    expect(resRoot.rejectedReasons).toContain(`ns1.member:${rootId.deviceId}:invalid_sig`)
    expect(rootStore.getSnapshot().ns1.members[rootId.deviceId]?.data.role).toBe('root')
    expect(rootStore.getSnapshot().ns1.members[rootId.deviceId]?.data.signPubKey).toBe(
      baseSnap.ns1.members[rootId.deviceId]?.data.signPubKey,
    )

    // 2. Trusted tries to swap an existing untrusted member's pubkey
    const forgedWorkerData: SignedMemberRecord['data'] = {
      workspaceId: rootStore.workspaceId,
      deviceId: untrustedId.deviceId,
      signPubKey: attackerId.sign.pubKey,
      boxPubKey: attackerId.box.pubKey,
      role: 'untrusted',
      label: 'Hijacked Worker',
      approvedAt: new Date().toISOString(),
      approvedBy: trustedId.deviceId,
      hlc: { pt: highHlc.pt + 1, lc: 0, nodeId: trustedId.deviceId },
    }
    const forgedWorker: SignedMemberRecord = {
      data: forgedWorkerData,
      signerDeviceId: trustedId.deviceId,
      signature: signCanonical(
        WORKSPACE_DOMAIN_SEP.member,
        forgedWorkerData,
        trustedId.sign.privKey,
      ),
    }

    const resWorker = rootStore.mergeDelta({ ns1: { members: [forgedWorker] } })
    expect(resWorker.hasChanges).toBe(false)
    expect(resWorker.rejectedReasons).toContain(`ns1.member:${untrustedId.deviceId}:invalid_sig`)
    expect(rootStore.getSnapshot().ns1.members[untrustedId.deviceId]?.data.signPubKey).toBe(
      untrustedId.sign.pubKey,
    )
  })

  it('P1-10: blocks non-Root preemptive revoke of unknown deviceId and keeps cold-boot NS1 integrity intact', () => {
    const { rootId, trustedId, rootStore, trustedStore, clock } = setupCluster()
    const futureTrustedId = generateDeviceIdentity('dev-future-trusted')
    const hlc = { pt: clock(), lc: 5, nodeId: trustedId.deviceId }

    // 1. Rogue Trusted tries to preemptively revoke an unknown/unjoined deviceId
    const rogueRevData: SignedRevokeRecord['data'] = {
      workspaceId: rootStore.workspaceId,
      deviceId: futureTrustedId.deviceId,
      revokedAt: new Date().toISOString(),
      revokedBy: trustedId.deviceId,
      reason: 'preemptive brick attempt',
      hlc,
    }
    const rogueRev: SignedRevokeRecord = {
      data: rogueRevData,
      signerDeviceId: trustedId.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.revoke, rogueRevData, trustedId.sign.privKey),
    }

    const res = rootStore.mergeDelta({ ns1: { revoked: [rogueRev] } })
    expect(res.hasChanges).toBe(false)
    expect(res.rejectedReasons).toContain(`ns1.revoke:${futureTrustedId.deviceId}:invalid_sig`)
    expect(rootStore.isRevoked(futureTrustedId.deviceId)).toBe(false)

    // 2. Root legitimately approves futureTrustedId as trusted -> NS1 integrity passes on reload
    const { delta: approveDelta } = rootStore.approveDevice({
      deviceId: futureTrustedId.deviceId,
      signPubKey: futureTrustedId.sign.pubKey,
      boxPubKey: futureTrustedId.box.pubKey,
      role: 'trusted',
      label: 'Trusted-2',
    })
    trustedStore.mergeDelta(approveDelta)
    expect(verifyNs1StateIntegrity(trustedStore.getSnapshot().ns1, trustedStore.workspaceId)).toBe(
      true,
    )
    expect(
      () => new WorkspaceStore({ identity: trustedId, snapshot: trustedStore.getSnapshot() }),
    ).not.toThrow()

    // 3. Non-root member cannot approve or revoke devices (root.key exclusively owns membership & revocation)
    const worker2 = generateDeviceIdentity('dev-worker-2')
    expect(() =>
      trustedStore.approveDevice({
        deviceId: worker2.deviceId,
        signPubKey: worker2.sign.pubKey,
        boxPubKey: worker2.box.pubKey,
        role: 'member',
        label: 'Worker-2',
      }),
    ).toThrow(/WorkspaceRootKey|ROOT_KEY_REQUIRED/)

    // Root legitimately approves & revokes worker2, and another node receives both in one delta
    const { delta: d1 } = rootStore.approveDevice({
      deviceId: worker2.deviceId,
      signPubKey: worker2.sign.pubKey,
      boxPubKey: worker2.box.pubKey,
      role: 'member',
      label: 'Worker-2',
    })
    const { delta: d2 } = rootStore.revokeDevice({ deviceId: worker2.deviceId, reason: 'retired' })
    const combinedDelta = {
      ns1: {
        checkpoint: d2.ns1?.checkpoint,
        webAuth: d2.ns1?.webAuth,
        members: [...(d1.ns1?.members ?? []), ...(d2.ns1?.members ?? [])],
        revoked: d2.ns1?.revoked ?? [],
      },
    }
    const mergeCombined = trustedStore.mergeDelta(combinedDelta)
    expect(mergeCombined.kickedDevices).toContain(worker2.deviceId)
    expect(trustedStore.isRevoked(worker2.deviceId)).toBe(true)
    expect(verifyNs1StateIntegrity(trustedStore.getSnapshot().ns1, trustedStore.workspaceId)).toBe(true)
    expect(
      () => new WorkspaceStore({ identity: trustedId, snapshot: trustedStore.getSnapshot() }),
    ).not.toThrow()
  })

  it('P0-3: rejects unsolicited sync.snapshotRes and prevents snapshot rollback / un-revoking', async () => {
    const { rootStore, untrustedId, untrustedStore } = setupCluster()
    // Capture historical snapshot BEFORE revoking untrustedId & rotating checkpoint
    const historicalSnapshot = rootStore.getSnapshot()

    // Revoke untrustedId (and a second worker) and advance checkpoint/webAuth
    const victimWorker = generateDeviceIdentity('dev-revoked-worker')
    rootStore.approveDevice({
      deviceId: victimWorker.deviceId,
      signPubKey: victimWorker.sign.pubKey,
      boxPubKey: victimWorker.box.pubKey,
      role: 'untrusted',
      label: 'Victim',
    })
    const snapBeforeRevoke = rootStore.getSnapshot()
    rootStore.revokeDevice({ deviceId: victimWorker.deviceId, reason: 'compromised' })
    expect(rootStore.isRevoked(victimWorker.deviceId)).toBe(true)

    const rejected: string[] = []
    const engine = new WorkspaceSyncEngine({
      store: rootStore,
      transport: {
        listOnlinePeers: () => [untrustedId.deviceId],
        send: () => undefined,
        disconnectPeer: () => undefined,
      },
      callbacks: {
        onRejected: (_peer, reasons) => rejected.push(...reasons),
      },
    })

    // 1. Unsolicited sync.snapshotRes from untrusted peer MUST be rejected
    await engine.handleMessage(untrustedId.deviceId, {
      type: 'sync.snapshotRes',
      workspaceId: rootStore.workspaceId,
      snapshot: historicalSnapshot,
    } satisfies WorkspaceSyncMessage)
    expect(rejected).toContain('snapshot_reset:unsolicited')
    expect(rootStore.isRevoked(victimWorker.deviceId)).toBe(true)

    // 2. Direct applySnapshotReset with older checkpoint epoch MUST fail
    const trusted2 = generateDeviceIdentity('dev-t2')
    rootStore.approveDevice({
      deviceId: trusted2.deviceId,
      signPubKey: trusted2.sign.pubKey,
      boxPubKey: trusted2.box.pubKey,
      role: 'trusted',
      label: 'T2',
    })
    rootStore.revokeDevice({ deviceId: trusted2.deviceId, reason: 'bump epoch' })
    expect(rootStore.configEpoch).toBeGreaterThan(historicalSnapshot.ns1.checkpoint.data.epoch)
    expect(() => rootStore.applySnapshotReset(historicalSnapshot)).toThrow(/rollback/i)

    // 3. Direct applySnapshotReset with same epoch but missing local revocation MUST be rejected
    untrustedStore.mergeDelta({
      ns1: {
        members: [snapBeforeRevoke.ns1.members[victimWorker.deviceId]!],
        revoked: [rootStore.getSnapshot().ns1.revoked[victimWorker.deviceId]!],
      },
    })
    expect(untrustedStore.isRevoked(victimWorker.deviceId)).toBe(true)
    expect(() => untrustedStore.applySnapshotReset(snapBeforeRevoke)).toThrow(
      /revocation rollback/i,
    )
    expect(untrustedStore.isRevoked(victimWorker.deviceId)).toBe(true)
  })

  it('P1-9: drops unsolicited sync.getBlobsRes, enforces BlobStore LRU/size caps, and bounds fetchPeerInfo', async () => {
    const { rootStore, untrustedId } = setupCluster()
    const rejected: string[] = []
    const engine = new WorkspaceSyncEngine({
      store: rootStore,
      transport: {
        listOnlinePeers: () => [untrustedId.deviceId],
        send: () => undefined,
        disconnectPeer: () => undefined,
      },
      callbacks: {
        onRejected: (_peer, reasons) => rejected.push(...reasons),
      },
    })

    // 1. Unsolicited sync.getBlobsRes with self-consistent random blob MUST be dropped
    const junk = Buffer.from('unsolicited-dos-payload-12345')
    const junkSha = sha256Hex(junk)
    await engine.handleMessage(untrustedId.deviceId, {
      type: 'sync.getBlobsRes',
      workspaceId: rootStore.workspaceId,
      blobs: { [junkSha]: junk.toString('base64') },
      missing: [],
    } satisfies WorkspaceSyncMessage)
    expect(rootStore.blobs.has(junkSha)).toBe(false)
    expect(rejected).toContain('blobs:unsolicited')

    // 2. WorkspaceBlobStore enforces LRU entry/byte caps and maxBlobBytes
    const blobDir = mkdtempSync(join(tmpdir(), 'starhive-blob-lru-'))
    temps.push(blobDir)
    const store = new WorkspaceBlobStore(blobDir, {
      maxMemEntries: 2,
      maxMemBytes: 2048,
      maxBlobBytes: 1500,
    })
    const b1 = store.put(Buffer.alloc(800, 0x61))
    const b2 = store.put(Buffer.alloc(800, 0x62))
    const b3 = store.put(Buffer.alloc(800, 0x63))
    expect(store.memEntryCount()).toBeLessThanOrEqual(2)
    expect(store.memByteCount()).toBeLessThanOrEqual(2048)
    // Disk fallback still works for evicted entry
    expect(store.get(b1.sha256)?.byteLength).toBe(800)
    expect(store.has(b2.sha256)).toBe(true)
    expect(store.has(b3.sha256)).toBe(true)
    // Oversized blob rejected
    const huge = Buffer.alloc(2000, 0x64)
    expect(store.putVerified(sha256Hex(huge), huge)).toBe(false)

    // 3. fetchPeerInfo enforces maxBytes cap
    const tlsDir = mkdtempSync(join(tmpdir(), 'starhive-peerinfo-'))
    temps.push(tlsDir)
    const serverId = generateDeviceIdentity('dev-big-peer')
    const tls = ensureWorkspaceSelfSignedTls({ stateDir: tlsDir, identity: serverId })
    const server = createHttpsServer({ key: tls.keyPem, cert: tls.certPem }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('A'.repeat(20_000))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const addr = server.address() as { port: number }
    const agent = createPeerHttpsAgent(serverId.deviceId, tls, () => true)
    await expect(fetchPeerInfo('127.0.0.1', addr.port, agent, 5_000, 4_096)).rejects.toThrow(
      /exceeded 4096 bytes/i,
    )
  })

  it('signs ns1 member key rotation and privilege downgrade with WorkspaceRootKey so replicas converge', () => {
    const { rootStore, trustedStore, untrustedId, trustedId } = setupCluster()
    const rotatedWorkerId = generateDeviceIdentity(untrustedId.deviceId)

    // Non-root Trusted cannot rotate an existing member's pubkey or downgrade a trusted member
    expect(() =>
      trustedStore.approveDevice({
        deviceId: rotatedWorkerId.deviceId,
        signPubKey: rotatedWorkerId.sign.pubKey,
        boxPubKey: rotatedWorkerId.box.pubKey,
        role: 'untrusted',
        label: 'Rotated Worker',
      }),
    ).toThrow(/WorkspaceRootKey/)
    expect(() =>
      trustedStore.approveDevice({
        deviceId: trustedId.deviceId,
        signPubKey: trustedId.sign.pubKey,
        boxPubKey: trustedId.box.pubKey,
        role: 'untrusted',
        label: 'Downgraded Trusted',
      }),
    ).toThrow(/WorkspaceRootKey/)

    // Root rotating an existing untrusted member's pubkey signs with WorkspaceRootKey -> replica accepts
    const { delta: rotateDelta } = rootStore.approveDevice({
      deviceId: rotatedWorkerId.deviceId,
      signPubKey: rotatedWorkerId.sign.pubKey,
      boxPubKey: rotatedWorkerId.box.pubKey,
      role: 'untrusted',
      label: 'Rotated Worker',
    })
    const mergedRotate = trustedStore.mergeDelta(rotateDelta)
    expect(mergedRotate.rejectedReasons).toEqual([])
    expect(mergedRotate.hasChanges).toBe(true)
    expect(trustedStore.getSnapshot().ns1.members[untrustedId.deviceId]?.data.signPubKey).toBe(
      rotatedWorkerId.sign.pubKey,
    )

    // Root downgrading a trusted member to untrusted also signs with WorkspaceRootKey -> replica accepts
    const { delta: downgradeDelta } = rootStore.approveDevice({
      deviceId: trustedId.deviceId,
      signPubKey: trustedId.sign.pubKey,
      boxPubKey: trustedId.box.pubKey,
      role: 'untrusted',
      label: 'Downgraded Trusted',
    })
    const mergedDowngrade = trustedStore.mergeDelta(downgradeDelta)
    expect(mergedDowngrade.rejectedReasons).toEqual([])
    expect(mergedDowngrade.hasChanges).toBe(true)
    expect(trustedStore.getSnapshot().ns1.members[trustedId.deviceId]?.data.role).toBe('member')
    expect(trustedStore.getRole(trustedId.deviceId)).toBe('member')
  })

  it('re-signs non-root ns1.revoked records when Root revokes a trusted device so cold restart and snapshot reset succeed', () => {
    let nowMs = 1_750_000_000_000
    const clock = () => {
      nowMs += 10
      return nowMs
    }
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-multihop-root-'))
    const peerDir = mkdtempSync(join(tmpdir(), 'starhive-multihop-peer-'))
    temps.push(rootDir, peerDir)

    const rootId = generateDeviceIdentity('dev-root')
    const { store: rootStore, rootKey } = WorkspaceStore.initRoot({
      identity: rootId,
      label: 'Root',
      webPassphrase: 'root-passphrase-1234',
      stateDir: rootDir,
      now: clock,
    })
    const trusted1Id = generateDeviceIdentity('dev-trusted-1')
    const trusted2Id = generateDeviceIdentity('dev-trusted-2')
    const untrustedId = generateDeviceIdentity('dev-untrusted')
    for (const [id, role, label] of [
      [trusted1Id, 'trusted', 'Trusted-1'],
      [trusted2Id, 'trusted', 'Trusted-2'],
      [untrustedId, 'untrusted', 'Worker-1'],
    ] as const) {
      rootStore.approveDevice({
        deviceId: id.deviceId,
        signPubKey: id.sign.pubKey,
        boxPubKey: id.box.pubKey,
        role,
        label,
      })
    }

    const trusted1Store = new WorkspaceStore({
      identity: trusted1Id,
      snapshot: rootStore.getSnapshot(),
      now: clock,
    })
    const trusted2Store = new WorkspaceStore({
      identity: trusted2Id,
      snapshot: rootStore.getSnapshot(),
      stateDir: peerDir,
      now: clock,
    })
    const laggingPeerStore = new WorkspaceStore({
      identity: trusted2Id,
      snapshot: rootStore.getSnapshot(),
      now: clock,
    })

    // 1. Non-root member cannot revoke another member (ROOT_KEY_REQUIRED)
    expect(() =>
      trusted1Store.revokeDevice({
        deviceId: untrustedId.deviceId,
        reason: 'worker_decommissioned',
      }),
    ).toThrow(/WorkspaceRootKey|ROOT_KEY_REQUIRED/)

    // Root revokes Worker-1 & Member-1 -> epoch advances, cold restart and snapshot reset succeed
    const { delta: t1RevokeDelta } = rootStore.revokeDevice({
      deviceId: untrustedId.deviceId,
      reason: 'worker_decommissioned',
    })
    expect(trusted2Store.mergeDelta(t1RevokeDelta).rejectedReasons).toEqual([])
    expect(rootStore.getSnapshot().ns1.revoked[untrustedId.deviceId]?.signerDeviceId).toBe(
      rootId.deviceId,
    )

    // 2. Root revokes Member-1 -> checkpoint advances & active members are re-attested
    const { delta: rootRevokeDelta } = rootStore.revokeDevice({
      deviceId: trusted1Id.deviceId,
      reason: 'trusted_compromised',
    })
    expect(rootStore.getSnapshot().ns1.revoked[untrustedId.deviceId]?.signerDeviceId).toBe(
      rootId.deviceId,
    )
    expect(rootRevokeDelta.ns1?.revoked?.map(r => r.data.deviceId)).toContain(trusted1Id.deviceId)

    // 3. Replica merges delta -> Root-signed revoke overwrites Trusted-1's revoke
    const mergeRes = trusted2Store.mergeDelta(rootRevokeDelta)
    expect(mergeRes.rejectedReasons).toEqual([])
    expect(mergeRes.hasChanges).toBe(true)
    expect(trusted2Store.getSnapshot().ns1.revoked[untrustedId.deviceId]?.signerDeviceId).toBe(
      rootId.deviceId,
    )
    expect(trusted2Store.getSnapshot().ns1.revoked[trusted1Id.deviceId]?.signerDeviceId).toBe(
      rootId.deviceId,
    )

    // 4. Cold restart via WorkspaceStore.loadFromDir() succeeds on both Root and Replica
    const reloadedRoot = WorkspaceStore.loadFromDir({
      identity: rootId,
      stateDir: rootDir,
      rootPrivKey: rootKey.privKey,
      now: clock,
    })
    const reloadedPeer = WorkspaceStore.loadFromDir({
      identity: trusted2Id,
      stateDir: peerDir,
      now: clock,
    })
    expect(reloadedRoot.isRevoked(untrustedId.deviceId)).toBe(true)
    expect(reloadedRoot.isRevoked(trusted1Id.deviceId)).toBe(true)
    expect(reloadedPeer.isRevoked(untrustedId.deviceId)).toBe(true)
    expect(reloadedPeer.isRevoked(trusted1Id.deviceId)).toBe(true)

    // 5. Snapshot Reset on lagging peer succeeds and preserves NS1 integrity
    const resetRes = laggingPeerStore.applySnapshotReset(rootStore.getSnapshot())
    expect(resetRes.applied).toBe(true)
    expect(verifyNs1StateIntegrity(laggingPeerStore.getSnapshot().ns1, rootStore.workspaceId)).toBe(
      true,
    )
    expect(laggingPeerStore.isRevoked(untrustedId.deviceId)).toBe(true)
    expect(laggingPeerStore.isRevoked(trusted1Id.deviceId)).toBe(true)
  })

  it('verifies legacy signed NS1 member records (trusted/untrusted) without breaking signatures and normalizes roles to member', () => {
    const rootId = generateDeviceIdentity('dev-root-legacy')
    const { store: rootStore, rootKey } = WorkspaceStore.initRoot({
      identity: rootId,
      label: 'Root',
      webPassphrase: 'root-passphrase-1234',
    })
    const legacyTrusted = generateDeviceIdentity('dev-legacy-trusted')
    const legacyUntrusted = generateDeviceIdentity('dev-legacy-untrusted')

    const snap = rootStore.getSnapshot()
    for (const [id, legacyRole] of [
      [legacyTrusted, 'trusted'],
      [legacyUntrusted, 'untrusted'],
    ] as const) {
      const data = {
        workspaceId: rootStore.workspaceId,
        deviceId: id.deviceId,
        signPubKey: id.sign.pubKey,
        boxPubKey: id.box.pubKey,
        role: legacyRole,
        label: `Legacy ${legacyRole}`,
        approvedAt: new Date(1_750_000_000_000).toISOString(),
        approvedBy: rootId.deviceId,
        hlc: { pt: 1_750_000_000_000, lc: 1, nodeId: rootId.deviceId },
      }
      snap.ns1.members[id.deviceId] = {
        data,
        signerDeviceId: rootId.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, data, rootKey.privKey),
      }
    }

    expect(verifyNs1StateIntegrity(snap.ns1, rootStore.workspaceId)).toBe(true)
    const loaded = new WorkspaceStore({ identity: legacyUntrusted, snapshot: snap })
    expect(loaded.getRole(rootId.deviceId)).toBe('root')
    expect(loaded.getRole(legacyTrusted.deviceId)).toBe('member')
    expect(loaded.getRole(legacyUntrusted.deviceId)).toBe('member')
    expect(loaded.isMember(legacyUntrusted.deviceId)).toBe(true)

    // 历史 untrusted 成员归一化为 member 后具备 NS2 写权限，且 Root 节点验签通过
    const { delta } = loaded.putConfig('instructions.legacyCompat', { ok: true })
    const mergeRes = new WorkspaceStore({ identity: rootId, snapshot: snap }).mergeDelta(delta)
    expect(mergeRes.rejectedReasons).toEqual([])
    expect(mergeRes.hasChanges).toBe(true)
  })

  it('rejects historical delegated non-Root signing for member approval or revoke across all roles', () => {
    const rootId = generateDeviceIdentity('dev-root-strict')
    const { store: rootStore, rootKey } = WorkspaceStore.initRoot({
      identity: rootId,
      label: 'Root',
      webPassphrase: 'root-passphrase-1234',
    })
    const delegatedId = generateDeviceIdentity('dev-delegated')
    const legacyUntrustedId = generateDeviceIdentity('dev-legacy-worker')
    const injectedId = generateDeviceIdentity('dev-injected')
    rootStore.approveDevice({
      deviceId: delegatedId.deviceId,
      signPubKey: delegatedId.sign.pubKey,
      boxPubKey: delegatedId.box.pubKey,
      role: 'member',
      label: 'Delegated',
    })

    // 注入 Root 签发的历史 delegation 证书与存储角色为 untrusted 的历史成员记录
    const snap = rootStore.getSnapshot()
    const baseTs = 1_750_000_000_000
    const delData = {
      workspaceId: rootStore.workspaceId, deviceId: delegatedId.deviceId,
      signPubKey: delegatedId.sign.pubKey, certEpoch: 1, issuedAt: new Date(baseTs).toISOString(),
      hlc: { pt: baseTs, lc: 1, nodeId: rootId.deviceId },
    }
    snap.ns1.delegations[delegatedId.deviceId] = {
      data: delData, signerDeviceId: rootId.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.delegation, delData, rootKey.privKey),
    }
    const workerData: SignedMemberRecord['data'] = {
      workspaceId: rootStore.workspaceId, deviceId: legacyUntrustedId.deviceId,
      signPubKey: legacyUntrustedId.sign.pubKey, boxPubKey: legacyUntrustedId.box.pubKey,
      role: 'untrusted', label: 'Legacy-Worker', approvedAt: new Date(baseTs).toISOString(),
      approvedBy: rootId.deviceId, hlc: { pt: baseTs, lc: 2, nodeId: rootId.deviceId },
    }
    snap.ns1.members[legacyUntrustedId.deviceId] = {
      data: workerData, signerDeviceId: rootId.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, workerData, rootKey.privKey),
    }
    const store = new WorkspaceStore({ identity: rootId, snapshot: snap, rootPrivKey: rootKey.privKey })

    // 1. 持有历史 delegation 的非 Root 节点签发任意角色（含 untrusted）新成员均须被拒绝
    for (const role of ['untrusted', 'member', 'trusted', 'root'] as const) {
      const data: SignedMemberRecord['data'] = {
        workspaceId: store.workspaceId, deviceId: injectedId.deviceId,
        signPubKey: injectedId.sign.pubKey, boxPubKey: injectedId.box.pubKey,
        role, label: `Injected-${role}`, approvedAt: new Date(baseTs + 1000).toISOString(),
        approvedBy: delegatedId.deviceId, hlc: { pt: baseTs + 1000, lc: 1, nodeId: delegatedId.deviceId },
      }
      const forged: SignedMemberRecord = {
        data, signerDeviceId: delegatedId.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, data, delegatedId.sign.privKey),
      }
      expect(verifyMemberRecord(snap.ns1, forged)).toBe(false)
      const res = store.mergeDelta({ ns1: { members: [forged] } })
      expect(res.hasChanges).toBe(false)
      expect(res.rejectedReasons).toContain(`ns1.member:${injectedId.deviceId}:invalid_sig`)
    }
    expect(store.getRole(injectedId.deviceId)).toBe('unknown')

    // 2. 持有历史 delegation 的非 Root 节点吊销存储角色为 untrusted 的成员须被拒绝；Root 签名可通过
    const revData: SignedRevokeRecord['data'] = {
      workspaceId: store.workspaceId, deviceId: legacyUntrustedId.deviceId,
      revokedAt: new Date(baseTs + 2000).toISOString(), revokedBy: delegatedId.deviceId,
      reason: 'delegated_revoke_attempt', hlc: { pt: baseTs + 2000, lc: 1, nodeId: delegatedId.deviceId },
    }
    const forgedRev: SignedRevokeRecord = {
      data: revData, signerDeviceId: delegatedId.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.revoke, revData, delegatedId.sign.privKey),
    }
    expect(verifyRevokeRecord(snap.ns1, forgedRev)).toBe(false)
    const revRes = store.mergeDelta({ ns1: { revoked: [forgedRev] } })
    expect(revRes.hasChanges).toBe(false)
    expect(revRes.rejectedReasons).toContain(`ns1.revoke:${legacyUntrustedId.deviceId}:invalid_sig`)
    expect(store.isRevoked(legacyUntrustedId.deviceId)).toBe(false)
    expect(verifyRevokeRecord(snap.ns1, {
      data: revData, signerDeviceId: rootId.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.revoke, revData, rootKey.privKey),
    })).toBe(true)
  })
})
