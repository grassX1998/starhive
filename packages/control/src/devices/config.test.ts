import { describe, expect, it } from 'vitest'
import { DEFAULT_HEARTBEAT_INTERVAL_MS, resolveDevicesConfig } from './config.js'

describe('devices config after SSH registration retirement', () => {
  it('fills heartbeat and audit defaults without any SSH surface', () => {
    const resolved = resolveDevicesConfig({})
    expect(resolved.heartbeatIntervalMs).toBe(DEFAULT_HEARTBEAT_INTERVAL_MS)
    expect(resolved.offlineThresholdMs).toBe(DEFAULT_HEARTBEAT_INTERVAL_MS * 3)
    expect('sshTargets' in resolved).toBe(false)
    expect('sshBootstrapMode' in resolved).toBe(false)
    expect('sshCredentialKeyPath' in resolved).toBe(false)
    expect('sshReleaseDir' in resolved).toBe(false)
  })

  it('validates the self device id and non-negative durations', () => {
    expect(() => resolveDevicesConfig({ selfDeviceId: 'not-a-device' })).toThrow(/dev_\*/)
    expect(() => resolveDevicesConfig({ heartbeatIntervalMs: -1 })).toThrow(/heartbeatIntervalMs/)
    expect(() => resolveDevicesConfig({ auditIntervalMs: Number.NaN })).toThrow(/auditIntervalMs/)
  })

  it('accepts a self identity and an explicit offline threshold', () => {
    const resolved = resolveDevicesConfig({
      selfDeviceId: 'dev_control',
      selfName: 'control host',
      offlineThresholdMs: 90_000,
    })
    expect(resolved.selfDeviceId).toBe('dev_control')
    expect(resolved.selfName).toBe('control host')
    expect(resolved.offlineThresholdMs).toBe(90_000)
  })
})
