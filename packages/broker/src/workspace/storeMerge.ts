import {
  MAX_PENDING_JOIN_REQUESTS,
  NS2_BUCKETS,
  WORKSPACE_DOMAIN_SEP,
  ZERO_HLC,
  compareHlc,
  ns2BucketOfKey,
  workspaceSnapshotSchema,
  type Hlc,
  type Ns1Delta,
  type Ns1State,
  type Ns2BucketName,
  type Ns2Entry,
  type Ns3Delta,
  type Ns3State,
  type SignedPeerPresence,
  type SyncDigests,
  type SyncNamespace,
  type WorkspaceDelta,
  type WorkspaceSnapshot,
} from '@starhive/protocol'

import type { WorkspaceBlobStore } from './blobStore.js'
import { computeStateDigest } from './canonical.js'
import type { HlcClock } from './hlc.js'
import {
  isSignedByRoot,
  verifyCheckpointRecord,
  verifyDelegationRecord,
  verifyGcFloorRecord,
  verifyJoinReject,
  verifyJoinRequest,
  verifyMemberRecord,
  verifyNs1StateIntegrity,
  verifyNs2Entry,
  verifyPeerPresence,
  verifyRevokeRecord,
  verifyWebAuthRecord,
} from './storeVerify.js'

export interface WorkspaceStateBuckets {
  ns1: Ns1State
  ns2: Record<string, Ns2Entry>
  ns3: Ns3State
  ns4: Record<string, SignedPeerPresence>
}

export interface MergeResult {
  changedDelta: WorkspaceDelta
  hasChanges: boolean
  kickedDevices: string[]
  missingBlobs: string[]
  rejectedReasons: string[]
  pendingNs2Entries: Ns2Entry[]
  /** 兼容旧节点（不带 keyIndex.epochs）：当入站低 epoch 条目被本机更高 epoch 覆盖时，回推本机高 epoch 条目打破脑裂。 */
  supersededDelta?: WorkspaceDelta
}

export function isDeltaEmpty(delta: WorkspaceDelta): boolean {
  const ns1 = delta.ns1
  const hasNs1 =
    ns1 !== undefined &&
    (ns1.checkpoint !== undefined ||
      ns1.gcFloor !== undefined ||
      ns1.webAuth !== undefined ||
      (ns1.members?.length ?? 0) > 0 ||
      (ns1.delegations?.length ?? 0) > 0 ||
      (ns1.revoked?.length ?? 0) > 0)
  const hasNs2 = (delta.ns2?.length ?? 0) > 0
  const hasNs3 =
    delta.ns3 !== undefined &&
    ((delta.ns3.requests?.length ?? 0) > 0 || (delta.ns3.rejected?.length ?? 0) > 0)
  const hasNs4 = (delta.ns4?.length ?? 0) > 0
  return !hasNs1 && !hasNs2 && !hasNs3 && !hasNs4
}

export function findMaxHlcInSnapshot(snapshot: WorkspaceSnapshot): Hlc {
  let max = ZERO_HLC
  const consider = (h: Hlc): void => {
    if (compareHlc(h, max) > 0) max = h
  }
  consider(snapshot.ns1.checkpoint.data.hlc)
  consider(snapshot.ns1.gcFloor.data.hlc)
  consider(snapshot.ns1.webAuth.data.hlc)
  for (const m of Object.values(snapshot.ns1.members)) consider(m.data.hlc)
  for (const d of Object.values(snapshot.ns1.delegations)) consider(d.data.hlc)
  for (const r of Object.values(snapshot.ns1.revoked)) consider(r.data.hlc)
  for (const e of Object.values(snapshot.ns2)) consider(e.data.hlc)
  for (const rej of Object.values(snapshot.ns3.rejected)) consider(rej.data.hlc)
  for (const p of Object.values(snapshot.ns4)) consider(p.data.hlc)
  return max
}

export function compactExpiredTombstones(state: WorkspaceStateBuckets): void {
  const floor = state.ns1.gcFloor.data.floorHlc
  for (const [key, entry] of Object.entries(state.ns2)) {
    if (entry.data.deleted && compareHlc(entry.data.hlc, floor) < 0) {
      delete state.ns2[key]
    }
  }
}

export function pruneExpiredRequests(ns3: Ns3State, nowMs: number): void {
  for (const [id, req] of Object.entries(ns3.requests)) {
    if (Date.parse(req.data.expiresAt) <= nowMs) {
      delete ns3.requests[id]
    }
  }
}

/**
 * 确定性强序合并状态机（`NS1 → NS2 → NS3 → NS4`）：
 * - NS1 优先收敛，确保吊销与 Checkpoint 永远先于配置生效；
 * - NS2 实施 Blob-Before-Commit 原子守卫；
 * - 远端时钟超前超过 `MAX_CLOCK_DRIFT_MS` 自动熔断拒收。
 */
export function mergeWorkspaceDelta(input: {
  state: WorkspaceStateBuckets
  delta: WorkspaceDelta
  clock: HlcClock
  blobs: WorkspaceBlobStore
  nowMs: number
}): MergeResult {
  const { state, delta, clock, blobs, nowMs } = input
  const changed: WorkspaceDelta = {}
  const kickedDevices: string[] = []
  const missingBlobs = new Set<string>()
  const rejectedReasons: string[] = []
  const pendingNs2Entries: Ns2Entry[] = []
  const supersededNs1: Ns1Delta = {}
  const supersededNs2: Ns2Entry[] = []

  const observeOrReject = (hlc: Hlc, label: string): boolean => {
    const res = clock.observe(hlc)
    if (!res.ok) {
      rejectedReasons.push(`${label}:clock_drift(${res.driftMs}ms)`)
      return false
    }
    return true
  }

  // 1. Merge NS1
  if (delta.ns1 !== undefined) {
    const ns1Out: Ns1Delta = {}
    let checkpointAdvanced = false

    for (const del of delta.ns1.delegations ?? []) {
      if (!verifyDelegationRecord(state.ns1, del)) {
        rejectedReasons.push(`ns1.delegation:${del.data.deviceId}:invalid_sig`)
        continue
      }
      if (!observeOrReject(del.data.hlc, `ns1.delegation:${del.data.deviceId}`)) continue
      // Root 签发 delegation 时清除冲突的非 Root 历史吊销记录，避免重启时 NS1 完整性校验变砖。
      const existingRev = state.ns1.revoked[del.data.deviceId]
      if (
        existingRev !== undefined &&
        !isSignedByRoot(
          state.ns1,
          WORKSPACE_DOMAIN_SEP.revoke,
          existingRev.data,
          existingRev.signature,
        )
      ) {
        delete state.ns1.revoked[del.data.deviceId]
      }
      const prev = state.ns1.delegations[del.data.deviceId]
      if (prev === undefined || compareHlc(del.data.hlc, prev.data.hlc) > 0) {
        state.ns1.delegations[del.data.deviceId] = structuredClone(del)
        ns1Out.delegations = [...(ns1Out.delegations ?? []), structuredClone(del)]
      }
    }

    // 先处理 Root 签发的吊销（优先撤权被吊销的次级 Trusted），普通 Trusted 吊销在 members 合并后处理，
    // 确保同帧到达的 (member + trusted revoke) 可完成目标成员归属核验并保持冷启动完整性。
    const deferredNonRootRevokes: NonNullable<Ns1Delta['revoked']> = []
    for (const rev of delta.ns1.revoked ?? []) {
      if (isSignedByRoot(state.ns1, WORKSPACE_DOMAIN_SEP.revoke, rev.data, rev.signature)) {
        if (!verifyRevokeRecord(state.ns1, rev)) {
          rejectedReasons.push(`ns1.revoke:${rev.data.deviceId}:invalid_sig`)
          continue
        }
        if (!observeOrReject(rev.data.hlc, `ns1.revoke:${rev.data.deviceId}`)) continue
        if (state.ns1.revoked[rev.data.deviceId] === undefined) {
          state.ns1.revoked[rev.data.deviceId] = structuredClone(rev)
          ns1Out.revoked = [...(ns1Out.revoked ?? []), structuredClone(rev)]
          kickedDevices.push(rev.data.deviceId)
          delete state.ns4[rev.data.deviceId]
        }
      } else {
        deferredNonRootRevokes.push(rev)
      }
    }

    if (delta.ns1.checkpoint !== undefined) {
      const cp = delta.ns1.checkpoint
      if (!verifyCheckpointRecord(state.ns1, cp)) {
        rejectedReasons.push('ns1.checkpoint:invalid_sig')
      } else if (
        cp.data.epoch > state.ns1.checkpoint.data.epoch &&
        observeOrReject(cp.data.hlc, 'ns1.checkpoint')
      ) {
        state.ns1.checkpoint = structuredClone(cp)
        ns1Out.checkpoint = structuredClone(cp)
        checkpointAdvanced = true
      } else if (cp.data.epoch < state.ns1.checkpoint.data.epoch) {
        supersededNs1.checkpoint = structuredClone(state.ns1.checkpoint)
      }
    }

    if (delta.ns1.gcFloor !== undefined) {
      const gc = delta.ns1.gcFloor
      if (!verifyGcFloorRecord(state.ns1, gc)) {
        rejectedReasons.push('ns1.gcFloor:invalid_sig')
      } else if (
        compareHlc(gc.data.floorHlc, state.ns1.gcFloor.data.floorHlc) > 0 &&
        observeOrReject(gc.data.hlc, 'ns1.gcFloor')
      ) {
        state.ns1.gcFloor = structuredClone(gc)
        ns1Out.gcFloor = structuredClone(gc)
        compactExpiredTombstones(state)
      }
    }

    for (const mem of delta.ns1.members ?? []) {
      if (!verifyMemberRecord(state.ns1, mem)) {
        rejectedReasons.push(`ns1.member:${mem.data.deviceId}:invalid_sig`)
        continue
      }
      if (!observeOrReject(mem.data.hlc, `ns1.member:${mem.data.deviceId}`)) continue
      if (state.ns1.revoked[mem.data.deviceId] !== undefined) continue
      const prev = state.ns1.members[mem.data.deviceId]
      const delegation = state.ns1.delegations[mem.data.deviceId]
      const rootSupersedesStale =
        prev !== undefined &&
        delegation !== undefined &&
        prev.data.signPubKey !== delegation.data.signPubKey &&
        mem.data.signPubKey === delegation.data.signPubKey &&
        isSignedByRoot(state.ns1, WORKSPACE_DOMAIN_SEP.member, mem.data, mem.signature)
      if (prev === undefined || rootSupersedesStale || compareHlc(mem.data.hlc, prev.data.hlc) > 0) {
        state.ns1.members[mem.data.deviceId] = structuredClone(mem)
        ns1Out.members = [...(ns1Out.members ?? []), structuredClone(mem)]
        for (const [reqId, req] of Object.entries(state.ns3.requests)) {
          if (req.data.deviceId === mem.data.deviceId) delete state.ns3.requests[reqId]
        }
      }
    }

    for (const rev of deferredNonRootRevokes) {
      if (!verifyRevokeRecord(state.ns1, rev)) {
        rejectedReasons.push(`ns1.revoke:${rev.data.deviceId}:invalid_sig`)
        continue
      }
      if (!observeOrReject(rev.data.hlc, `ns1.revoke:${rev.data.deviceId}`)) continue
      if (state.ns1.revoked[rev.data.deviceId] === undefined) {
        state.ns1.revoked[rev.data.deviceId] = structuredClone(rev)
        ns1Out.revoked = [...(ns1Out.revoked ?? []), structuredClone(rev)]
        kickedDevices.push(rev.data.deviceId)
        delete state.ns4[rev.data.deviceId]
      }
    }

    if (delta.ns1.webAuth !== undefined) {
      const wa = delta.ns1.webAuth
      if (!verifyWebAuthRecord(state.ns1, wa)) {
        rejectedReasons.push('ns1.webAuth:invalid_sig')
      } else if (
        (wa.data.epoch > state.ns1.webAuth.data.epoch ||
          (wa.data.epoch === state.ns1.webAuth.data.epoch &&
            compareHlc(wa.data.hlc, state.ns1.webAuth.data.hlc) > 0)) &&
        observeOrReject(wa.data.hlc, 'ns1.webAuth')
      ) {
        state.ns1.webAuth = structuredClone(wa)
        ns1Out.webAuth = structuredClone(wa)
      } else if (wa.data.epoch < state.ns1.webAuth.data.epoch) {
        supersededNs1.webAuth = structuredClone(state.ns1.webAuth)
      }
    }

    if (checkpointAdvanced) {
      const newEpoch = state.ns1.checkpoint.data.epoch
      for (const [key, existing] of Object.entries(state.ns2)) {
        if (existing.data.epoch < newEpoch && state.ns1.revoked[existing.signerDeviceId] !== undefined) {
          delete state.ns2[key]
        }
      }
    }

    if (
      ns1Out.checkpoint !== undefined ||
      ns1Out.gcFloor !== undefined ||
      ns1Out.webAuth !== undefined ||
      (ns1Out.members?.length ?? 0) > 0 ||
      (ns1Out.delegations?.length ?? 0) > 0 ||
      (ns1Out.revoked?.length ?? 0) > 0
    ) {
      changed.ns1 = ns1Out
    }
  }

  // 2. Merge NS2（带 Blob-Before-Commit 原子守卫）
  if (delta.ns2 !== undefined) {
    const ns2Out: Ns2Entry[] = []
    for (const entry of delta.ns2) {
      if (!verifyNs2Entry(state.ns1, entry)) {
        rejectedReasons.push(`ns2:${entry.data.key}:invalid_sig_or_epoch`)
        const prev = state.ns2[entry.data.key]
        if (prev !== undefined && entry.data.epoch < prev.data.epoch) {
          supersededNs2.push(structuredClone(prev))
        }
        continue
      }
      if (!observeOrReject(entry.data.hlc, `ns2:${entry.data.key}`)) continue
      if (
        entry.data.deleted &&
        compareHlc(entry.data.hlc, state.ns1.gcFloor.data.floorHlc) < 0
      ) {
        continue
      }
      const prev = state.ns2[entry.data.key]
      const wins =
        prev === undefined ||
        entry.data.epoch > prev.data.epoch ||
        (entry.data.epoch === prev.data.epoch && compareHlc(entry.data.hlc, prev.data.hlc) > 0)
      if (!wins) {
        if (prev !== undefined && entry.data.epoch < prev.data.epoch) {
          supersededNs2.push(structuredClone(prev))
        }
        continue
      }

      const entryMissing: string[] = []
      if (!entry.data.deleted && entry.data.blobRefs !== undefined) {
        for (const ref of entry.data.blobRefs) {
          if (!blobs.has(ref.sha256)) {
            entryMissing.push(ref.sha256)
            missingBlobs.add(ref.sha256)
          }
        }
      }
      if (entryMissing.length > 0) {
        pendingNs2Entries.push(structuredClone(entry))
        continue
      }

      state.ns2[entry.data.key] = structuredClone(entry)
      ns2Out.push(structuredClone(entry))
    }
    if (ns2Out.length > 0) changed.ns2 = ns2Out
  }

  // 3. Merge NS3
  if (delta.ns3 !== undefined) {
    const ns3Out: Ns3Delta = {}
    pruneExpiredRequests(state.ns3, nowMs)

    for (const rej of delta.ns3.rejected ?? []) {
      if (!verifyJoinReject(state.ns1, rej)) {
        rejectedReasons.push(`ns3.reject:${rej.data.requestId}:invalid_sig`)
        continue
      }
      if (!observeOrReject(rej.data.hlc, `ns3.reject:${rej.data.requestId}`)) continue
      if (state.ns3.rejected[rej.data.requestId] === undefined) {
        state.ns3.rejected[rej.data.requestId] = structuredClone(rej)
        delete state.ns3.requests[rej.data.requestId]
        ns3Out.rejected = [...(ns3Out.rejected ?? []), structuredClone(rej)]
      }
    }

    for (const req of delta.ns3.requests ?? []) {
      if (!verifyJoinRequest(state.ns1.workspaceId, req, nowMs)) {
        rejectedReasons.push(`ns3.req:${req.data.requestId}:invalid`)
        continue
      }
      if (
        state.ns3.rejected[req.data.requestId] !== undefined ||
        state.ns1.members[req.data.deviceId] !== undefined ||
        state.ns1.revoked[req.data.deviceId] !== undefined
      ) {
        continue
      }
      if (state.ns3.requests[req.data.requestId] !== undefined) continue
      if (Object.keys(state.ns3.requests).length >= MAX_PENDING_JOIN_REQUESTS) {
        rejectedReasons.push(`ns3.req:${req.data.requestId}:queue_full`)
        continue
      }
      state.ns3.requests[req.data.requestId] = structuredClone(req)
      ns3Out.requests = [...(ns3Out.requests ?? []), structuredClone(req)]
    }

    if ((ns3Out.requests?.length ?? 0) > 0 || (ns3Out.rejected?.length ?? 0) > 0) {
      changed.ns3 = ns3Out
    }
  }

  // 4. Merge NS4
  if (delta.ns4 !== undefined) {
    const ns4Out: SignedPeerPresence[] = []
    for (const p of delta.ns4) {
      if (!verifyPeerPresence(state.ns1, p)) {
        rejectedReasons.push(`ns4:${p.data.deviceId}:invalid_sig`)
        continue
      }
      if (!observeOrReject(p.data.hlc, `ns4:${p.data.deviceId}`)) continue
      const prev = state.ns4[p.data.deviceId]
      if (prev === undefined || compareHlc(p.data.hlc, prev.data.hlc) > 0) {
        state.ns4[p.data.deviceId] = structuredClone(p)
        ns4Out.push(structuredClone(p))
      }
    }
    if (ns4Out.length > 0) changed.ns4 = ns4Out
  }

  const supersededDelta: WorkspaceDelta = {}
  if (supersededNs1.checkpoint !== undefined || supersededNs1.webAuth !== undefined) {
    supersededDelta.ns1 = supersededNs1
  }
  if (supersededNs2.length > 0) supersededDelta.ns2 = supersededNs2

  return {
    changedDelta: changed,
    hasChanges: !isDeltaEmpty(changed),
    kickedDevices,
    missingBlobs: [...missingBlobs],
    rejectedReasons,
    pendingNs2Entries,
    ...(isDeltaEmpty(supersededDelta) ? {} : { supersededDelta }),
  }
}

/** 超长离线后的全量快照重置（严格校验全部签名与 Blob 完整性）。 */
export function applyWorkspaceSnapshotReset(input: {
  state: WorkspaceStateBuckets
  snapshot: WorkspaceSnapshot
  blobs: WorkspaceBlobStore
  nowMs: number
}):
  | { ok: true; applied: true; kickedDevices: string[]; maxHlc: Hlc }
  | { ok: true; applied: false; missingBlobs: string[] }
  | { ok: false; reason: string } {
  const { state, snapshot, blobs, nowMs } = input
  const parsed = workspaceSnapshotSchema.parse(snapshot)
  const workspaceId = state.ns1.workspaceId
  if (parsed.ns1.rootPubKey !== state.ns1.rootPubKey) {
    return { ok: false, reason: 'Remote snapshot rootPubKey mismatch' }
  }
  if (!verifyNs1StateIntegrity(parsed.ns1, workspaceId)) {
    return { ok: false, reason: 'Remote snapshot NS1 integrity failed' }
  }
  // 防回滚单调性校验：拒绝历史快照回退 checkpoint epoch、gcFloor 或 webAuth epoch。
  if (parsed.ns1.checkpoint.data.epoch < state.ns1.checkpoint.data.epoch) {
    return { ok: false, reason: 'Remote snapshot checkpoint epoch rollback rejected' }
  }
  if (compareHlc(parsed.ns1.gcFloor.data.floorHlc, state.ns1.gcFloor.data.floorHlc) < 0) {
    return { ok: false, reason: 'Remote snapshot gcFloor rollback rejected' }
  }
  if (parsed.ns1.webAuth.data.epoch < state.ns1.webAuth.data.epoch) {
    return { ok: false, reason: 'Remote snapshot webAuth epoch rollback rejected' }
  }

  // Revoke-Wins 并集保留：合并本地已有合法吊销记录，杜绝历史快照复活已吊销设备。
  const mergedNs1: Ns1State = structuredClone(parsed.ns1)
  for (const [id, localRev] of Object.entries(state.ns1.revoked)) {
    if (mergedNs1.revoked[id] !== undefined) continue
    if (isSignedByRoot(mergedNs1, WORKSPACE_DOMAIN_SEP.revoke, localRev.data, localRev.signature)) {
      mergedNs1.revoked[id] = structuredClone(localRev)
      continue
    }
    const localMem = state.ns1.members[id]
    if (
      mergedNs1.members[id] === undefined &&
      localMem !== undefined &&
      mergedNs1.delegations[id] === undefined &&
      id !== mergedNs1.rootDeviceId &&
      verifyMemberRecord(mergedNs1, localMem)
    ) {
      mergedNs1.members[id] = structuredClone(localMem)
    }
    if (verifyRevokeRecord(mergedNs1, localRev)) {
      mergedNs1.revoked[id] = structuredClone(localRev)
    }
  }
  if (!verifyNs1StateIntegrity(mergedNs1, workspaceId)) {
    return { ok: false, reason: 'Merged snapshot NS1 integrity failed' }
  }

  const missingBlobs = new Set<string>()
  const validNs2: Record<string, Ns2Entry> = {}
  for (const [key, entry] of Object.entries(parsed.ns2)) {
    if (entry.data.key !== key) continue
    if (!verifyNs2Entry(mergedNs1, entry)) continue
    if (!entry.data.deleted && entry.data.blobRefs !== undefined) {
      for (const ref of entry.data.blobRefs) {
        if (!blobs.has(ref.sha256)) missingBlobs.add(ref.sha256)
      }
    }
    validNs2[key] = structuredClone(entry)
  }
  if (missingBlobs.size > 0) {
    return { ok: true, applied: false, missingBlobs: [...missingBlobs] }
  }

  const prevRevoked = new Set(Object.keys(state.ns1.revoked))
  const kickedDevices = Object.keys(mergedNs1.revoked).filter(id => !prevRevoked.has(id))

  const validNs3: Ns3State = { requests: {}, rejected: {} }
  for (const [id, rej] of Object.entries(parsed.ns3.rejected)) {
    if (verifyJoinReject(mergedNs1, rej)) validNs3.rejected[id] = structuredClone(rej)
  }
  for (const [id, req] of Object.entries(parsed.ns3.requests)) {
    if (
      validNs3.rejected[id] === undefined &&
      mergedNs1.members[req.data.deviceId] === undefined &&
      mergedNs1.revoked[req.data.deviceId] === undefined &&
      verifyJoinRequest(workspaceId, req, nowMs)
    ) {
      validNs3.requests[id] = structuredClone(req)
    }
  }

  const validNs4: Record<string, SignedPeerPresence> = {}
  for (const [id, p] of Object.entries(parsed.ns4)) {
    if (verifyPeerPresence(mergedNs1, p)) validNs4[id] = structuredClone(p)
  }

  state.ns1 = mergedNs1
  state.ns2 = validNs2
  state.ns3 = validNs3
  state.ns4 = validNs4
  const maxHlc = findMaxHlcInSnapshot({
    version: 1,
    ns1: state.ns1,
    ns2: state.ns2,
    ns3: state.ns3,
    ns4: state.ns4,
  })
  return { ok: true, applied: true, kickedDevices, maxHlc }
}

export function computeWorkspaceDigests(state: WorkspaceStateBuckets): SyncDigests {
  return {
    ns1: computeStateDigest(state.ns1),
    ns2: computeStateDigest(state.ns2),
    ns3: computeStateDigest(state.ns3),
    ns4: computeStateDigest(state.ns4),
  }
}

export function computeNs2BucketDigests(
  ns2: Record<string, Ns2Entry>,
): Record<Ns2BucketName, string> {
  const grouped: Record<Ns2BucketName, Record<string, Ns2Entry>> = {
    model: {},
    instructions: {},
    engines: {},
    skill: {},
    mcp: {},
    agent: {},
    secret: {},
    release: {},
    other: {},
  }
  for (const [key, entry] of Object.entries(ns2)) {
    grouped[ns2BucketOfKey(key)][key] = entry
  }
  const result = {} as Record<Ns2BucketName, string>
  for (const bucket of NS2_BUCKETS) {
    result[bucket] = computeStateDigest(grouped[bucket])
  }
  return result
}

export function buildNamespaceKeyIndex(
  state: WorkspaceStateBuckets,
  namespace: SyncNamespace,
  buckets?: readonly Ns2BucketName[],
): Record<string, Hlc> {
  const index: Record<string, Hlc> = {}
  if (namespace === 'ns1') {
    index['checkpoint'] = state.ns1.checkpoint.data.hlc
    index['gcFloor'] = state.ns1.gcFloor.data.hlc
    index['webAuth'] = state.ns1.webAuth.data.hlc
    for (const [id, m] of Object.entries(state.ns1.members)) index[`member:${id}`] = m.data.hlc
    for (const [id, d] of Object.entries(state.ns1.delegations)) {
      index[`delegation:${id}`] = d.data.hlc
    }
    for (const [id, r] of Object.entries(state.ns1.revoked)) index[`revoke:${id}`] = r.data.hlc
    return index
  }
  if (namespace === 'ns2') {
    const allowed = buckets === undefined ? null : new Set(buckets)
    for (const [key, entry] of Object.entries(state.ns2)) {
      if (allowed !== null && !allowed.has(ns2BucketOfKey(key))) continue
      index[key] = entry.data.hlc
    }
    return index
  }
  if (namespace === 'ns3') {
    for (const [id, req] of Object.entries(state.ns3.requests)) {
      index[`req:${id}`] = {
        pt: Date.parse(req.data.createdAt) || 1,
        lc: 0,
        nodeId: req.data.deviceId,
      }
    }
    for (const [id, rej] of Object.entries(state.ns3.rejected)) {
      index[`rej:${id}`] = rej.data.hlc
    }
    return index
  }
  for (const [id, p] of Object.entries(state.ns4)) {
    index[id] = p.data.hlc
  }
  return index
}

/** 构造与 buildNamespaceKeyIndex 对齐的 key -> epoch 映射（仅 NS1 checkpoint/webAuth 与 NS2 携带 epoch）。 */
export function buildNamespaceKeyEpochs(
  state: WorkspaceStateBuckets,
  namespace: SyncNamespace,
  buckets?: readonly Ns2BucketName[],
): Record<string, number> {
  const epochs: Record<string, number> = {}
  if (namespace === 'ns1') {
    epochs['checkpoint'] = state.ns1.checkpoint.data.epoch
    epochs['webAuth'] = state.ns1.webAuth.data.epoch
    return epochs
  }
  if (namespace === 'ns2') {
    const allowed = buckets === undefined ? null : new Set(buckets)
    for (const [key, entry] of Object.entries(state.ns2)) {
      if (allowed !== null && !allowed.has(ns2BucketOfKey(key))) continue
      epochs[key] = entry.data.epoch
    }
  }
  return epochs
}

export function exportNamespaceEntries(
  state: WorkspaceStateBuckets,
  namespace: SyncNamespace,
  keys: readonly string[],
): WorkspaceDelta {
  if (namespace === 'ns1') {
    const ns1: Ns1Delta = {}
    for (const key of keys) {
      if (key === 'checkpoint') ns1.checkpoint = structuredClone(state.ns1.checkpoint)
      else if (key === 'gcFloor') ns1.gcFloor = structuredClone(state.ns1.gcFloor)
      else if (key === 'webAuth') ns1.webAuth = structuredClone(state.ns1.webAuth)
      else if (key.startsWith('member:')) {
        const rec = state.ns1.members[key.slice(7)]
        if (rec !== undefined) ns1.members = [...(ns1.members ?? []), structuredClone(rec)]
      } else if (key.startsWith('delegation:')) {
        const rec = state.ns1.delegations[key.slice(11)]
        if (rec !== undefined) ns1.delegations = [...(ns1.delegations ?? []), structuredClone(rec)]
      } else if (key.startsWith('revoke:')) {
        const rec = state.ns1.revoked[key.slice(7)]
        if (rec !== undefined) ns1.revoked = [...(ns1.revoked ?? []), structuredClone(rec)]
      }
    }
    return { ns1 }
  }
  if (namespace === 'ns2') {
    const entries: Ns2Entry[] = []
    for (const key of keys) {
      const entry = state.ns2[key]
      if (entry !== undefined) entries.push(structuredClone(entry))
    }
    return entries.length > 0 ? { ns2: entries } : {}
  }
  if (namespace === 'ns3') {
    const ns3: Ns3Delta = {}
    for (const key of keys) {
      if (key.startsWith('req:')) {
        const rec = state.ns3.requests[key.slice(4)]
        if (rec !== undefined) ns3.requests = [...(ns3.requests ?? []), structuredClone(rec)]
      } else if (key.startsWith('rej:')) {
        const rec = state.ns3.rejected[key.slice(4)]
        if (rec !== undefined) ns3.rejected = [...(ns3.rejected ?? []), structuredClone(rec)]
      }
    }
    return { ns3 }
  }
  const list: SignedPeerPresence[] = []
  for (const key of keys) {
    const p = state.ns4[key]
    if (p !== undefined) list.push(structuredClone(p))
  }
  return list.length > 0 ? { ns4: list } : {}
}
