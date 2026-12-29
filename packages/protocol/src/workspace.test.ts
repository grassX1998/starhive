import { describe, expect, it } from 'vitest'

import {
  ZERO_HLC,
  compareHlc,
  formatHlc,
  hasWorkspaceV1,
  isZeroHlc,
  memberRecordRoleSchema,
  normalizeWorkspaceRole,
  ns2BucketOfKey,
  parseBrokerFrame,
  peerDirectoryEntrySchema,
  peerPresenceDataSchema,
  workspaceRoleSchema,
  workspaceSyncMessageSchema,
} from './index.js'

describe('workspace.v1 protocol primitives', () => {
  it('HLC 严格按 (pt, lc, nodeId) 全序比较', () => {
    const a = { pt: 1000, lc: 0, nodeId: 'dev_a' }
    const b = { pt: 1000, lc: 0, nodeId: 'dev_b' }
    const c = { pt: 1000, lc: 1, nodeId: 'dev_a' }
    const d = { pt: 1001, lc: 0, nodeId: 'dev_a' }

    expect(compareHlc(a, a)).toBe(0)
    expect(compareHlc(a, b)).toBeLessThan(0)
    expect(compareHlc(b, c)).toBeLessThan(0)
    expect(compareHlc(c, d)).toBeLessThan(0)
    expect(isZeroHlc(ZERO_HLC)).toBe(true)
    expect(isZeroHlc(a)).toBe(false)
    expect(formatHlc(c)).toBe('1000:1:dev_a')
  })

  it('ns2BucketOfKey 准确映射 9 个一级分桶', () => {
    expect(ns2BucketOfKey('model.provider')).toBe('model')
    expect(ns2BucketOfKey('instructions.text')).toBe('instructions')
    expect(ns2BucketOfKey('engines.codex')).toBe('engines')
    expect(ns2BucketOfKey('skill:code-review')).toBe('skill')
    expect(ns2BucketOfKey('mcp:github')).toBe('mcp')
    expect(ns2BucketOfKey('agent:explorer')).toBe('agent')
    expect(ns2BucketOfKey('secret:anthropic')).toBe('secret')
    expect(ns2BucketOfKey('release.source')).toBe('release')
    expect(ns2BucketOfKey('custom.flag')).toBe('other')
  })

  it('hasWorkspaceV1 与同步消息 Schema 正常解析', () => {
    expect(hasWorkspaceV1(['mesh.v1', 'workspace.v1'])).toBe(true)
    expect(hasWorkspaceV1(['mesh.v1'])).toBe(false)

    const wsId = `ws_${'a'.repeat(26)}`
    const sha = '0'.repeat(64)
    const parsed = workspaceSyncMessageSchema.parse({
      type: 'sync.hello',
      workspaceId: wsId,
      configEpoch: 1,
      gcFloorHlc: ZERO_HLC,
      lastSyncedHlc: { pt: 100, lc: 0, nodeId: 'dev_1' },
      digests: { ns1: sha, ns2: sha, ns3: sha, ns4: sha },
    })
    expect(parsed.type).toBe('sync.hello')
  })

  it('P0-8: peerPresenceDataSchema 与 peerDirectoryEntrySchema 前向兼容未知特性位并保留原文', () => {
    const wsId = `ws_${'b'.repeat(26)}`
    const features = ['mesh.v1', 'workspace.v1', 'agentConfig.v7', 'futureFeature.v99']

    const presence = peerPresenceDataSchema.parse({
      workspaceId: wsId,
      deviceId: 'dev_new',
      peerPort: 8445,
      hostname: 'node-new',
      os: 'linux',
      arch: 'x64',
      version: '9.9.9',
      webEnabled: false,
      features,
      caps: ['fs', 'git'],
      hlc: { pt: 1000, lc: 0, nodeId: 'dev_new' },
    })
    expect(presence.features).toEqual(features)

    const dirEntry = peerDirectoryEntrySchema.parse({
      deviceId: 'dev_new',
      hostname: 'node-new',
      os: 'linux',
      arch: 'x64',
      version: '9.9.9',
      peerPort: 8445,
      webEnabled: false,
      features,
      caps: ['fs', 'git'],
      lastSeenAt: null,
    })
    expect(dirEntry.features).toEqual(features)

    expect(
      peerPresenceDataSchema.safeParse({
        ...presence,
        features: [''],
      }).success,
    ).toBe(false)
    expect(
      peerDirectoryEntrySchema.safeParse({
        ...dirEntry,
        features: ['x'.repeat(65)],
      }).success,
    ).toBe(false)
  })

  it('P1-11: sync.keyIndexRes 兼容可选 epochs 与旧版无 epochs 帧', () => {
    const wsId = `ws_${'c'.repeat(26)}`
    const hlc = { pt: 1000, lc: 0, nodeId: 'dev_a' }

    const withEpochs = workspaceSyncMessageSchema.parse({
      type: 'sync.keyIndexRes',
      workspaceId: wsId,
      namespace: 'ns2',
      index: { 'agent.config': hlc },
      epochs: { 'agent.config': 3 },
    })
    expect(withEpochs.type).toBe('sync.keyIndexRes')
    if (withEpochs.type === 'sync.keyIndexRes') {
      expect(withEpochs.epochs).toEqual({ 'agent.config': 3 })
    }

    const legacy = workspaceSyncMessageSchema.parse({
      type: 'sync.keyIndexRes',
      workspaceId: wsId,
      namespace: 'ns2',
      index: { 'agent.config': hlc },
    })
    expect(legacy.type).toBe('sync.keyIndexRes')
    if (legacy.type === 'sync.keyIndexRes') {
      expect(legacy.epochs).toBeUndefined()
    }
  })

  it('NS4 peerPresence 与 PeerDirectory 对未来未知 feature 前向兼容，不触发 BAD_REQUEST', () => {
    const wsId = `ws_${'b'.repeat(26)}`
    const presenceData = {
      workspaceId: wsId,
      deviceId: 'dev_future',
      peerPort: 8445,
      hostname: 'future-node',
      os: 'linux',
      arch: 'x64',
      version: '0.99.0',
      webEnabled: true,
      features: ['mesh.v1', 'workspace.v1', 'tasks.v2', 'future.feature.v9'],
      caps: ['fs', 'git'],
      hlc: { pt: 1000, lc: 1, nodeId: 'dev_future' },
    }
    expect(peerPresenceDataSchema.parse(presenceData).features).toContain('future.feature.v9')

    const frame = parseBrokerFrame(
      JSON.stringify({
        t: 'evt',
        op: 'workspace.sync',
        body: {
          type: 'sync.delta',
          workspaceId: wsId,
          delta: {
            ns4: [
              {
                data: presenceData,
                signerDeviceId: 'dev_future',
                signature: 'sig-placeholder',
              },
            ],
          },
        },
      }),
    )
    expect(frame.ok).toBe(true)

    expect(
      peerDirectoryEntrySchema.parse({
        deviceId: 'dev_future',
        hostname: 'future-node',
        os: 'linux',
        arch: 'x64',
        version: '0.99.0',
        peerPort: 8445,
        webEnabled: true,
        features: ['mesh.v1', 'future.feature.v9'],
        caps: ['fs'],
        lastSeenAt: null,
      }).features,
    ).toContain('future.feature.v9')

    // 仍拒绝空串或非法空格字符
    expect(
      peerPresenceDataSchema.safeParse({
        ...presenceData,
        features: ['mesh.v1', 'bad feature!'],
      }).success,
    ).toBe(false)
  })

  it('memberRecordRoleSchema 前向兼容未知角色并归一为 member，同时拒绝非法格式且保持 workspaceRoleSchema 严格', () => {
    for (const validRole of ['root', 'member', 'trusted', 'untrusted', 'observer', 'auditor.v2', 'tier_1-a']) {
      expect(memberRecordRoleSchema.parse(validRole)).toBe(validRole)
      expect(normalizeWorkspaceRole(validRole)).toBe(validRole === 'root' ? 'root' : 'member')
    }

    for (const invalidRole of ['', 'bad role', 'Root', 'role!', 'a'.repeat(33)]) {
      expect(memberRecordRoleSchema.safeParse(invalidRole).success).toBe(false)
    }

    // 写入侧 workspaceRoleSchema 仍严格限定为 root / member
    expect(workspaceRoleSchema.safeParse('root').success).toBe(true)
    expect(workspaceRoleSchema.safeParse('member').success).toBe(true)
    expect(workspaceRoleSchema.safeParse('trusted').success).toBe(false)
    expect(workspaceRoleSchema.safeParse('observer').success).toBe(false)

    // workspace.sync NS1 delta 携带未来未知 role 可通过帧校验，不触发 1002 BAD_REQUEST
    const wsId = `ws_${'d'.repeat(26)}`
    const frame = parseBrokerFrame(
      JSON.stringify({
        t: 'evt',
        op: 'workspace.sync',
        body: {
          type: 'sync.delta',
          workspaceId: wsId,
          delta: {
            ns1: {
              members: [
                {
                  data: {
                    workspaceId: wsId,
                    deviceId: 'dev_future_role',
                    signPubKey: 'pub-sign',
                    boxPubKey: 'pub-box',
                    role: 'observer.v2',
                    label: 'future-node',
                    approvedAt: '2026-12-29T00:00:00.000Z',
                    approvedBy: 'dev_root',
                    hlc: { pt: 1000, lc: 1, nodeId: 'dev_root' },
                  },
                  signerDeviceId: 'dev_root',
                  signature: 'sig-placeholder',
                },
              ],
            },
          },
        },
      }),
    )
    expect(frame.ok).toBe(true)
  })
})
