import {
  ns2BucketOfKey,
  type DeviceSummary,
  type WebProxyTargetInput,
} from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  CLUSTER_PROXY_TARGET_CONFIG_PREFIX,
  applyClusterProxyTargetDelete,
  applyClusterProxyTargetUpsert,
  clusterProxyTargetConfigKey,
  isClusterProxyTargetDelta,
  listClusterProxyTargets,
  mergeProxyTargets,
  readClusterProxyTarget,
  resolveTargetEndpoint,
} from './clusterProxyTargets.js'
import { generateDeviceIdentity } from './crypto.js'
import { WorkspaceStore } from './store.js'

function makeSummary(overrides: Partial<DeviceSummary> & { deviceId: string }): DeviceSummary {
  return {
    hostname: overrides.deviceId,
    os: 'linux',
    arch: 'x64',
    version: '0.1.0',
    status: 'online',
    caps: [],
    lastSeenAt: '2026-12-31T08:00:00.000Z',
    ...overrides,
  }
}

describe('clusterProxyTargets (NS2 registry + dynamic endpoint resolution)', () => {
  it('writes proxy.target.<id> to NS2 other bucket and syncs upsert/delete deltas across peers', () => {
    const rootId = generateDeviceIdentity('dev-root')
    const peerId = generateDeviceIdentity('dev-peer')
    const { store: rootStore } = WorkspaceStore.initRoot({
      identity: rootId,
      label: 'root',
      webPassphrase: 'test-passphrase-123',
    })
    rootStore.approveDevice({
      deviceId: peerId.deviceId,
      signPubKey: peerId.sign.pubKey,
      boxPubKey: peerId.box.pubKey,
      label: 'peer',
    })
    const peerStore = new WorkspaceStore({ identity: peerId, snapshot: rootStore.getSnapshot() })

    const key = clusterProxyTargetConfigKey('grafana-ops')
    expect(key).toBe(`${CLUSTER_PROXY_TARGET_CONFIG_PREFIX}grafana-ops`)
    expect(ns2BucketOfKey(key)).toBe('other')

    const { target, delta: upsertDelta } = applyClusterProxyTargetUpsert(rootStore, 'grafana-ops', {
      label: 'Grafana',
      kind: 'generic',
      group: 'Ops',
      order: 5,
      allowUpstreamAuthorization: true,
      deviceEndpoint: { deviceId: 'dev-peer', port: 3000, basePath: '/grafana' },
    })
    expect(target.id).toBe('grafana-ops')
    expect(isClusterProxyTargetDelta(upsertDelta)).toBe(true)

    // 同步至对端节点
    const merged = peerStore.mergeDelta(upsertDelta)
    expect(merged.hasChanges).toBe(true)
    expect(readClusterProxyTarget(peerStore, 'grafana-ops')).toEqual(target)
    expect(listClusterProxyTargets(peerStore)).toHaveLength(1)

    // 删除生成 tombstone 并同步清理对端
    const { delta: deleteDelta } = applyClusterProxyTargetDelete(peerStore, 'grafana-ops')
    expect(isClusterProxyTargetDelta(deleteDelta)).toBe(true)
    rootStore.mergeDelta(deleteDelta)
    expect(readClusterProxyTarget(rootStore, 'grafana-ops')).toBeUndefined()
    expect(listClusterProxyTargets(rootStore)).toEqual([])
    expect(() => applyClusterProxyTargetDelete(rootStore, 'grafana-ops')).toThrow(/未找到/)
  })

  it('merges local over cluster targets and dynamically resolves Tailnet IP, loopback, offline, and SSRF rejection', () => {
    const localTargets: WebProxyTargetInput[] = [
      { id: 'dsh-shared', label: 'Local Override', kind: 'dsh', targetUrl: 'http://127.0.0.1:3080', order: 2 },
    ]
    const clusterTargets: WebProxyTargetInput[] = [
      { id: 'dsh-shared', label: 'Cluster Shadowed', kind: 'dsh', targetUrl: 'http://100.64.0.9:3080', order: 1 },
      {
        id: 'self-loop',
        label: 'Self Loopback',
        kind: 'generic',
        order: 0,
        deviceEndpoint: { deviceId: 'dev-self', port: 8088, basePath: '/ui', preferLoopback: true },
      },
      {
        id: 'peer-dyn',
        label: 'Peer Dynamic',
        kind: 'generic',
        order: 1,
        deviceEndpoint: { deviceId: 'dev-peer', protocol: 'https', port: 9090, basePath: '/prom' },
      },
      {
        id: 'peer-off',
        label: 'Peer Offline',
        kind: 'generic',
        order: 3,
        deviceEndpoint: { deviceId: 'dev-off', port: 3000 },
      },
      {
        id: 'peer-ssrf',
        label: 'Peer Malicious IP',
        kind: 'generic',
        order: 4,
        deviceEndpoint: { deviceId: 'dev-evil', port: 80 },
      },
    ]

    let peerIp = '100.64.0.11'
    const peerSource = {
      selfDeviceId: 'dev-self',
      listSummaries: (): DeviceSummary[] => [
        makeSummary({ deviceId: 'dev-self', tailnet: { ip: '100.64.0.5', name: 'self' } }),
        makeSummary({ deviceId: 'dev-peer', tailnet: { ip: peerIp, name: 'peer' } }),
        makeSummary({ deviceId: 'dev-off', status: 'offline', tailnet: { ip: '100.64.0.22', name: 'off' } }),
        makeSummary({ deviceId: 'dev-evil', tailnet: { ip: '169.254.169.254', name: 'meta' } }),
      ],
    }

    const merged = mergeProxyTargets(localTargets, clusterTargets, peerSource)
    expect(merged.map(t => [t.id, t.source, t.resolved, t.resolvedTargetUrl])).toEqual([
      ['self-loop', 'cluster', true, 'http://127.0.0.1:8088/ui'],
      ['peer-dyn', 'cluster', true, 'https://100.64.0.11:9090/prom'],
      ['dsh-shared', 'local', true, 'http://127.0.0.1:3080'],
      ['peer-off', 'cluster', false, undefined],
      ['peer-ssrf', 'cluster', false, undefined],
    ])
    expect(merged[2]?.label).toBe('Local Override')
    expect(merged[3]?.unresolvedReason).toContain('offline')
    expect(merged[4]?.unresolvedReason).toContain('SSRF')

    // Peer Tailnet IP 漂移后，下次动态解析立即生效
    peerIp = '100.64.0.99'
    const updated = resolveTargetEndpoint(merged[1]!, peerSource)
    expect(updated).toEqual({ resolved: true, targetUrl: 'https://100.64.0.99:9090/prom' })
  })
})
