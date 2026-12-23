import {
  BROKER_FEATURES,
  HANDSHAKE_ONLY_FEATURES,
  hasTelemetryPullV1,
  toAnnouncedFeatures,
} from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { buildBrokerRequestedFeatures } from './helloAndHeartbeat.js'

describe('buildBrokerRequestedFeatures', () => {
  it('covers 100% of BROKER_FEATURES with no duplicates when all capability flags are enabled', () => {
    const features = buildBrokerRequestedFeatures({
      hasAgentConfig: true,
      hasEngines: true,
      hasChat: true,
      hasScm: true,
      hasUsage: true,
      hasRoot: true,
      hasWorkspace: true,
    })

    expect(new Set(features).size).toBe(features.length)
    expect([...features].sort()).toEqual([...BROKER_FEATURES].sort())
  })

  it('gates mesh.v1 and telemetry.pull.v1 behind hasRoot and keeps handshake-only features out of announcements', () => {
    const withoutRoot = buildBrokerRequestedFeatures({
      hasAgentConfig: true,
      hasEngines: true,
      hasChat: true,
      hasScm: true,
      hasUsage: true,
      hasRoot: false,
      hasWorkspace: true,
    })
    expect(withoutRoot).not.toContain('mesh.v1')
    expect(withoutRoot).not.toContain('telemetry.pull.v1')
    expect(hasTelemetryPullV1(withoutRoot)).toBe(false)

    const withRoot = buildBrokerRequestedFeatures({
      hasAgentConfig: false,
      hasEngines: false,
      hasChat: false,
      hasScm: false,
      hasUsage: false,
      hasRoot: true,
      hasWorkspace: false,
    })
    expect(withRoot).toEqual(['mesh.v1', 'telemetry.pull.v1'])
    expect(hasTelemetryPullV1(withRoot)).toBe(true)

    const announced = toAnnouncedFeatures(withRoot)
    expect(announced).toContain('mesh.v1')
    for (const handshakeOnly of HANDSHAKE_ONLY_FEATURES) {
      expect(announced).not.toContain(handshakeOnly)
    }
  })
})
