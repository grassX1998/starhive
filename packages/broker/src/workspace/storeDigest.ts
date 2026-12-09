import {
  NS2_BUCKETS,
  ns2BucketOfKey,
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
} from '@starhive/protocol'

import { computeStateDigest } from './canonical.js'

export interface WorkspaceStateBuckets {
  ns1: Ns1State
  ns2: Record<string, Ns2Entry>
  ns3: Ns3State
  ns4: Record<string, SignedPeerPresence>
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
