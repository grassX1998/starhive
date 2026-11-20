import type {
  ArtifactInfo,
  ConfigResponse,
  DeviceSummary,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'

export const NOW = Date.parse('2026-11-15T10:00:00.000Z')

export function iso(offsetMs = 0): string {
  return new Date(NOW + offsetMs).toISOString()
}

export function makeDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    deviceId: 'd-1',
    hostname: 'alpha',
    os: 'Linux',
    arch: 'x86_64',
    version: '0.1.1',
    protocol: 1,
    status: 'online',
    lastSeenAt: iso(-2_000),
    configRev: 7,
    home: '/home/alpha',
    metrics: {
      cpuLoad: { load1: 0.42, load5: 0.3, load15: 0.2 },
      mem: { totalBytes: 32 * 1024 ** 3, usedBytes: 6_650_000_000 },
      disk: { totalBytes: 512 * 1024 ** 3, usedBytes: 92_000_000_000 },
      uptimeSec: 1000,
    },
    ...overrides,
  }
}

export function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    name: 'claude-mi3x8k-a1b2c3',
    kind: 'claude',
    cwd: '/home/alpha/projects/starhive',
    createdAt: iso(-60_000),
    pid: 123,
    attachedClients: 0,
    ...overrides,
  }
}

export function makeUpdate(overrides: Partial<UpdateRecord> = {}): UpdateRecord {
  return {
    updateId: 'u-1',
    target: 'd-1',
    from: '0.1.1',
    to: '0.1.2',
    status: 'pending',
    createdAt: iso(-1000),
    ...overrides,
  }
}

export function makeConfig(overrides: Partial<ConfigResponse> = {}): ConfigResponse {
  return {
    rev: 7,
    params: {
      heartbeatIntervalMs: 5000,
      onlineTimeoutMs: 15000,
      maxWsBufferedBytes: 4 * 1024 * 1024,
    },
    ...overrides,
  }
}

export function makeArtifact(overrides: Partial<ArtifactInfo> = {}): ArtifactInfo {
  return {
    name: '@starhive/broker',
    kind: 'broker',
    version: '0.1.2',
    protocol: { min: 1, max: 1 },
    sha256: 'a'.repeat(64),
    signerFingerprint: 'SHA256:test',
    uploadedAt: iso(-3600_000),
    sizeBytes: 1024,
    platform: 'linux-x64',
    ...overrides,
  }
}
