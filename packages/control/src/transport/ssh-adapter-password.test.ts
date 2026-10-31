import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolchainManifest } from '../artifacts/manifest.js'
import { SystemSshBootstrap, type SshDeployTarget } from './ssh-adapter.js'
import type { SshBootstrapRequest } from './ssh-bootstrap.js'
import { knownHostEntry } from './known-hosts.js'

const HOST = '203.0.113.5'
const CANARY = 'CANARY-adapter-password-4b21'
const OWNER = 'a'.repeat(64)

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-ssh-'))
  chmodSync(dir, 0o700)
  return dir
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

function manifest(): ToolchainManifest {
  return {
    schemaVersion: 1,
    id: 'test-manifest',
    target: {
      os: 'linux',
      arch: process.arch === 'arm64' ? 'arm64' : 'x64',
      libc: 'glibc',
      tmuxMinVersion: '3.2',
    },
    items: [],
    compatibleUpTo: [],
    releaseDigest: 'b'.repeat(64),
    createdAt: new Date(0).toISOString(),
  }
}

interface Fixture {
  dir: string
  keyscan: string
  ssh: string
  sshpass: string
  calls: string
  argv: string
  passwordRead: string
  knownHosts: string
}

const ED25519 = Buffer.from('ssh-ed25519-fixture-key').toString('base64')
const RSA = Buffer.from('rsa-fixture-key').toString('base64')

const DEFAULT_SSH = `#!/bin/sh
cat > /tmp/__starhive_stdin.$$
if grep -q 'slot=mismatch' /tmp/__starhive_stdin.$$; then
  echo 'slot=claimed'; rm -f /tmp/__starhive_stdin.$$; exit 0
fi
if grep -q 'root_exists=' /tmp/__starhive_stdin.$$; then
  printf 'root_exists=0\\ncurrent=\\nprevious=\\npid=\\npid_alive=0\\nrelease_exists=0\\ntmp_exists=0\\nmarker=\\ninstalled=\\n'
  rm -f /tmp/__starhive_stdin.$$; exit 0
fi
printf 'os=Linux\\narch=${manifest().target.arch}\\nlibc=glibc\\nhome=/tmp/remote-home\\navail_kb=999999999\\nnode_path=\\nnode_version=\\ntmux_path=/usr/bin/tmux\\ntmux_version=3.4\\n'
rm -f /tmp/__starhive_stdin.$$
`

function fixture(options: {
  keyscan?: string
  sshBody?: string
  sshpassBody?: string
  envFile?: string
} = {}): Fixture {
  const dir = tempDir()
  const keyscan = join(dir, 'ssh-keyscan')
  const ssh = join(dir, 'ssh')
  const sshpass = join(dir, 'sshpass')
  const calls = join(dir, 'calls.jsonl')
  const argv = join(dir, 'argv.txt')
  const passwordRead = join(dir, 'password-read')
  const knownHosts = join(dir, 'device-hostkeys')
  writeExecutable(
    keyscan,
    options.keyscan ??
      `#!/bin/sh
printf '%s\\n' '${HOST} ssh-ed25519 ${ED25519}'
printf '%s\\n' '${HOST} rsa-sha2-512 ${RSA}'
`,
  )
  writeExecutable(
    ssh,
    options.sshBody ?? DEFAULT_SSH.replace('cat > /tmp/__starhive_stdin.$$', `env > "${join(dir, 'env.txt')}"\ncat > /tmp/__starhive_stdin.$$`),
  )
  writeExecutable(
    sshpass,
    options.sshpassBody ??
      `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "${argv}"
cat <&3 > "${passwordRead}"
shift 2
exec "$@"
`,
  )
  return { dir, keyscan, ssh, sshpass, calls, argv, passwordRead, knownHosts }
}

function adapter(
  f: Fixture,
  target: Partial<SshDeployTarget> = {},
  verified: { value?: string } = {},
  sshPassBinary = f.sshpass,
): SystemSshBootstrap {
  return new SystemSshBootstrap({
    targets: [],
    resolveTarget: () => ({
      target: {
        ref: `dynamic:dev_test`,
        name: 'test',
        host: HOST,
        user: 'deploy',
        port: 22,
        authMode: 'password',
        password: CANARY,
        ...target,
      },
    }),
    releaseDirectory: f.dir,
    manifest: manifest(),
    controlUrl: 'wss://127.0.0.1:8790/node',
    controlSpkiSha256: 'c'.repeat(64),
    sshBinary: f.ssh,
    scpBinary: f.ssh,
    sshKeyscanBinary: f.keyscan,
    sshPassBinary,
    deviceKnownHostsFile: f.knownHosts,
    installOwnerIdentity: OWNER,
    onHostKeyVerified: (facts) => {
      verified.value = facts.fingerprint
    },
    timeouts: { sshMs: 5_000, scpMs: 5_000, activateMs: 5_000 },
  })
}

function request(): SshBootstrapRequest {
  return {
    operationId: 'op_test',
    deviceId: 'dev_test',
    kind: 'install',
    requestKey: 'req-test',
    sshTargetRef: 'dynamic:dev_test',
  }
}

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8)
}

describe('password channel spawn construction (M1)', () => {
  it('keeps the password out of argv and env and isolates OpenSSH config', async () => {
    const f = fixture()
    const verified: { value?: string } = {}
    const port = adapter(f, {}, verified)
    const recovery = await port.recover?.(request())
    expect(recovery?.status).toBe('resumable')

    const argvText = readFileSync(f.argv, 'utf8')
    expect(argvText).not.toContain(CANARY)
    expect(argvText).toContain('PasswordAuthentication=yes')
    expect(argvText).toContain('PubkeyAuthentication=no')
    expect(argvText).toContain('KbdInteractiveAuthentication=no')
    expect(argvText).toContain('StrictHostKeyChecking=yes')
    expect(argvText).toContain('GlobalKnownHostsFile=/dev/null')
    expect(argvText).toContain('-F')
    expect(argvText).toContain('/dev/null')
    expect(argvText).toContain('ControlMaster=no')
    expect(argvText).toContain(`UserKnownHostsFile=${f.knownHosts}`)
    expect(argvText).toContain('-l\ndeploy')
    // sshpass was invoked with fd 3, never `-e`/argv.
    expect(argvText.split('\n').slice(0, 2)).toEqual(['-d', '3'])
    expect(readFileSync(f.passwordRead, 'utf8')).toBe(`${CANARY}\n`)

    const envText = readFileSync(join(f.dir, 'env.txt'), 'utf8')
    expect(envText).not.toContain(CANARY)
    expect(envText).not.toContain('SSHPASS=')

    // TOFU registered both keys with the preferred (ed25519) fingerprint.
    expect(existsSync(f.knownHosts)).toBe(true)
    expect(modeOf(f.knownHosts)).toBe('600')
    const known = readFileSync(f.knownHosts, 'utf8')
    expect(known).toContain(knownHostEntry(HOST, 22))
    expect(known).toContain('ssh-ed25519')
    expect(known).toContain('rsa-sha2-512')
    expect(verified.value).toMatch(/^SHA256:/)
  })

  it('uses bracketed [host]:port known_hosts entries for non-standard ports', async () => {
    const f = fixture({
      keyscan: `#!/bin/sh
printf '%s\\n' '[${HOST}]:2222 ssh-ed25519 ${ED25519}'
`,
      sshBody: `#!/bin/sh
cat > /dev/null
printf 'os=Linux\\narch=${manifest().target.arch}\\nlibc=glibc\\nhome=/tmp/remote-home\\navail_kb=999999999\\nnode_path=\\nnode_version=\\ntmux_path=/usr/bin/tmux\\ntmux_version=3.4\\n'
`,
    })
    const port = adapter(f, { port: 2222 })
    await port.recover?.(request())
    expect(readFileSync(f.knownHosts, 'utf8')).toContain(`[${HOST}]:2222 ssh-ed25519`)
  })
})

describe('TOFU and exit-code failures happen before a password is sent', () => {
  it('refuses a changed host key without starting sshpass', async () => {
    const f = fixture()
    const otherKey = Buffer.from('rotated-key-material').toString('base64')
    writeFileSync(
      f.knownHosts,
      `${knownHostEntry(HOST, 22)} ssh-ed25519 ${otherKey}\n`,
      { mode: 0o600 },
    )
    const port = adapter(f)
    const recovery = await port.recover?.(request())
    expect(recovery?.status).toBe('unverified')
    expect(recovery?.code).toBe('HOST_KEY_CHANGED')
    expect(existsSync(f.passwordRead)).toBe(false)
    expect(existsSync(f.argv)).toBe(false)
  })

  it('maps sshpass exit code 5 to SSH_AUTH_FAILED', async () => {
    const f = fixture({ sshpassBody: '#!/bin/sh\nexit 5\n' })
    const recovery = await adapter(f).recover?.(request())
    expect(recovery?.code).toBe('SSH_AUTH_FAILED')
  })

  it('maps sshpass exit code 6 to HOST_KEY_UNVERIFIED', async () => {
    const f = fixture({ sshpassBody: '#!/bin/sh\nexit 6\n' })
    const recovery = await adapter(f).recover?.(request())
    expect(recovery?.status).toBe('unverified')
    expect(recovery?.code).toBe('HOST_KEY_UNVERIFIED')
  })

  it('maps sshpass exit code 7 to HOST_KEY_CHANGED', async () => {
    const f = fixture({ sshpassBody: '#!/bin/sh\nexit 7\n' })
    const recovery = await adapter(f).recover?.(request())
    expect(recovery?.status).toBe('unverified')
    expect(recovery?.code).toBe('HOST_KEY_CHANGED')
  })

  it('fails closed with CREDENTIAL_REQUIRED when the password is missing', async () => {
    const f = fixture()
    const recovery = await adapter(f, { password: undefined }).recover?.(request())
    expect(recovery?.code).toBe('CREDENTIAL_REQUIRED')
    expect(existsSync(f.argv)).toBe(false)
  })

  it('reports SSH_PASS_UNAVAILABLE when sshpass is not installed', async () => {
    const f = fixture()
    const recovery = await adapter(f, {}, {}, join(f.dir, 'missing-sshpass')).recover?.(
      request(),
    )
    expect(recovery?.code).toBe('SSH_PASS_UNAVAILABLE')
  })

  it('kills the whole process tree on timeout', async () => {
    const f = fixture()
    const pidFile = join(f.dir, 'sshpass.pid')
    const childFile = join(f.dir, 'child.pid')
    writeFileSync(
      f.sshpass,
      `#!/bin/sh
echo $$ > "${pidFile}"
sleep 60 &
echo $! > "${childFile}"
wait
`,
      { mode: 0o755 },
    )
    const port = new SystemSshBootstrap({
      targets: [],
      resolveTarget: () => ({
        target: {
          ref: 'dynamic:dev_test',
          name: 'test',
          host: HOST,
          user: 'deploy',
          port: 22,
          authMode: 'password',
          password: CANARY,
        },
      }),
      releaseDirectory: f.dir,
      manifest: manifest(),
      controlUrl: 'wss://127.0.0.1:8790/node',
      controlSpkiSha256: 'c'.repeat(64),
      sshBinary: f.ssh,
      scpBinary: f.ssh,
      sshKeyscanBinary: f.keyscan,
      sshPassBinary: f.sshpass,
      deviceKnownHostsFile: f.knownHosts,
      timeouts: { sshMs: 150, scpMs: 150, activateMs: 150 },
    })
    const recovery = await port.recover?.(request())
    expect(recovery?.code).toBe('SSH_TIMEOUT')
    await new Promise((resolve) => setTimeout(resolve, 100))
    for (const file of [pidFile, childFile]) {
      const pid = Number(readFileSync(file, 'utf8').trim())
      let alive = true
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    }
  })
})

describe('canary password never reaches an error or log surface', () => {
  const encoded = [
    CANARY,
    Buffer.from(CANARY, 'utf8').toString('base64'),
    Buffer.from(CANARY, 'utf8').toString('hex'),
  ]

  it('wrong password, missing sshpass and spawn failures expose no canary', async () => {
    const wrong = fixture({ sshpassBody: '#!/bin/sh\nexit 5\n' })
    const wrongResult = await adapter(wrong).recover?.(request())
    expect(wrongResult?.code).toBe('SSH_AUTH_FAILED')

    const missing = fixture()
    const missingResult = await adapter(
      missing,
      {},
      {},
      join(missing.dir, 'no-such-sshpass'),
    ).recover?.(request())
    expect(missingResult?.code).toBe('SSH_PASS_UNAVAILABLE')

    const noisy = fixture({
      sshpassBody: `#!/bin/sh
cat <&3 > /dev/null
printf '%s\\n' '${CANARY}' >&2
exit 255
`,
    })
    const noisyResult = await adapter(noisy).recover?.(request())
    expect(noisyResult?.status).toBe('unverified')

    const surfaces = [wrongResult, missingResult, noisyResult].map((result) =>
      JSON.stringify(result),
    )
    for (const surface of surfaces) {
      for (const value of encoded) expect(surface).not.toContain(value)
    }
  })

  it('does not mark the TOFU fingerprint verified when the handshake fails', async () => {
    const f = fixture({ sshpassBody: '#!/bin/sh\nexit 5\n' })
    const verified: { value?: string } = {}
    await adapter(f, {}, verified).recover?.(request())
    expect(verified.value).toBeUndefined()
    // The key may be registered (TOFU), but verification needs a handshake.
    expect(existsSync(f.knownHosts)).toBe(true)
  })
})

describe('remote install-slot marker (B1)', () => {
  it('rejects a HOME claimed by a different control identity', async () => {
    const f = fixture({
      sshBody: `#!/bin/sh
cat > /tmp/__stdin-slot.$$
if grep -q 'slot=mismatch' /tmp/__stdin-slot.$$; then echo 'slot=mismatch'; rm -f /tmp/__stdin-slot.$$; exit 0; fi
rm -f /tmp/__stdin-slot.$$
printf 'os=Linux\\narch=${manifest().target.arch}\\nlibc=glibc\\nhome=/tmp/remote-home\\navail_kb=999999999\\nnode_path=\\nnode_version=\\ntmux_path=/usr/bin/tmux\\ntmux_version=3.4\\n'
`,
    })
    const recovery = await adapter(f).recover?.(request())
    expect(recovery?.status).toBe('unverified')
    expect(recovery?.code).toBe('INSTALL_SLOT_CONFLICT')
  })
})
