import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
  BROKER_FEATURES,
  HANDSHAKE_ONLY_FEATURES,
  ZERO_HLC,
  hasTelemetryPullV1,
  parseBrokerFrame,
  peerPresenceDataSchema,
  toAnnouncedFeatures,
  type BrokerFeature,
  type PeerPresenceData,
} from './index.js'

/**
 * 旧版节点（握手专用特性上线前）的严格枚举：
 * 用当前特性列表排除握手专用位模拟上一版本，旧代码以 `z.enum(BROKER_FEATURES)` 解析 presence。
 */
const HANDSHAKE_ONLY_SET = new Set<string>(HANDSHAKE_ONLY_FEATURES)
const OLD_BROKER_FEATURES = BROKER_FEATURES.filter(
  feature => !HANDSHAKE_ONLY_SET.has(feature),
) as [BrokerFeature, ...BrokerFeature[]]

const oldPeerPresenceSchema = peerPresenceDataSchema.extend({
  features: z.array(z.enum(OLD_BROKER_FEATURES)),
})

describe('握手专用特性不进入签名公告', () => {
  it('toAnnouncedFeatures 过滤掉全部握手专用特性，保留其余已知特性', () => {
    const announced = toAnnouncedFeatures([...BROKER_FEATURES])
    for (const feature of HANDSHAKE_ONLY_FEATURES) {
      expect(announced).not.toContain(feature)
    }
    expect(announced).toContain('hostAgent.v1')
    expect(announced).toContain('workspace.v1')
    expect(announced).toHaveLength(BROKER_FEATURES.length - HANDSHAKE_ONLY_FEATURES.length)
  })

  it('新版生成的 presence 可被旧版严格枚举 schema 解析', () => {
    // 与 broker buildSignedPresence 生成的 NS4 presence 数据同形（签名不参与 schema 解析）。
    const presence: PeerPresenceData = {
      workspaceId: `ws_${'a'.repeat(26)}`,
      deviceId: 'dev_test',
      peerPort: 0,
      hostname: 'test-node',
      os: 'linux',
      arch: 'x64',
      version: '0.0.0',
      webEnabled: false,
      features: toAnnouncedFeatures([...BROKER_FEATURES]),
      caps: ['fs', 'git'],
      hlc: ZERO_HLC,
    }

    expect(peerPresenceDataSchema.safeParse(presence).success).toBe(true)
    expect(oldPeerPresenceSchema.safeParse(presence).success).toBe(true)
  })

  it('telemetry.pull.v1 属于握手专用特性且依赖 mesh.v1', () => {
    expect(HANDSHAKE_ONLY_FEATURES).toContain('telemetry.pull.v1')
    expect(toAnnouncedFeatures([...BROKER_FEATURES])).not.toContain('telemetry.pull.v1')
    expect(hasTelemetryPullV1(['mesh.v1'])).toBe(false)
    expect(hasTelemetryPullV1(['telemetry.pull.v1'])).toBe(false)
    expect(hasTelemetryPullV1(['mesh.v1', 'telemetry.pull.v1'])).toBe(true)
  })

  it('parseBrokerFrame 对未知 req/evt op 保留 unknownOp 元信息，畸形帧不附带 unknownOp', () => {
    const reqRes = parseBrokerFrame(
      JSON.stringify({ t: 'req', id: 'req-42', op: 'future.unknownOp', body: {} }),
    )
    expect(reqRes.ok).toBe(false)
    if (!reqRes.ok) {
      expect(reqRes.unknownOp).toEqual({ t: 'req', op: 'future.unknownOp', id: 'req-42' })
    }

    const evtRes = parseBrokerFrame(
      JSON.stringify({ t: 'evt', op: 'future.unknownEvt', body: { hello: 1 } }),
    )
    expect(evtRes.ok).toBe(false)
    if (!evtRes.ok) {
      expect(evtRes.unknownOp).toEqual({ t: 'evt', op: 'future.unknownEvt' })
    }

    const badJson = parseBrokerFrame('{not-json')
    expect(badJson.ok).toBe(false)
    if (!badJson.ok) expect(badJson.unknownOp).toBeUndefined()

    const badEnvelope = parseBrokerFrame(JSON.stringify({ t: 'req', op: 'projects.list', body: {} }))
    expect(badEnvelope.ok).toBe(false)
    if (!badEnvelope.ok) expect(badEnvelope.unknownOp).toBeUndefined()
  })
})
