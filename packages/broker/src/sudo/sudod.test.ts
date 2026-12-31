import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import {
  consumeSudodAuthTokenFromEnv,
  DEFAULT_SUDOD_AUDIT_DIR,
  DEFAULT_SUDOD_CONFIG_DIR,
  DEFAULT_SUDOD_POLICY_PATH,
  execViaSudod,
  readSudoAuditFromFile,
  renderSudodSystemdUnit,
  saveSudoPolicyToFile,
  startSudodServer,
  SUDOD_AUTH_TOKEN_ENV,
  SudodError,
  type SudodServerHandle,
} from './index.js'

const execFileAsync = promisify(execFile)

function sendRawSudodRequest(
  socketPath: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; code?: string; error?: string; body?: unknown }> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath)
    let buf = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      sock.destroy()
      fn()
    }
    sock.setEncoding('utf8')
    sock.once('error', err => finish(() => reject(err)))
    sock.once('connect', () => {
      sock.write(`${JSON.stringify(payload)}\n`)
    })
    sock.on('data', chunk => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl === -1) return
      finish(() => resolve(JSON.parse(buf.slice(0, nl)) as { ok: boolean; code?: string; error?: string; body?: unknown }))
    })
    sock.once('close', () => {
      if (!settled) finish(() => resolve({ ok: false, error: 'closed' }))
    })
  })
}

describe('sudod root-side auth, policy, audit & isolation', () => {
  const dirs: string[] = []
  const servers: SudodServerHandle[] = []

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-sudod-sec-'))
    dirs.push(dir)
    return dir
  }

  afterEach(async () => {
    delete process.env[SUDOD_AUTH_TOKEN_ENV]
    while (servers.length > 0) await servers.pop()?.close()
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('rejects unauthenticated same-UID direct UDS exec and writes denied audit log', async () => {
    const dir = makeTempDir()
    const sockPath = join(dir, 'sudod.sock')
    const policyPath = join(dir, 'etc-sudod', 'sudo-policy.json')
    const auditPath = join(dir, 'log-sudod', 'sudo-audit.jsonl')
    saveSudoPolicyToFile(policyPath, { enabled: true, allowRemote: true })

    const srv = await startSudodServer({
      socketPath: sockPath,
      allowedUid: typeof process.getuid === 'function' ? process.getuid() : undefined,
      policyPath,
      auditPath,
      brokerRoot: join(dir, 'broker'),
      brokerHome: dir,
    })
    servers.push(srv)

    // 1. 无 authToken 直连 UDS 发送 exec -> 拒绝并记审计
    const missingTokenRes = await sendRawSudodRequest(sockPath, {
      id: 'unauth-1',
      op: 'exec',
      params: { argv: ['id', '-u'], timeoutMs: 5_000 },
    })
    expect(missingTokenRes.ok).toBe(false)
    expect(missingTokenRes.code).toBe('UNAUTHORIZED')

    // 2. 伪造错误 authToken -> 拒绝并记审计
    const wrongTokenRes = await sendRawSudodRequest(sockPath, {
      id: 'unauth-2',
      authToken: '0'.repeat(64),
      op: 'exec',
      params: { argv: ['id', '-u'], timeoutMs: 5_000 },
    })
    expect(wrongTokenRes.ok).toBe(false)
    expect(wrongTokenRes.code).toBe('UNAUTHORIZED')

    const entries = readSudoAuditFromFile(auditPath, 10)
    expect(entries).toHaveLength(2)
    expect(entries.every(e => e.decision === 'denied')).toBe(true)
    expect(entries.every(e => e.callerDeviceId === 'unauthenticated-uds')).toBe(true)
  })

  it('enforces policy (enabled=false, allowedCommands, deniedPatterns, sensitive dirs) inside sudod even when skipping SudoService', async () => {
    const dir = makeTempDir()
    const brokerRoot = join(dir, 'broker-root')
    const sockPath = join(dir, 'sudod.sock')
    const policyPath = join(dir, 'etc-sudod', 'sudo-policy.json')
    const auditPath = join(dir, 'log-sudod', 'sudo-audit.jsonl')
    const tokenPath = join(dir, 'etc-sudod', 'auth.token')
    saveSudoPolicyToFile(policyPath, { enabled: false, allowRemote: false })
    writeFileSync(tokenPath, 'broker-secret-token-value\n', { mode: 0o600 })

    const srv = await startSudodServer({
      socketPath: sockPath,
      authTokenPath: tokenPath,
      policyPath,
      auditPath,
      brokerRoot,
      brokerHome: dir,
    })
    servers.push(srv)

    // 1. enabled=false 时直接调用 execViaSudod -> 被 sudod 拒绝并落盘审计
    await expect(
      execViaSudod(sockPath, { argv: ['id'], timeoutMs: 5_000 }, { authToken: srv.authToken }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<SudodError>)

    // 2. 启用策略但限制白名单与拒绝模式
    saveSudoPolicyToFile(policyPath, {
      enabled: true,
      allowRemote: false,
      allowedCommands: ['systemctl'],
      deniedPatterns: ['/reboot/'],
    })

    // 非白名单命令被 sudod 拒绝
    await expect(
      execViaSudod(sockPath, { argv: ['id'], timeoutMs: 5_000 }, { authToken: srv.authToken }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<SudodError>)

    // 远端调用在 allowRemote=false 时被 sudod 拒绝
    await expect(
      execViaSudod(
        sockPath,
        { argv: ['systemctl', 'status'], timeoutMs: 5_000 },
        { authToken: srv.authToken, meta: { source: 'remote', callerDeviceId: 'peer-1', callerRole: 'member' } },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<SudodError>)

    // 3. 放开白名单，验证 sudod 自身护栏阻断 <brokerRoot>/state、/etc/starhive-sudod、/var/log/starhive-sudod 及 $HOME/starhive-net
    saveSudoPolicyToFile(policyPath, { enabled: true, allowRemote: true })
    const blockedCmds = [
      { argv: ['cat', join(brokerRoot, 'state', 'workspace', 'root.key')], timeoutMs: 5_000 },
      { argv: ['cat', join(DEFAULT_SUDOD_CONFIG_DIR, 'auth.token')], timeoutMs: 5_000 },
      { argv: ['cat', join(DEFAULT_SUDOD_AUDIT_DIR, 'sudo-audit.jsonl')], timeoutMs: 5_000 },
      { argv: ['cat', policyPath], timeoutMs: 5_000 },
      { shell: 'cat "$HOME/.local/share/starhive-net/secret.key"', timeoutMs: 5_000 },
    ]
    for (const params of blockedCmds) {
      await expect(
        execViaSudod(sockPath, params, { authToken: srv.authToken }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<SudodError>)
    }

    const entries = readSudoAuditFromFile(auditPath, 20)
    expect(entries).toHaveLength(3 + blockedCmds.length)
    expect(entries.every(e => e.decision === 'denied')).toBe(true)
    expect(entries.every(e => e.backend === 'sudod')).toBe(true)
  })

  it('fails closed when authTokenPath is missing', async () => {
    const dir = makeTempDir()
    await expect(
      startSudodServer({
        socketPath: join(dir, 'sudod.sock'),
        authTokenPath: join(dir, 'missing.token'),
      }),
    ).rejects.toThrow(/auth token file not found/)
  })

  it('consumes STARHIVE_SUDOD_AUTH_TOKEN and prevents child processes from inheriting it', async () => {
    process.env[SUDOD_AUTH_TOKEN_ENV] = 'ephemeral-broker-only-secret'
    const consumed = consumeSudodAuthTokenFromEnv()
    expect(consumed).toBe('ephemeral-broker-only-secret')
    expect(process.env[SUDOD_AUTH_TOKEN_ENV]).toBeUndefined()

    const { stdout } = await execFileAsync(process.execPath, [
      '-e',
      `process.stdout.write(String(process.env[${JSON.stringify(SUDOD_AUTH_TOKEN_ENV)}] ?? ''))`,
    ])
    expect(stdout).toBe('')
  })

  it('renders systemd unit with root-only paths, 0700 RuntimeDirectoryMode, and InaccessiblePaths', () => {
    const unit = renderSudodSystemdUnit({
      nodePath: '/usr/bin/node',
      entryPath: '/opt/starhive/main.mjs',
      socketPath: '/run/starhive-sudod/sudod.sock',
      allowedUid: 1000,
      allowedGid: 1000,
      brokerRoot: '/home/alice/.local/share/starhive-broker2',
      brokerHome: '/home/alice',
    })
    expect(unit).toContain(`--policy ${DEFAULT_SUDOD_POLICY_PATH}`)
    expect(unit).toContain('--auth-token-file /etc/starhive-sudod/auth.token')
    expect(unit).toContain('--audit /var/log/starhive-sudod/sudo-audit.jsonl')
    expect(unit).toContain('--broker-root /home/alice/.local/share/starhive-broker2')
    expect(unit).toContain('--broker-home /home/alice')
    expect(unit).toContain('RuntimeDirectoryMode=0700')
    expect(unit).toContain('InaccessiblePaths=')
    expect(unit).toContain('-/home/alice/.local/share/starhive-broker2/state')
    expect(unit).toContain('-/home/alice/.local/share/starhive-net')
    expect(unit).toContain('-/home/alice/.config/starhive-hub')
  })
})
