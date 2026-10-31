import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolchainManifest } from '../artifacts/manifest.js'
import { SystemSshBootstrap, type SshDeployTarget } from './ssh-adapter.js'
import type { SshBootstrapHooks, SshBootstrapRequest } from './ssh-bootstrap.js'
import { knownHostEntry } from './known-hosts.js'

const HOST = '203.0.113.5'
const OWNER = 'a'.repeat(64)
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64'

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-ssh-key-'))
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
    target: { os: 'linux', arch: ARCH, libc: 'glibc', tmuxMinVersion: '3.2' },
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
  argv: string
  knownHosts: string
}

const ED25519 = Buffer.from('ssh-ed25519-fixture-key').toString('base64')
const RSA = Buffer.from('rsa-fixture-key').toString('base64')

/** Minimal remote executor: records argv and answers the fixed scripts. */
function defaultSsh(argvPath: string): string {
  return `#!/bin/sh
printf '%s\\n' "$@" > "${argvPath}"
cat > /tmp/__starhive_key_stdin.$$
if grep -q 'slot=mismatch' /tmp/__starhive_key_stdin.$$; then
  echo 'slot=claimed'; rm -f /tmp/__starhive_key_stdin.$$; exit 0
fi
if grep -q 'root_exists=' /tmp/__starhive_key_stdin.$$; then
  printf 'root_exists=0\\ncurrent=\\nprevious=\\npid=\\npid_alive=0\\nrelease_exists=0\\ntmp_exists=0\\nmarker=\\ninstalled=\\n'
  rm -f /tmp/__starhive_key_stdin.$$; exit 0
fi
printf 'os=Linux\\narch=${ARCH}\\nlibc=glibc\\nhome=/tmp/remote-home\\navail_kb=999999999\\nnode_path=\\nnode_version=\\ntmux_path=/usr/bin/tmux\\ntmux_version=3.4\\n'
rm -f /tmp/__starhive_key_stdin.$$
`
}

function fixture(options: { keyscan?: string; sshBody?: string } = {}): Fixture {
  const dir = tempDir()
  const keyscan = join(dir, 'ssh-keyscan')
  const ssh = join(dir, 'ssh')
  const argv = join(dir, 'argv.txt')
  const knownHosts = join(dir, 'device-hostkeys')
  writeExecutable(
    keyscan,
    options.keyscan ??
      `#!/bin/sh
printf '%s\\n' '${HOST} ssh-ed25519 ${ED25519}'
printf '%s\\n' '${HOST} rsa-sha2-512 ${RSA}'
`,
  )
  writeExecutable(ssh, options.sshBody ?? defaultSsh(argv))
  return { dir, keyscan, ssh, argv, knownHosts }
}

function adapter(
  f: Fixture,
  target: Partial<SshDeployTarget> = {},
  verified: { value?: string } = {},
  options: { deviceKnownHostsFile?: string; identityFile?: string } = {
    deviceKnownHostsFile: f.knownHosts,
  },
): SystemSshBootstrap {
  return new SystemSshBootstrap({
    targets: [],
    resolveTarget: () => ({
      target: {
        ref: 'dynamic:dev_test',
        name: 'test',
        host: HOST,
        user: 'deploy',
        port: 22,
        authMode: 'key',
        managedKnownHosts: true,
        knownHostsFile: f.knownHosts,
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
    ...(options.deviceKnownHostsFile === undefined
      ? {}
      : { deviceKnownHostsFile: options.deviceKnownHostsFile }),
    ...(options.identityFile === undefined ? {} : { identityFile: options.identityFile }),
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

function hooks(): SshBootstrapHooks {
  return { phase: () => {} }
}

describe('dynamic key target connection construction', () => {
  it('isolates trust, disables password prompts and registers TOFU keys', async () => {
    const f = fixture()
    const verified: { value?: string } = {}
    const recovery = await adapter(f, {}, verified).recover?.(request())
    expect(recovery?.status).toBe('resumable')

    const argvText = readFileSync(f.argv, 'utf8')
    expect(argvText).toContain('BatchMode=yes')
    expect(argvText).toContain('PasswordAuthentication=no')
    expect(argvText).toContain('KbdInteractiveAuthentication=no')
    expect(argvText).toContain('StrictHostKeyChecking=yes')
    expect(argvText).toContain('GlobalKnownHostsFile=/dev/null')
    expect(argvText).toContain('ControlMaster=no')
    expect(argvText).toContain('ControlPath=none')
    expect(argvText).toContain(`UserKnownHostsFile=${f.knownHosts}`)
    expect(argvText).toContain('-F\n/dev/null')
    // The identity is the SSH default: no explicit -i and no password fallback.
    expect(argvText).not.toContain('PasswordAuthentication=yes')
    expect(argvText).not.toContain('PubkeyAuthentication=no')
    expect(argvText.split('\n')).not.toContain('-i')
    expect(argvText).toContain('-l\ndeploy')

    // TOFU registered both scanned keys; a real handshake verified the
    // preferred (ed25519) fingerprint.
    expect(existsSync(f.knownHosts)).toBe(true)
    const known = readFileSync(f.knownHosts, 'utf8')
    expect(known).toContain(knownHostEntry(HOST, 22))
    expect(known).toContain('ssh-ed25519')
    expect(known).toContain('rsa-sha2-512')
    expect(verified.value).toMatch(/^SHA256:/)
  })

  it('refuses a changed host key before starting the key handshake', async () => {
    const f = fixture()
    const otherKey = Buffer.from('rotated-key-material').toString('base64')
    writeFileSync(
      f.knownHosts,
      `${knownHostEntry(HOST, 22)} ssh-ed25519 ${otherKey}\n`,
      { mode: 0o600 },
    )
    const recovery = await adapter(f).recover?.(request())
    expect(recovery?.status).toBe('unverified')
    expect(recovery?.code).toBe('HOST_KEY_CHANGED')
    expect(existsSync(f.argv)).toBe(false)
  })

  it('fails closed when no self-managed known_hosts store is configured', async () => {
    const f = fixture()
    const recovery = await adapter(f, {}, {}, {}).recover?.(request())
    expect(recovery?.status).toBe('unverified')
    expect(recovery?.code).toBe('HOST_KEY_UNVERIFIED')
    expect(existsSync(f.argv)).toBe(false)
  })

  it('guides the operator to fix passwordless access or use password enrollment', async () => {
    const f = fixture({
      sshBody: `#!/bin/sh
cat > /dev/null
printf '%s\\n' 'Permission denied (publickey).' >&2
exit 255
`,
    })
    const result = await adapter(f).run(request(), hooks())
    expect(result.state).toBe('failed')
    expect(result.error?.code).toBe('SSH_AUTH_FAILED')
    expect(result.error?.message).toContain('without a password')
    expect(result.error?.message).toContain('register the device with a password')
  })

  it('passes a non-empty digest sentinel for uninstall recovery', async () => {
    const f = fixture()
    const recovery = await adapter(f).recover?.({
      ...request(),
      kind: 'uninstall',
    })
    expect(recovery?.status).toBe('completed')
    const argvText = readFileSync(f.argv, 'utf8')
    expect(argvText.trimEnd().endsWith('\n-')).toBe(true)
  })

  it('leaves static key targets on their existing known_hosts/identity path', async () => {
    const f = fixture({
      keyscan: `#!/bin/sh
exit 1
`,
    })
    const recovery = await adapter(
      f,
      { managedKnownHosts: false, knownHostsFile: undefined },
      {},
      { identityFile: '/tmp/static-key' },
    ).recover?.(request())
    expect(recovery?.status).toBe('resumable')
    const argvText = readFileSync(f.argv, 'utf8')
    expect(argvText).toContain('BatchMode=yes')
    expect(argvText).toContain('-i\n/tmp/static-key')
    expect(argvText).not.toContain('PasswordAuthentication=no')
    expect(argvText).not.toContain('/dev/null')
    expect(existsSync(f.knownHosts)).toBe(false)
  })
})
