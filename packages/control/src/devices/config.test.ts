import { describe, expect, it } from 'vitest'
import { resolveDevicesConfig } from './config.js'

describe('devices ssh bootstrap config', () => {
  it('requires the packed release, control URL and PKI in ssh mode', () => {
    expect(() => resolveDevicesConfig({ sshBootstrapMode: 'ssh' })).toThrow(/sshReleaseDir/)
    expect(() =>
      resolveDevicesConfig({
        sshBootstrapMode: 'ssh',
        sshReleaseDir: '/tmp/release',
      }),
    ).toThrow(/sshControlUrl/)
    expect(() =>
      resolveDevicesConfig({
        sshBootstrapMode: 'ssh',
        sshReleaseDir: '/tmp/release',
        sshControlUrl: 'wss://127.0.0.1:8790/node',
      }),
    ).toThrow(/sshPkiDir/)
    expect(() =>
      resolveDevicesConfig({
        sshBootstrapMode: 'ssh',
        sshReleaseDir: '/tmp/release',
        sshControlUrl: 'wss://127.0.0.1:8790/node',
        sshPkiDir: '/tmp/pki',
      }),
    ).toThrow(/sshControlSpkiSha256/)
  })

  it('keeps optional SSH overrides only when configured', () => {
    const resolved = resolveDevicesConfig({
      sshBootstrapMode: 'ssh',
      sshReleaseDir: '/tmp/release',
      sshControlUrl: 'wss://127.0.0.1:8790/node',
      sshPkiDir: '/tmp/pki',
      sshControlSpkiSha256: 'a'.repeat(64),
      sshKnownHostsFile: '/home/me/.ssh/known_hosts',
      sshIdentityFile: '/home/me/.ssh/id_ed25519',
      sshTargets: [
        { ref: 'glu', name: 'glu', host: '10.0.0.2', user: 'me', port: 22 },
      ],
    })
    expect(resolved.sshBootstrapMode).toBe('ssh')
    expect(resolved.sshKnownHostsFile).toBe('/home/me/.ssh/known_hosts')
    expect(resolved.sshIdentityFile).toBe('/home/me/.ssh/id_ed25519')
    expect(resolved.sshTargets.map((target) => target.ref)).toEqual(['glu'])
    expect(resolved.sshScpTimeoutMs).toBeUndefined()
  })

  it('accepts measured SSH/transfer budgets but rejects non-positive values', () => {
    const base = {
      sshBootstrapMode: 'ssh' as const,
      sshReleaseDir: '/tmp/release',
      sshControlUrl: 'wss://127.0.0.1:8790/node',
      sshPkiDir: '/tmp/pki',
      sshControlSpkiSha256: 'a'.repeat(64),
    }
    const resolved = resolveDevicesConfig({
      ...base,
      sshTimeoutMs: 1_200_000,
      sshScpTimeoutMs: 10_800_000,
      sshActivateTimeoutMs: 600_000,
    })
    expect(resolved.sshTimeoutMs).toBe(1_200_000)
    expect(resolved.sshScpTimeoutMs).toBe(10_800_000)
    expect(resolved.sshActivateTimeoutMs).toBe(600_000)
    expect(() => resolveDevicesConfig({ ...base, sshScpTimeoutMs: 0 })).toThrow(
      /sshScpTimeoutMs/,
    )
  })
})
