import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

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
      policy: { enabled: false, allowRemote: true },
      req: { argv: ['id'] },
      isRemote: false,
      expected: false,
    },
    {
      name: 'allowRemote=false 时放行本机、拒绝远程',
      policy: { enabled: true, allowRemote: false },
      req: { argv: ['id'] },
      isRemote: true,
      expected: false,
    },
    {
      name: 'allowRemote=false 时本机放行',
      policy: { enabled: true, allowRemote: false },
      req: { argv: ['id'] },
      isRemote: false,
      expected: true,
    },
    {
      name: '白名单放行裸命令名精确匹配',
      policy: { enabled: true, allowRemote: true, allowedCommands: ['systemctl', 'id'] },
      req: { argv: ['id', '-u'] },
      isRemote: true,
      expected: true,
    },
    {
      name: '白名单为裸命令名时拒绝 /tmp/evil/systemctl 等路径绕过',
      policy: { enabled: true, allowRemote: true, allowedCommands: ['systemctl', 'id'] },
      req: { argv: ['/tmp/evil/systemctl', 'status'] },
      isRemote: true,
      expected: false,
    },
    {
      name: '白名单为裸命令名时拒绝相对路径 ./systemctl',
      policy: { enabled: true, allowRemote: true, allowedCommands: ['systemctl'] },
      req: { argv: ['./systemctl'] },
      isRemote: false,
      expected: false,
    },
    {
      name: '白名单为裸命令名时拒绝携带路径的 /usr/bin/id',
      policy: { enabled: true, allowRemote: true, allowedCommands: ['id'] },
      req: { argv: ['/usr/bin/id', '-u'] },
      isRemote: true,
      expected: false,
    },
    {
      name: '白名单为受信任绝对路径时放行真实系统二进制',
      policy: { enabled: true, allowRemote: true, allowedCommands: ['/usr/bin/id'] },
      req: { argv: ['/usr/bin/id', '-u'] },
      isRemote: true,
      expected: true,
    },
    {
      name: '白名单拒绝未授权命令',
      policy: { enabled: true, allowRemote: true, allowedCommands: ['systemctl'] },
      req: { argv: ['rm', '-rf', '/tmp/x'] },
      isRemote: false,
      expected: false,
    },
    {
      name: '白名单开启时拒绝 --shell',
      policy: { enabled: true, allowRemote: true, allowedCommands: ['id'] },
      req: { shell: 'id' },
      isRemote: false,
      expected: false,
    },
    {
      name: '拒绝模式命中正则',
      policy: { enabled: true, allowRemote: true, deniedPatterns: ['/rm\\s+-rf\\s+\\//'] },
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

    // 即使白名单误配了临时目录绝对路径，也因不在受信任系统目录且为用户可写而拒绝
    expect(evaluateSudoPolicy({ enabled: true, allowRemote: true, allowedCommands: [evilBin] }, { argv: [evilBin] }, false, root).allowed).toBe(false)
    // 白名单为受信任绝对路径时，拒绝指向它的临时目录符号链接（防 TOCTOU）
    expect(evaluateSudoPolicy({ enabled: true, allowRemote: true, allowedCommands: ['/usr/bin/id'] }, { argv: [evilLink] }, false, root).allowed).toBe(false)
  })

  it('rejects accessing <brokerRoot>/state via absolute, relative cwd, .. traversal, symlink, or shell cd', () => {
    const root = makeTempRoot()
    const stateDir = join(root, 'state')
    const workDir = join(root, 'work')
    mkdirSync(join(stateDir, 'workspace'), { recursive: true })
    mkdirSync(workDir, { recursive: true })
    const linkPath = join(workDir, 'state-link')
    symlinkSync(stateDir, linkPath)

    const policy = { enabled: true, allowRemote: true }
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
      expect(res.reason, c.name).toContain('state')
    }

    // 确认同级 state-other 不会误杀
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

    const policy = { enabled: true, allowRemote: true }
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

  it('rejects sensitive ancestor directories and remote --shell without allowedCommands while allowing safe commands', () => {
    const fakeHome = makeTempRoot()
    const brokerRoot = join(fakeHome, 'custom-broker')
    const stateDir = join(brokerRoot, 'state')
    const workDir = join(brokerRoot, 'work')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })

    const policy = { enabled: true, allowRemote: true }
    const blockedRemote: Array<{ name: string; req: Parameters<typeof evaluateSudoPolicy>[1] }> = [
      { name: 'tar <brokerRoot>', req: { argv: ['tar', '-cf', '-', brokerRoot] } },
      { name: 'find <brokerRoot> via dot cwd', req: { argv: ['find', '.', '-name', 'root.key'], cwd: brokerRoot } },
      { name: 'tar parent traversal to <brokerRoot>', req: { argv: ['tar', '-cf', '-', '..'], cwd: workDir } },
      { name: 'tar home ancestor ~', req: { argv: ['tar', '-cf', '-', '~'] } },
      { name: 'tar home/.local ancestor', req: { argv: ['tar', '-cf', '-', join(fakeHome, '.local')] } },
      { name: 'find /etc ancestor of /etc/starhive-sudod', req: { argv: ['find', '/etc', '-name', 'auth.token'] } },
      { name: 'cat /etc/starhive-sudod direct', req: { argv: ['cat', '/etc/starhive-sudod/auth.token'] } },
      { name: 'remote --shell without allowedCommands', req: { shell: 'cat $HOME/.local/share/starhive-broker2/state/workspace/root.key' } },
      { name: 'remote --shell benign script still blocked', req: { shell: 'id' } },
    ]
    for (const c of blockedRemote) {
      const res = evaluateSudoPolicy(policy, c.req, true, brokerRoot, fakeHome)
      expect(res.allowed, c.name).toBe(false)
    }

    // 根路径 '/' 与非敏感具体路径（如 /etc/hosts、state-other）以及本机合法 --shell 应保持放行
    const allowedCases: Array<{ name: string; req: Parameters<typeof evaluateSudoPolicy>[1]; isRemote: boolean }> = [
      { name: 'remote df / root path not false-positive', req: { argv: ['df', '-h', '/'] }, isRemote: true },
      { name: 'remote cat /etc/hosts', req: { argv: ['cat', '/etc/hosts'] }, isRemote: true },
      { name: 'remote systemctl status nginx', req: { argv: ['systemctl', 'status', 'nginx'] }, isRemote: true },
      { name: 'remote sibling state-other', req: { argv: ['cat', 'state-other/readme.md'], cwd: brokerRoot }, isRemote: true },
      { name: 'local --shell without allowedCommands', req: { shell: 'echo ok' }, isRemote: false },
    ]
    for (const c of allowedCases) {
      const res = evaluateSudoPolicy(policy, c.req, c.isRemote, brokerRoot, fakeHome)
      expect(res.allowed, c.name).toBe(true)
    }
  })

  it.each([
    ['bare sh', ['sh', '-c', 'cat /etc/hosts']],
    ['bare bash', ['bash', '-c', 'id']],
    ['abs /bin/zsh', ['/bin/zsh', '-c', 'id']],
    ['bare dash', ['dash', '-c', 'id']],
    ['bare ksh', ['ksh', '-c', 'id']],
    ['bare fish', ['fish', '-c', 'id']],
    ['bare python', ['python', '-c', 'print(1)']],
    ['abs python3', ['/usr/bin/python3', '-c', 'print(1)']],
    ['versioned python3.12', ['/usr/local/bin/python3.12', '-c', 'print(1)']],
    ['bare node', ['node', '-e', 'console.log(1)']],
    ['bare perl', ['perl', '-e', 'print 1']],
    ['bare ruby', ['ruby', '-e', 'puts 1']],
    ['bare php', ['php', '-r', 'echo 1;']],
    ['bare pwsh', ['pwsh', '-Command', 'Get-Date']],
    ['windows powershell.exe', ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-c', 'dir']],
    ['windows cmd.exe', ['cmd.exe', '/c', 'dir']],
    ['env indirect bash', ['env', 'bash', '-c', 'id']],
    ['env with flags & vars', ['/usr/bin/env', '-i', 'FOO=bar', '-u', 'HOME', '--', '/usr/bin/python3', '-c', 'print(1)']],
    ['env -S split string', ['env', '-S', 'python3 -c "print(1)"']],
  ])('rejects remote sudo.exec interpreter bypass without allowedCommands: %s', (_label, argv) => {
    const fakeHome = makeTempRoot()
    const brokerRoot = join(fakeHome, 'broker')
    const policy = { enabled: true, allowRemote: true }
    const remoteRes = evaluateSudoPolicy(policy, { argv }, true, brokerRoot, fakeHome)
    expect(remoteRes.allowed).toBe(false)
    expect(remoteRes.reason).toContain('解释器')

    // 本机调用不触发远程解释器拦截
    const localRes = evaluateSudoPolicy(policy, { argv }, false, brokerRoot, fakeHome)
    expect(localRes.allowed).toBe(true)
  })

  it('allows explicitly whitelisted interpreter in remote sudo.exec when allowedCommands is configured', () => {
    const fakeHome = makeTempRoot()
    const brokerRoot = join(fakeHome, 'broker')
    const res = evaluateSudoPolicy(
      { enabled: true, allowRemote: true, allowedCommands: ['python3'] },
      { argv: ['python3', '-c', 'print(1)'] },
      true,
      brokerRoot,
      fakeHome,
    )
    expect(res.allowed).toBe(true)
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

    // 未授权对端 UID=2000 被立即断开
    expect(await pingSudod(sockPath, srv.authToken)).toBe(false)

    // peerUid=null 时必须 fail-closed 拒绝连接
    reportedPeerUid = null
    expect(await pingSudod(sockPath, srv.authToken)).toBe(false)
    expect(warnLogs.some(m => m.includes('fail-closed'))).toBe(true)

    // 匹配 allowedUid=1000 但未携带认证凭据被拒绝，携带凭据则放行
    reportedPeerUid = 1000
    expect(await pingSudod(sockPath)).toBe(false)
    expect(await pingSudod(sockPath, srv.authToken)).toBe(true)

    // 超 1 MiB 单行请求必须立即断连并记审计日志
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

    // 生产默认路径（未注入 resolvePeerUid）在 Linux/macOS 上启用真实 SO_PEERCRED 校验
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

  it('executes via real UDS sudod, redacts secrets, and writes audit log', async () => {
    const root = makeTempRoot()
    const sockPath = join(root, 'sudod.sock')
    const policyPath = join(root, 'etc-sudod', 'sudo-policy.json')
    const auditPath = join(root, 'log-sudod', 'sudo-audit.jsonl')
    saveSudoPolicyToFile(policyPath, { enabled: true, allowRemote: true })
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
    expect(status.backend).toBe('sudod')
    expect(status.daemonConnected).toBe(true)
    expect(status.noNewPrivilegesBlocked).toBe(true)

    const result = await service.exec(
      {
        argv: ['echo', 'ok token=supersecret123 https://u:p@example.com'],
        reason: 'unit-test',
      },
      { deviceId: 'dev-trusted', role: 'trusted', isRemote: true },
    )
    expect(result.backend).toBe('sudod')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('token=***')
    expect(result.stdout).toContain('https://***@example.com')
    expect(result.stdout).not.toContain('supersecret123')

    const audit = await service.listAudit(5)
    expect(audit.entries).toHaveLength(1)
    expect(audit.entries[0]?.decision).toBe('allowed')
    expect(audit.entries[0]?.source).toBe('remote')
    expect(audit.entries[0]?.callerDeviceId).toBe('dev-trusted')
    expect(audit.entries[0]?.backend).toBe('sudod')
  })

  it('falls back to sudo-n when sudod unavailable and diagnoses NoNewPrivileges', async () => {
    const root = makeTempRoot()
    saveSudoPolicy(root, { enabled: true, allowRemote: true })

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
    const ok = await fallbackSvc.exec(
      { argv: ['whoami'] },
      { deviceId: 'self', role: 'root', isRemote: false },
    )
    expect(ok.backend).toBe('sudo-n')
    expect(ok.stdout).toBe('from-sudo-n')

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
    saveSudoPolicyToFile(policyPath, { enabled: true, allowRemote: true })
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

    // 1. 通过真实 starhive-sudo CLI 远程调用（root 节点放行）
    const remoteOut = await execFileAsync(
      cliBin,
      ['exec', '--node', 'edge-box', '--', 'echo', 'hi'],
      { env: baseEnv },
    )
    expect(remoteOut.stdout).toBe('remote-ok\n')
    expect(remoteCalls).toHaveLength(1)
    expect(remoteCalls[0]?.deviceId).toBe('dev-edge')
    expect(remoteCalls[0]?.op).toBe('sudo.exec')

    // 2. Subtask 会话禁止本机与远程 sudo.exec / sudo.audit，以及远端 sudo.status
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

    // 3. Untrusted 节点禁止远程 sudo.exec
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
    expect(subtaskPatch?.env.STARHIVE_SUDO_BRIDGE_TOKEN).toBeUndefined()
    expect(subtaskPatch?.extraPathDirs).toBeUndefined()

    const readonlyPatch = await resolvePatch({
      ...baseMeta,
      chatId: 'chat-readonly',
      kind: 'task',
      workspace: {
        mode: 'inplace',
        rootPath: '/tmp/project',
        vcsKind: 'non-git',
        readonly: true,
      },
    })
    expect(readonlyPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBeUndefined()
    expect(readonlyPatch?.env.STARHIVE_SUDO_BRIDGE_TOKEN).toBeUndefined()
    expect(readonlyPatch?.extraPathDirs).toBeUndefined()

    const untrustedPatch = await resolvePatch({
      ...baseMeta,
      chatId: 'chat-untrusted',
      kind: 'task',
      sourceTrust: 'untrusted',
      workspace: {
        mode: 'inplace',
        rootPath: '/tmp/project',
        vcsKind: 'non-git',
        readonly: false,
      },
    })
    expect(untrustedPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBeUndefined()
    expect(untrustedPatch?.env.STARHIVE_SUDO_BRIDGE_TOKEN).toBeUndefined()
    expect(untrustedPatch?.extraPathDirs).toBeUndefined()

    const taintedPatch = await resolvePatch({
      ...baseMeta,
      chatId: 'chat-tainted',
      kind: 'task',
      taintSources: ['webhook:github'],
      workspace: {
        mode: 'inplace',
        rootPath: '/tmp/project',
        vcsKind: 'non-git',
        readonly: false,
      },
    })
    expect(taintedPatch?.env.STARHIVE_SUDO_BRIDGE_SOCKET).toBeUndefined()
    expect(taintedPatch?.env.STARHIVE_SUDO_BRIDGE_TOKEN).toBeUndefined()
    expect(taintedPatch?.extraPathDirs).toBeUndefined()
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

  it('renders sudod templates and supports dryRun setup', () => {
    const unit = renderSudodSystemdUnit({
      nodePath: '/usr/bin/node',
      entryPath: '/opt/starhive/main.mjs',
      socketPath: '/run/starhive-sudod/sudod.sock',
      allowedUid: 1000,
      allowedGid: 1000,
    })
    expect(unit).toContain('ExecStart=/usr/bin/node /opt/starhive/main.mjs sudod')
    expect(unit).toContain('--uid 1000 --gid 1000')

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
    const dry = runSudoSetup({
      root,
      entryPath: '/opt/starhive/main.mjs',
      dryRun: true,
      localOnly: true,
    })
    expect(dry.dryRun).toBe(true)
    expect(dry.backend).toBe('sudod')
    expect(dry.actions.length).toBeGreaterThan(0)
  })
})
