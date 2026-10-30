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
  })
})
