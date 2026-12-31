import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { SudoPolicy } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatMeta } from '../chat/log.js'
import { assertPeerRequestAuthorized } from '../mesh/peerAuthz.js'
import { createTaskRuntimePatchResolver } from '../rpc/taskRuntimePatch.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  createSudoClusterDispatcher,
  evaluateSudoPolicy,
  MAX_SUDOD_LINE_BYTES,
  pingSudod,
  renderSudodLaunchdPlist,
  renderSudodSystemdUnit,
  runSudoSetup,
  saveSudoPolicy,
  saveSudoPolicyToFile,
  startSudodServer,
  SudoBridgeServer,
  SudoService,
  type SudodServerHandle,
} from './index.js'

const execFileAsync = promisify(execFile)

describe('sudo policy, sudod, service, bridge and peerAuthz', () => {
  const dirs: string[] = []
  const servers: SudodServerHandle[] = []
  const bridges: SudoBridgeServer[] = []

  const makeTempRoot = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-sudo-test-'))
    dirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (bridges.length > 0) {
      await bridges.pop()?.close()
    }
    while (servers.length > 0) {
      await servers.pop()?.close()
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it.each([
    {
      name: '默认关闭时拒绝本机与远程',
      policy: { enabled: false, allowRemote: false } satisfies SudoPolicy,
      req: { argv: ['id'] },
      isRemote: false,
      expected: false,
    },
    {
      name: 'allowRemote=false 时拒绝远程',
      policy: { enabled: true, allowRemote: false } satisfies SudoPolicy,
      req: { argv: ['id'] },
      isRemote: true,
      expected: false,
    },
    {
      name: 'allowRemote=false 时本机放行',
      policy: { enabled: true, allowRemote: false } satisfies SudoPolicy,
      req: { argv: ['id'] },
      isRemote: false,
      expected: true,
    },
    {
      name: '远程结构化白名单放行裸命令名精确匹配',
      policy: { enabled: true, allowRemote: true, remoteProfile: 'readonly-diag' } satisfies SudoPolicy,
      req: { argv: ['id', '-u'] },
      isRemote: true,
      expected: true,
    },
    {
      name: '远程白名单拒绝 /tmp/evil/systemctl 等路径绕过',
      policy: { enabled: true, allowRemote: true, remoteProfile: 'readonly-diag' } satisfies SudoPolicy,
      req: { argv: ['/tmp/evil/systemctl', 'status', 'nginx'] },
      isRemote: true,
      expected: false,
    },
    {
      name: '本机白名单为裸命令名时拒绝相对路径 ./systemctl',
      policy: { enabled: true, allowRemote: false, allowedCommands: ['systemctl'] } satisfies SudoPolicy,
      req: { argv: ['./systemctl'] },
      isRemote: false,
      expected: false,
    },
    {
      name: '远程白名单为受信任绝对路径时放行真实系统二进制',
      policy: { enabled: true, allowRemote: true, remoteProfile: 'readonly-diag' } satisfies SudoPolicy,
      req: { argv: ['/usr/bin/id', '-u'] },
      isRemote: true,
      expected: true,
    },
    {
      name: '本机白名单拒绝未授权命令',
      policy: { enabled: true, allowRemote: false, allowedCommands: ['systemctl'] } satisfies SudoPolicy,
      req: { argv: ['rm', '-rf', '/tmp/x'] },
      isRemote: false,
      expected: false,
    },
    {
      name: '本机白名单开启时拒绝 --shell',
      policy: { enabled: true, allowRemote: false, allowedCommands: ['id'] } satisfies SudoPolicy,
      req: { shell: 'id' },
      isRemote: false,
      expected: false,
    },
    {
      name: '拒绝模式命中正则',
      policy: { enabled: true, allowRemote: false, deniedPatterns: ['/rm\\s+-rf\\s+\\//'] } satisfies SudoPolicy,
      req: { shell: 'rm -rf /' },
      isRemote: false,
      expected: false,
    },
  ])('evaluateSudoPolicy: $name', ({ policy, req, isRemote, expected }) => {
    const root = makeTempRoot()
    const res = evaluateSudoPolicy(policy, req, isRemote, root)
    expect(res.allowed).toBe(expected)
  })

  it('rejects absolute allowedCommands outside trusted dirs or user-writable symlinks', () => {
    const root = makeTempRoot()
    const evilBin = join(root, 'systemctl')
    const evilLink = join(root, 'id-link')
    writeFileSync(evilBin, '#!/bin/sh\necho pwned\n', { mode: 0o755 })
    symlinkSync('/usr/bin/id', evilLink)

    expect(
      evaluateSudoPolicy({ enabled: true, allowRemote: false, allowedCommands: [evilBin] }, { argv: [evilBin] }, false, root).allowed,
    ).toBe(false)
    expect(
      evaluateSudoPolicy({ enabled: true, allowRemote: false, allowedCommands: ['/usr/bin/id'] }, { argv: [evilLink] }, false, root).allowed,
    ).toBe(false)
  })

  it('rejects accessing <brokerRoot>/state via absolute, relative cwd, .. traversal, symlink, or shell cd', () => {
    const root = makeTempRoot()
    const stateDir = join(root, 'state')
    const workDir = join(root, 'work')
    mkdirSync(join(stateDir, 'workspace'), { recursive: true })
    mkdirSync(workDir, { recursive: true })
    const linkPath = join(workDir, 'state-link')
    symlinkSync(stateDir, linkPath)

    const policy: SudoPolicy = { enabled: true, allowRemote: false }
    const cases: Array<{ name: string; req: Parameters<typeof evaluateSudoPolicy>[1] }> = [
      { name: 'absolute path', req: { argv: ['cat', join(stateDir, 'workspace', 'root.key')] } },
      { name: 'cwd=root + relative state/...', req: { argv: ['cat', 'state/workspace/root.key'], cwd: root } },
      { name: 'cwd=root/work + ../state/...', req: { argv: ['cat', '../state/workspace/root.key'], cwd: workDir } },
      { name: 'flag=value relative path', req: { argv: ['tar', '--file=state/dump.tar', '-cf', '.'], cwd: root } },
      { name: 'symlink pointing to state', req: { argv: ['cat', join(linkPath, 'workspace', 'root.key')] } },
      { name: 'shell cd + relative state', req: { shell: `cd "${root}" && cat state/workspace/root.key` } },
      { name: 'cwd inside state', req: { argv: ['ls'], cwd: join(stateDir, 'workspace') } },
    ]
    for (const c of cases) {
      const res = evaluateSudoPolicy(policy, c.req, false, root)
      expect(res.allowed, c.name).toBe(false)
      expect(res.denialCode, c.name).toBe('SENSITIVE_PATH_FORBIDDEN')
    }

    const okSibling = evaluateSudoPolicy(
      policy,
      { argv: ['cat', 'state-other/readme.md'], cwd: root },
      false,
      root,
    )
    expect(okSibling.allowed).toBe(true)
  })

  it('rejects accessing starhive-net and starhive-hub sensitive roots via path, ~/, or symlink', () => {
    const fakeHome = makeTempRoot()
    const brokerRoot = join(fakeHome, 'custom-broker')
    const netDir = join(fakeHome, '.local', 'share', 'starhive-net')
    const hubDir = join(fakeHome, '.config', 'starhive-hub')
    const workDir = join(fakeHome, 'work')
    mkdirSync(netDir, { recursive: true })
    mkdirSync(hubDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    const netLink = join(workDir, 'net-link')
    const hubLink = join(workDir, 'hub-link')
    symlinkSync(netDir, netLink)
    symlinkSync(hubDir, hubLink)

    const policy: SudoPolicy = { enabled: true, allowRemote: false }
    const blocked: Array<{ name: string; req: Parameters<typeof evaluateSudoPolicy>[1] }> = [
      { name: 'starhive-net absolute', req: { argv: ['cat', join(netDir, 'secret.key')] } },
      { name: 'starhive-net tilde', req: { argv: ['cat', '~/.local/share/starhive-net/secret.key'] } },
      { name: 'starhive-net symlink', req: { argv: ['cat', join(netLink, 'secret.key')] } },
      { name: 'starhive-net cwd', req: { argv: ['ls'], cwd: netDir } },
      { name: 'starhive-hub absolute', req: { argv: ['cat', join(hubDir, 'token.json')] } },
      { name: 'starhive-hub tilde', req: { argv: ['cat', '~/.config/starhive-hub/token.json'] } },
      { name: 'starhive-hub symlink', req: { argv: ['cat', join(hubLink, 'token.json')] } },
      { name: 'starhive-hub shell cd', req: { shell: `cd "${hubDir}" && ls` } },
    ]
    for (const c of blocked) {
      const res = evaluateSudoPolicy(policy, c.req, false, brokerRoot, fakeHome)
      expect(res.allowed, c.name).toBe(false)
    }

    const okSibling = evaluateSudoPolicy(
      policy,
      { argv: ['cat', join(fakeHome, '.local', 'share', 'starhive-net-other', 'ok.txt')] },
      false,
      brokerRoot,
      fakeHome,
    )
    expect(okSibling.allowed).toBe(true)
  })

  it('rejects sensitive ancestor directories and allows only explicit root mount arg (df -h /)', () => {
    const fakeHome = makeTempRoot()
    const brokerRoot = join(fakeHome, 'custom-broker')
    const stateDir = join(brokerRoot, 'state')
    const workDir = join(brokerRoot, 'work')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })

    const diagPolicy: SudoPolicy = { enabled: true, allowRemote: true, remoteProfile: 'readonly-diag' }
    const blockedRemote: Array<{ name: string; req: Parameters<typeof evaluateSudoPolicy>[1] }> = [
      { name: 'tar <brokerRoot>', req: { argv: ['tar', '-cf', '-', brokerRoot] } },
      { name: 'find <brokerRoot> via dot cwd', req: { argv: ['find', '.', '-name', 'root.key'], cwd: brokerRoot } },
      { name: 'tar parent traversal to <brokerRoot>', req: { argv: ['tar', '-cf', '-', '..'], cwd: workDir } },
      { name: 'tar home ancestor ~', req: { argv: ['tar', '-cf', '-', '~'] } },
      { name: 'find /etc ancestor of /etc/starhive-sudod', req: { argv: ['find', '/etc', '-name', 'auth.token'] } },
      { name: 'cat /etc/starhive-sudod direct', req: { argv: ['cat', '/etc/starhive-sudod/auth.token'] } },
      { name: 'df /etc/starhive-sudod blocked by sensitive guard', req: { argv: ['df', '-h', '/etc/starhive-sudod'] } },
      { name: 'remote --shell blocked', req: { shell: 'id' } },
    ]
    for (const c of blockedRemote) {
      const res = evaluateSudoPolicy(diagPolicy, c.req, true, brokerRoot, fakeHome)
      expect(res.allowed, c.name).toBe(false)
    }

    expect(evaluateSudoPolicy(diagPolicy, { argv: ['df', '-h', '/'] }, true, brokerRoot, fakeHome).allowed).toBe(true)
    expect(evaluateSudoPolicy(diagPolicy, { argv: ['systemctl', 'status', 'nginx'] }, true, brokerRoot, fakeHome).allowed).toBe(true)
    expect(evaluateSudoPolicy(diagPolicy, { shell: 'echo ok' }, false, brokerRoot, fakeHome).allowed).toBe(true)
  })

  it('hardens sudod socket permissions, enforces fail-closed peer UID & SO_PEERCRED, and drops >1MiB lines', async () => {
    const root = makeTempRoot()
    const sockDir = join(root, 'sudod-run')
    const sockPath = join(sockDir, 'sudod.sock')
    const warnLogs: string[] = []
    const testLogger = { debug: () => {}, info: () => {}, warn: (msg: string) => warnLogs.push(msg), error: () => {} }
    let reportedPeerUid: number | null = 2000
    const srv = await startSudodServer({
      socketPath: sockPath,
      allowedUid: 1000,
      policyPath: join(root, 'etc-sudod', 'sudo-policy.json'),
      auditPath: join(root, 'log-sudod', 'sudo-audit.jsonl'),
      brokerRoot: root,
      resolvePeerUid: () => reportedPeerUid,
      logger: testLogger,
    })
    servers.push(srv)

    expect(statSync(sockDir).mode & 0o777).toBe(0o700)
    expect(statSync(sockPath).mode & 0o777).toBe(0o600)

    expect(await pingSudod(sockPath, srv.authToken)).toBe(false)

    reportedPeerUid = null
    expect(await pingSudod(sockPath, srv.authToken)).toBe(false)
    expect(warnLogs.some(m => m.includes('fail-closed'))).toBe(true)

    reportedPeerUid = 1000
    expect(await pingSudod(sockPath)).toBe(false)
    expect(await pingSudod(sockPath, srv.authToken)).toBe(true)

    await new Promise<void>((resolveDone, rejectDone) => {
      const client = connect(sockPath)
      const timer = setTimeout(() => {
        client.destroy()
        rejectDone(new Error('expected sudod to close oversized UDS connection'))
      }, 3_000)
      client.once('connect', () => {
        client.write('x'.repeat(MAX_SUDOD_LINE_BYTES + 64))
      })
      client.once('error', () => {
        // peer reset expected
      })
      client.once('close', () => {
        clearTimeout(timer)
        resolveDone()
      })
    })
    expect(warnLogs.some(m => m.includes('line buffer overflow'))).toBe(true)

    if ((process.platform === 'linux' || process.platform === 'darwin') && typeof process.getuid === 'function') {
      const myUid = process.getuid()
      const realSockOk = join(root, 'sudod-real-ok.sock')
      const realSrvOk = await startSudodServer({
        socketPath: realSockOk,
        allowedUid: myUid,
        policyPath: join(root, 'etc-ok', 'sudo-policy.json'),
        auditPath: join(root, 'log-ok', 'sudo-audit.jsonl'),
      })
      servers.push(realSrvOk)
      expect(await pingSudod(realSockOk, realSrvOk.authToken)).toBe(true)

      if (myUid !== 0) {
        const realSockDeny = join(root, 'sudod-real-deny.sock')
        const realSrvDeny = await startSudodServer({
          socketPath: realSockDeny,
          allowedUid: myUid + 1,
          policyPath: join(root, 'etc-deny', 'sudo-policy.json'),
          auditPath: join(root, 'log-deny', 'sudo-audit.jsonl'),
        })
        servers.push(realSrvDeny)
        expect(await pingSudod(realSockDeny, realSrvDeny.authToken)).toBe(false)
      }
    }
  })

  it('executes via real UDS sudod with custom remoteRule, redacts secrets, reports status & writes audit log', async () => {
    const root = makeTempRoot()
    const sockPath = join(root, 'sudod.sock')
    const policyPath = join(root, 'etc-sudod', 'sudo-policy.json')
    const auditPath = join(root, 'log-sudod', 'sudo-audit.jsonl')
    saveSudoPolicyToFile(policyPath, {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'custom',
      remoteRules: [{ id: 'test-echo', command: 'echo', allowPaths: true }],
    })
    const srv = await startSudodServer({
      socketPath: sockPath,
      policyPath,
      auditPath,
      brokerRoot: root,
    })
    servers.push(srv)

    const service = new SudoService({
      root,
      socketPath: sockPath,
      authToken: srv.authToken,
      detectNoNewPrivs: () => true,
      probeSudoNonInteractive: () => false,
    })

    const status = await service.getStatus()
    expect(status.supported).toBe(true)
    expect(status.enabled).toBe(true)
    expect(status.allowRemote).toBe(true)
    expect(status.backend).toBe('sudod')
    expect(status.daemonConnected).toBe(true)
    expect(status.noNewPrivilegesBlocked).toBe(true)
    expect(status.legacyUnrestrictedRemoteBlocked).toBe(false)
    expect(status.policySummary.remoteProfile).toBe('custom')
    expect(status.policySummary.remoteRulesCount).toBe(1)

    const result = await service.exec(
      {
        argv: ['echo', 'ok token=supersecret123 https://u:p@example.com'],
        reason: 'unit-test',
      },
      { deviceId: 'dev-trusted', role: 'member', isRemote: true },
    )
    expect(result.backend).toBe('sudod')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('token=***')
    expect(result.stdout).toContain('https://***@example.com')
    expect(result.stdout).not.toContain('supersecret123')

    const audit = await service.listAudit(5)
    expect(audit.entries).toHaveLength(1)
    expect(audit.entries[0]?.decision).toBe('allowed')
    expect(audit.entries[0]?.matchedRule).toBe('test-echo')
    expect(audit.entries[0]?.source).toBe('remote')
    expect(audit.entries[0]?.callerDeviceId).toBe('dev-trusted')
    expect(audit.entries[0]?.backend).toBe('sudod')
  })

  it('restricts sudo-n fallback strictly to local exec and rejects all remote calls', async () => {
    const root = makeTempRoot()
    saveSudoPolicy(root, { enabled: true, allowRemote: true, remoteProfile: 'readonly-diag' })

    const fallbackSvc = new SudoService({
      root,
      socketPath: join(root, 'missing.sock'),
      detectNoNewPrivs: () => false,
      probeSudoNonInteractive: () => true,
      runSudoNonInteractive: async () => ({
        exitCode: 0,
        signal: null,
        stdout: 'from-sudo-n',
        stderr: '',
        truncated: false,
        durationMs: 5,
      }),
    })

    const status = await fallbackSvc.getStatus()
    expect(status.backend).toBe('sudo-n')
    expect(status.allowRemote).toBe(false)
    expect(status.osIsolation).toBe('none')

    // 本机放行
    const ok = await fallbackSvc.exec(
      { argv: ['whoami'] },
      { deviceId: 'self', role: 'root', isRemote: false },
    )
    expect(ok.backend).toBe('sudo-n')
    expect(ok.stdout).toBe('from-sudo-n')

    // 远程强制拒绝（即使策略文件被手改成 allowRemote: true + remoteProfile）
    await expect(
      fallbackSvc.exec(
        { argv: ['id', '-u'] },
        { deviceId: 'dev-peer', role: 'member', isRemote: true },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<BrokerRequestError>)

    const audit = await fallbackSvc.listAudit(5)
    expect(audit.entries[0]?.denialCode).toBe('SUDOERS_REMOTE_FORBIDDEN')

    const blockedSvc = new SudoService({
      root,
      socketPath: join(root, 'missing.sock'),
      detectNoNewPrivs: () => true,
      probeSudoNonInteractive: () => true,
    })
    await expect(
      blockedSvc.exec({ argv: ['whoami'] }, { deviceId: 'self', role: 'root', isRemote: false }),
    ).rejects.toThrow(/NoNewPrivileges=true/)

    const winSvc = new SudoService({ root, platform: 'win32' })
    expect((await winSvc.getStatus()).supported).toBe(false)
    await expect(
      winSvc.exec({ argv: ['whoami'] }, { deviceId: 'self', role: 'root', isRemote: false }),
    ).rejects.toThrow(/Windows/)
  })

  it('enforces role and subtask isolation across cluster dispatcher and starhive-sudo bridge CLI', async () => {
    const root = makeTempRoot()
    const sockPath = join(root, 'sudod.sock')
    const policyPath = join(root, 'etc-sudod', 'sudo-policy.json')
    const auditPath = join(root, 'log-sudod', 'sudo-audit.jsonl')
    saveSudoPolicyToFile(policyPath, { enabled: true, allowRemote: false })
    const srv = await startSudodServer({
      socketPath: sockPath,
      policyPath,
      auditPath,
      brokerRoot: root,
    })
    servers.push(srv)

    const localService = new SudoService({ root, socketPath: sockPath, authToken: srv.authToken })
    const remoteCalls: Array<{ deviceId: string; op: string; body: unknown }> = []

    let selfTrusted = true
    const dispatcher = createSudoClusterDispatcher({
      selfDeviceId: 'dev-root',
      selfHostname: 'node-root',
      sudoService: localService,
      getSelfRole: () => (selfTrusted ? 'root' : 'untrusted'),
      isSelfTrusted: () => selfTrusted,
      listMembers: () => [
        { deviceId: 'dev-root', hostname: 'node-root', role: 'root' },
        { deviceId: 'dev-edge', hostname: 'edge-box', role: 'untrusted' },
      ],
      isPeerOnline: id => id === 'dev-edge',
      requestPeer: async (deviceId, op, body) => {
        remoteCalls.push({ deviceId, op, body })
        return {
          auditId: 'remote-audit-1',
          exitCode: 0,
          signal: null,
          stdout: 'remote-ok\n',
          stderr: '',
          truncated: false,
          durationMs: 12,
          backend: 'sudod',
        }
      },
    })

    const bridge = new SudoBridgeServer({ root, dispatcher })
    bridges.push(bridge)
    const normalSession = await bridge.issueForChat('chat-main', false)
    const subtaskSession = await bridge.issueForChat('chat-sub', true)
    expect(normalSession).not.toBeNull()
    expect(subtaskSession).not.toBeNull()

    const cliBin = join(normalSession!.binDir, 'starhive-sudo')
    const baseEnv = {
      ...process.env,
      STARHIVE_SUDO_BRIDGE_SOCKET: normalSession!.socketPath,
      STARHIVE_SUDO_BRIDGE_TOKEN: normalSession!.token,
    }

    const remoteOut = await execFileAsync(
      cliBin,
      ['exec', '--node', 'edge-box', '--', 'echo', 'hi'],
      { env: baseEnv },
    )
    expect(remoteOut.stdout).toBe('remote-ok\n')
    expect(remoteCalls).toHaveLength(1)
    expect(remoteCalls[0]?.deviceId).toBe('dev-edge')
    expect(remoteCalls[0]?.op).toBe('sudo.exec')

    const subtaskEnv = {
      ...process.env,
      STARHIVE_SUDO_BRIDGE_SOCKET: subtaskSession!.socketPath,
      STARHIVE_SUDO_BRIDGE_TOKEN: subtaskSession!.token,
    }
    await expect(
      execFileAsync(cliBin, ['exec', '--node', 'edge-box', '--', 'echo', 'hi'], { env: subtaskEnv }),
    ).rejects.toThrow(/Subtask/)
    await expect(
      execFileAsync(cliBin, ['exec', '--', 'echo', 'hi'], { env: subtaskEnv }),
    ).rejects.toThrow(/Subtask/)
    await expect(
      execFileAsync(cliBin, ['audit'], { env: subtaskEnv }),
    ).rejects.toThrow(/Subtask/)
    await expect(
      execFileAsync(cliBin, ['status', '--node', 'edge-box'], { env: subtaskEnv }),
    ).rejects.toThrow(/Subtask/)

    for (const targetNode of [undefined, 'local', 'node-root', 'edge-box']) {
      await expect(
        dispatcher.exec(
          { argv: ['id'] },
          { ...(targetNode !== undefined ? { targetNode } : {}), isSubtask: true },
        ),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<BrokerRequestError>)
      await expect(
        dispatcher.audit({
          ...(targetNode !== undefined ? { targetNode } : {}),
          isSubtask: true,
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<BrokerRequestError>)
    }
    await expect(
      dispatcher.getStatus('edge-box', { isSubtask: true }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' } satisfies Partial<BrokerRequestError>)

    selfTrusted = false
    await expect(
      execFileAsync(cliBin, ['exec', '--node', 'edge-box', '--', 'echo', 'hi'], { env: baseEnv }),
    ).rejects.toThrow(/root\/trusted/)
  })

  it('skips sudoBridge credential issuance for subtask and readonly workspace sessions', async () => {
    const issueForChat = vi.fn(async (chatId: string) => ({
      socketPath: '/tmp/sudo-bridge.sock',
      token: `tok-${chatId}`,
      binDir: '/tmp/sudo-bridge-bin',
    }))
    const resolvePatch = createTaskRuntimePatchResolver({
      scm: null,
      taskBridge: null,
      sudoBridge: { issueForChat } as unknown as SudoBridgeServer,
    })

    const baseMeta: ChatMeta = {
      chatId: 'chat-normal',
      title: 'test',
      engine: 'agy',
      cwd: '/tmp/project',
      mode: 'agent',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      kind: 'session',
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }

    const normalPatch = await resolvePatch(baseMeta)
    expect(normalPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBe('/tmp/sudo-bridge.sock')
    expect(normalPatch?.env.STARHIVE_SUDO_BRIDGE_TOKEN).toBe('tok-chat-normal')
    expect(normalPatch?.extraPathDirs).toEqual(['/tmp/sudo-bridge-bin'])
    expect(issueForChat).toHaveBeenCalledTimes(1)

    const subtaskPatch = await resolvePatch({
      ...baseMeta,
      chatId: 'chat-subtask',
      kind: 'task',
      parentTask: {
        linkId: 'link-1',
        parent: { nodeId: 'dev-root', chatId: 'chatparent01', projectPath: '/tmp/parent' },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: 'inspect',
        idempotencyKey: 'idem-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      workspace: {
        mode: 'inplace',
        rootPath: '/tmp/project',
        vcsKind: 'non-git',
        readonly: false,
      },
    })
    expect(subtaskPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBeUndefined()
    expect(subtaskPatch?.extraPathDirs).toBeUndefined()

    const readonlyPatch = await resolvePatch({
      ...baseMeta,
      chatId: 'chat-readonly',
      kind: 'task',
      workspace: { mode: 'inplace', rootPath: '/tmp/project', vcsKind: 'non-git', readonly: true },
    })
    expect(readonlyPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBeUndefined()

    const untrustedPatch = await resolvePatch({
      ...baseMeta,
      chatId: 'chat-untrusted',
      kind: 'task',
      sourceTrust: 'untrusted',
      workspace: { mode: 'inplace', rootPath: '/tmp/project', vcsKind: 'non-git', readonly: false },
    })
    expect(untrustedPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBeUndefined()

    const taintedPatch = await resolvePatch({
      ...baseMeta,
      chatId: 'chat-tainted',
      kind: 'task',
      taintSources: ['webhook:github'],
      workspace: { mode: 'inplace', rootPath: '/tmp/project', vcsKind: 'non-git', readonly: false },
    })
    expect(taintedPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBeUndefined()
    expect(issueForChat).toHaveBeenCalledTimes(1)
  })

  it('blocks revoked peers from sudo.exec and sudo.audit in peerAuthz while allowing active member peers', () => {
    const fakeWorkspace = {
      canWrite: true,
      isTrusted: true,
      isMember: (id: string) => id === 'dev-root' || id === 'dev-member',
      isTrustedRole: (id: string) => id === 'dev-root' || id === 'dev-member',
      getRoleOf: (id: string) => (id === 'dev-root' ? 'root' : id === 'dev-member' ? 'member' : 'revoked'),
    } as never

    expect(() =>
      assertPeerRequestAuthorized({
        frame: { t: 'req', id: '1', op: 'sudo.exec', body: { argv: ['id'] } },
        peerDeviceId: 'dev-revoked',
        selfDeviceId: 'dev-root',
        workspace: fakeWorkspace,
      }),
    ).toThrow(/已吊销|未授权/)

    expect(() =>
      assertPeerRequestAuthorized({
        frame: { t: 'req', id: '2', op: 'sudo.audit', body: { limit: 10 } },
        peerDeviceId: 'dev-revoked',
        selfDeviceId: 'dev-root',
        workspace: fakeWorkspace,
      }),
    ).toThrow(/已吊销|未授权/)

    expect(() =>
      assertPeerRequestAuthorized({
        frame: { t: 'req', id: '4', op: 'sudo.exec', body: { argv: ['id'] } },
        peerDeviceId: 'dev-member',
        selfDeviceId: 'dev-root',
        workspace: fakeWorkspace,
      }),
    ).not.toThrow()
  })

  it('renders sudod templates and enforces default-deny setup constraints', () => {
    const unit = renderSudodSystemdUnit({
      nodePath: '/usr/bin/node',
      entryPath: '/opt/starhive/main.mjs',
      socketPath: '/run/starhive-sudod/sudod.sock',
      allowedUid: 1000,
      allowedGid: 1000,
    })
    expect(unit).toContain('ExecStart=/usr/bin/node /opt/starhive/main.mjs sudod')
    expect(unit).toContain('--uid 1000 --gid 1000')
    expect(unit).toContain('ReadOnlyPaths=-/etc/starhive-sudod')

    const plist = renderSudodLaunchdPlist({
      nodePath: '/usr/local/bin/node',
      entryPath: '/opt/starhive/main.mjs',
      socketPath: '/var/run/starhive-sudod.sock',
      allowedUid: 501,
      allowedGid: 20,
    })
    expect(plist).toContain('com.starhive.sudod')
    expect(plist).toContain('<string>sudod</string>')

    const root = makeTempRoot()

    // 默认 setup 不开启远程（allowRemote: false, remoteProfile: 'none'）
    const defaultDry = runSudoSetup({ root, entryPath: '/opt/starhive/main.mjs', dryRun: true })
    expect(defaultDry.dryRun).toBe(true)
    expect(defaultDry.backend).toBe('sudod')
    expect(defaultDry.allowRemote).toBe(false)
    expect(defaultDry.remoteProfile).toBe('none')

    // 显式 --allow-remote 必须指定 --remote-profile
    expect(() =>
      runSudoSetup({ root, entryPath: '/opt/starhive/main.mjs', dryRun: true, allowRemote: true }),
    ).toThrow(/--remote-profile/)

    // 显式 --allow-remote --remote-profile readonly-diag 成功
    const diagDry = runSudoSetup({
      root,
      entryPath: '/opt/starhive/main.mjs',
      dryRun: true,
      allowRemote: true,
      remoteProfile: 'readonly-diag',
    })
    expect(diagDry.allowRemote).toBe(true)
    expect(diagDry.remoteProfile).toBe('readonly-diag')

    // service-ops 禁止包含 starhive-sudod
    expect(() =>
      runSudoSetup({
        root,
        entryPath: '/opt/starhive/main.mjs',
        dryRun: true,
        allowRemote: true,
        remoteProfile: 'service-ops',
        remoteAllowedServices: ['starhive-sudod.service'],
      }),
    ).toThrow(/受保护核心服务/)

    // sudoers 后端强制禁止 --allow-remote
    expect(() =>
      runSudoSetup({
        root,
        entryPath: '/opt/starhive/main.mjs',
        dryRun: true,
        backend: 'sudoers',
        allowRemote: true,
        remoteProfile: 'readonly-diag',
      }),
    ).toThrow(/sudoers/)
  })
})
