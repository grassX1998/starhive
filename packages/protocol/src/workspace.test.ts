import { describe, expect, it } from 'vitest'

import {
  ZERO_HLC,
  compareHlc,
  formatHlc,
  hasWorkspaceV1,
  isZeroHlc,
  ns2BucketOfKey,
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
    expect(ns2BucketOfKey('engines.claude')).toBe('engines')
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
})
