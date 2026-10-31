import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GatewayKnownHostsStore } from './known-hosts.js'
import {
  GatewaySshProcess,
  GatewaySshProcessError,
  buildGatewayScpArgs,
  buildGatewaySshArgs,
} from './ssh-process.js'
import { writeMode } from './test-helpers.js'

const HOST = '203.0.113.5'
const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-ssh-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const TARGET = {
  host: HOST,
  user: 'deploy',
  port: 2_222,
  knownHostsFile: '/srv/starhive/gateways/known_hosts',
  identityFile: '/srv/keys/gateway_ed25519',
}

describe('key-only SSH argv construction', () => {
  it('isolates config/trust, disables prompts and never uses sshpass', () => {
    const args = buildGatewaySshArgs(TARGET, ['sh', '-s', '--', 'status', '/root'])
    expect(args).toContain('-F')
    expect(args[args.indexOf('-F') + 1]).toBe('/dev/null')
    expect(args).toContain('BatchMode=yes')
    expect(args).toContain('PasswordAuthentication=no')
    expect(args).toContain('KbdInteractiveAuthentication=no')
    expect(args).toContain('ForwardAgent=no')
    expect(args).toContain('ControlMaster=no')
    expect(args).toContain('GlobalKnownHostsFile=/dev/null')
    expect(args).toContain('UserKnownHostsFile=/srv/starhive/gateways/known_hosts')
    expect(args[args.indexOf('-i') + 1]).toBe('/srv/keys/gateway_ed25519')
    expect(args[args.indexOf('-p') + 1]).toBe('2222')
    expect(args[args.indexOf('-l') + 1]).toBe('deploy')
    expect(args).not.toContain('deploy@203.0.113.5')
    expect(args.join(' ')).not.toContain('sshpass')
    expect(args.join(' ')).not.toContain('SSHPASS')
    expect(args.join(' ')).not.toMatch(/password=/i)
  })

  it('builds scp with the same trust and a TTY-less command path', () => {
    const args = buildGatewayScpArgs(TARGET, '/tmp/release', '/home/u/.local/share/starhive-gateway/tmp/op/release')
    expect(args).toContain('-P')
    expect(args[args.indexOf('-P') + 1]).toBe('2222')
    expect(args.at(-1)).toBe(
      'deploy@203.0.113.5:/home/u/.local/share/starhive-gateway/tmp/op/release',
    )
    expect(args.join(' ')).not.toContain('ForwardAgent=yes')
  })
})

describe('gateway host trust (TOFU)', () => {
  function keyscan(path: string, base64: string): void {
    writeMode(path, `#!/bin/sh\nprintf '%s\\n' '${HOST} ssh-ed25519 ${base64}'\n`, 0o755)
  }

  it('registers on first contact at 0600 and rejects a changed host key', async () => {
    const root = tempRoot()
    const keyscanPath = join(root, 'ssh-keyscan')
    const file = join(root, 'gateways', 'known_hosts')
    keyscan(keyscanPath, Buffer.from('key-one').toString('base64'))
    const store = new GatewayKnownHostsStore({ file, sshKeyscanBinary: keyscanPath })
    const first = await store.verify(HOST, 22)
    expect(first.status).toBe('registered')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'gateways')).mode & 0o777).toBe(0o700)
    const before = readFileSync(file, 'utf8')

    keyscan(keyscanPath, Buffer.from('key-two').toString('base64'))
    await expect(store.verify(HOST, 22)).rejects.toMatchObject({ code: 'HOST_KEY_CHANGED' })
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('rejects a pinned fingerprint mismatch without rewriting the file', async () => {
    const root = tempRoot()
    const keyscanPath = join(root, 'ssh-keyscan')
    const file = join(root, 'gateways', 'known_hosts')
    keyscan(keyscanPath, Buffer.from('key-one').toString('base64'))
    const store = new GatewayKnownHostsStore({ file, sshKeyscanBinary: keyscanPath })
    await expect(
      store.verify(HOST, 22, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
    ).rejects.toMatchObject({ code: 'HOST_KEY_UNVERIFIED' })
  })
})

describe('SSH process timeout', () => {
  it('kills the process group on timeout', async () => {
    const root = tempRoot()
    const ssh = join(root, 'ssh')
    writeMode(ssh, '#!/bin/sh\nsleep 10\n', 0o755)
    const process = new GatewaySshProcess({ sshBinary: ssh, timeoutMs: 100 })
    await expect(process.run(TARGET, ['true'])).rejects.toMatchObject({
      code: 'SSH_TIMEOUT',
    })
    expect(new GatewaySshProcessError('SSH_TIMEOUT', 'x', true).retryable).toBe(true)
  })

  it('returns bounded output for a successful key-only command', async () => {
    const root = tempRoot()
    const ssh = join(root, 'ssh')
    writeMode(ssh, `#!/bin/sh\nprintf 'ok\\n'\n`, 0o755)
    const process = new GatewaySshProcess({ sshBinary: ssh, timeoutMs: 2_000 })
    const outcome = await process.run(TARGET, ['true'])
    expect(outcome.stdout.trim()).toBe('ok')
  })
})
