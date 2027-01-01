import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import {
  buildChildMountIsolationSpawn,
  consumeSudodAuthTokenFromEnv,
  DEFAULT_SUDOD_AUDIT_DIR,
  DEFAULT_SUDOD_CONFIG_DIR,
  DEFAULT_SUDOD_POLICY_PATH,
  DEFAULT_SUDOD_SYSTEMD_DROPIN_DIR,
  DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
  ETC_SUDOERS_DIR,
  ETC_SUDOERS_PATH,
  execViaSudod,
  getSudodStatus,
  inspectSudodSystemdUnitNeedsRefresh,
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

describe('sudod root-side auth, policy, audit & layered kernel isolation', () => {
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
    saveSudoPolicyToFile(policyPath, { enabled: true, allowRemote: false })

    const srv = await startSudodServer({
      socketPath: sockPath,
      allowedUid: typeof process.getuid === 'function' ? process.getuid() : undefined,
      policyPath,
      auditPath,
      brokerRoot: join(dir, 'broker'),
      brokerHome: dir,
    })
    servers.push(srv)

    const missingTokenRes = await sendRawSudodRequest(sockPath, {
      id: 'unauth-1',
      op: 'exec',
      params: { argv: ['id', '-u'], timeoutMs: 5_000 },
    })
    expect(missingTokenRes.ok).toBe(false)
    expect(missingTokenRes.code).toBe('UNAUTHORIZED')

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
    expect(entries.every(e => e.denialCode === 'SUDOD_AUTH_FAILED')).toBe(true)
    expect(entries.every(e => e.callerDeviceId === 'unauthenticated-uds')).toBe(true)
  })

  it('enforces default-deny, structured remote whitelist, and sensitive dirs inside sudod', async () => {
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

    // 1. enabled=false -> 拒绝并落盘审计
    await expect(
      execViaSudod(sockPath, { argv: ['id'], timeoutMs: 5_000 }, { authToken: srv.authToken }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<SudodError>)

    // 2. 存量 allowRemote=true 空白名单 -> 远端立即 Fail-Closed
    saveSudoPolicyToFile(policyPath, { enabled: true, allowRemote: true })
    await expect(
      execViaSudod(
        sockPath,
        { argv: ['id', '-u'], timeoutMs: 5_000 },
        { authToken: srv.authToken, meta: { source: 'remote', callerDeviceId: 'peer-1', callerRole: 'member' } },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<SudodError>)

    // 3. 验证本机护栏阻断 state、/etc/starhive-sudod、/var/log/starhive-sudod、10-sudod-auth.conf、/etc/sudoers 及 tar -C / 绕过
    const blockedCmds = [
      { argv: ['cat', join(brokerRoot, 'state', 'workspace', 'root.key')], timeoutMs: 5_000 },
      { argv: ['cat', join(DEFAULT_SUDOD_CONFIG_DIR, 'auth.token')], timeoutMs: 5_000 },
      { argv: ['cat', join(DEFAULT_SUDOD_AUDIT_DIR, 'sudo-audit.jsonl')], timeoutMs: 5_000 },
      { argv: ['cat', policyPath], timeoutMs: 5_000 },
      { argv: ['cat', join(dir, '.config', 'systemd', 'user', 'starhive-broker.service.d', '10-sudod-auth.conf')], timeoutMs: 5_000 },
      { argv: ['cat', ETC_SUDOERS_PATH], timeoutMs: 5_000 },
      { argv: ['tar', '-C', '/', '-cf', '-', 'etc/starhive-sudod/sudo-policy.json'], cwd: '/tmp', timeoutMs: 5_000 },
      { shell: 'cat "$HOME/.local/share/starhive-net/secret.key"', timeoutMs: 5_000 },
    ]
    for (const params of blockedCmds) {
      await expect(
        execViaSudod(sockPath, params, { authToken: srv.authToken }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<SudodError>)
    }

    const entries = readSudoAuditFromFile(auditPath, 20)
    expect(entries).toHaveLength(2 + blockedCmds.length)
    expect(entries.every(e => e.decision === 'denied')).toBe(true)
    expect(entries.every(e => e.backend === 'sudod')).toBe(true)
  })

  it('enforces Linux child mount namespace fail-closed for remote exec and passes mask dirs to unshare', async () => {
    const dir = makeTempDir()
    const sockFail = join(dir, 'sudod-fail.sock')
    const policyPath = join(dir, 'etc-sudod', 'sudo-policy.json')
    const auditPath = join(dir, 'log-sudod', 'sudo-audit.jsonl')
    saveSudoPolicyToFile(policyPath, {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'readonly-diag',
    })

    // 1. 强制开启 childMountIsolation 但探测不可用 -> 远端 Fail-Closed
    const failSrv = await startSudodServer({
      socketPath: sockFail,
      policyPath,
      auditPath,
      platform: 'linux',
      childMountIsolationMode: 'required',
      probeChildMountIsolation: () => false,
    })
    servers.push(failSrv)

    await expect(
      execViaSudod(
        sockFail,
        { argv: ['id', '-u'], timeoutMs: 5_000 },
        { authToken: failSrv.authToken, meta: { source: 'remote', callerDeviceId: 'peer-1', callerRole: 'member' } },
      ),
    ).rejects.toThrow(/Mount Namespace/)
    const deniedAudit = readSudoAuditFromFile(auditPath, 5)
    expect(deniedAudit[0]?.denialCode).toBe('MOUNT_ISOLATION_UNAVAILABLE')

    // 2. 校验 buildChildMountIsolationSpawn 构造参数且通过 fake unshare 跑通完整 UDS 隔离路径
    const built = buildChildMountIsolationSpawn(
      'id',
      ['-u'],
      [DEFAULT_SUDOD_CONFIG_DIR, DEFAULT_SUDOD_AUDIT_DIR],
      '/usr/bin/unshare',
    )
    expect(built.file).toBe('/usr/bin/unshare')
    expect(built.args.slice(0, 5)).toEqual(['--mount', '--propagation', 'slave', '--', '/bin/sh'])
    expect(built.args).toContain(DEFAULT_SUDOD_CONFIG_DIR)
    expect(built.args).toContain(DEFAULT_SUDOD_AUDIT_DIR)
    expect(built.args.slice(-2)).toEqual(['id', '-u'])

    // fake unshare：记录遮蔽目录个数与路径，跳过实际 mount（普通用户无 CAP_SYS_ADMIN），直接执行目标命令
    const fakeUnshare = join(dir, 'fake-unshare.sh')
    writeFileSync(
      fakeUnshare,
      [
        '#!/bin/sh',
        'set -eu',
        '# args: --mount --propagation slave -- /bin/sh -euc <script> -- <n> <masks...> <cmd> <args...>',
        'shift 8',
        'n="$1"; shift',
        'masks=""',
        'i=0',
        'while [ "$i" -lt "$n" ]; do',
        '  masks="${masks}${1},"',
        '  shift',
        '  i=$((i + 1))',
        'done',
        'printf "MASKED=%s\\n" "$masks"',
        'exec "$@"',
      ].join('\n'),
      { mode: 0o755 },
    )

    const sockOk = join(dir, 'sudod-ok.sock')
    const unitFile = join(dir, 'starhive-sudod.service')
    writeFileSync(
      unitFile,
      renderSudodSystemdUnit({
        nodePath: '/usr/bin/node',
        entryPath: '/opt/starhive/main.mjs',
        socketPath: sockOk,
        allowedUid: 1000,
        allowedGid: 1000,
        brokerRoot: join(dir, 'broker'),
        brokerHome: dir,
      }),
    )

    const okSrv = await startSudodServer({
      socketPath: sockOk,
      policyPath,
      auditPath,
      platform: 'linux',
      unitPath: unitFile,
      childMountIsolationMode: 'required',
      probeChildMountIsolation: () => true,
      unsharePath: fakeUnshare,
    })
    servers.push(okSrv)

    const status = await getSudodStatus(sockOk, okSrv.authToken)
    expect(status?.osIsolation).toBe('systemd+child-mntns')
    expect(status?.unitNeedsRefresh).toBe(false)
    expect(status?.legacyUnrestrictedRemoteBlocked).toBe(false)

    const execRes = await execViaSudod(
      sockOk,
      { argv: ['id', '-u'], timeoutMs: 5_000 },
      { authToken: okSrv.authToken, meta: { source: 'remote', callerDeviceId: 'peer-1', callerRole: 'member' } },
    )
    expect(execRes.exitCode).toBe(0)
    expect(execRes.stdout).toContain(`MASKED=${DEFAULT_SUDOD_CONFIG_DIR},${DEFAULT_SUDOD_AUDIT_DIR},`)
    const okAudit = readSudoAuditFromFile(auditPath, 1)
    expect(okAudit[0]?.decision).toBe('allowed')
    expect(okAudit[0]?.matchedRule).toBe('readonly-diag:id')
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

  it('renders hardened systemd unit (ReadOnlyPaths + InaccessiblePaths) and detects legacy unit drift', () => {
    const dir = makeTempDir()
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
    expect(unit).toContain('RuntimeDirectoryMode=0700')
    expect(unit).toContain(`ReadOnlyPaths=-${DEFAULT_SUDOD_CONFIG_DIR}`)
    expect(unit).toContain(`-${DEFAULT_SUDOD_SYSTEMD_UNIT_PATH}`)
    expect(unit).toContain(`-${DEFAULT_SUDOD_SYSTEMD_DROPIN_DIR}`)
    expect(unit).toContain(`-${ETC_SUDOERS_PATH}`)
    expect(unit).toContain(`-${ETC_SUDOERS_DIR}`)
    expect(unit).toContain('-/home/alice/.config/systemd/user/starhive-broker.service.d')
    expect(unit).toContain('-/home/alice/.local/share/starhive-broker2/state')
    expect(unit).toContain('-/home/alice/.local/share/starhive-net')
    expect(unit).toContain('-/home/alice/.config/starhive-hub')

    // 确认 /etc/starhive-sudod 与 /var/log/starhive-sudod 未放进 unit 顶层 InaccessiblePaths（避免 sudod 无法自读写）
    const inaccessibleLine = /^InaccessiblePaths=(.+)$/m.exec(unit)?.[1] ?? ''
    expect(inaccessibleLine).not.toContain(DEFAULT_SUDOD_CONFIG_DIR)
    expect(inaccessibleLine).not.toContain(DEFAULT_SUDOD_AUDIT_DIR)

    // 漂移检测：新版 unit 返回 false，旧版缺失 ReadOnlyPaths/sudoers/drop-in 的 unit 返回 true
    const newUnitFile = join(dir, 'new.service')
    const oldUnitFile = join(dir, 'old.service')
    writeFileSync(newUnitFile, unit)
    writeFileSync(
      oldUnitFile,
      '[Service]\nInaccessiblePaths=-/home/alice/.local/share/starhive-broker2/state\n',
    )
    expect(inspectSudodSystemdUnitNeedsRefresh(newUnitFile, 'linux')).toBe(false)
    expect(inspectSudodSystemdUnitNeedsRefresh(oldUnitFile, 'linux')).toBe(true)
    expect(inspectSudodSystemdUnitNeedsRefresh(oldUnitFile, 'darwin')).toBe(false)
  })
})
