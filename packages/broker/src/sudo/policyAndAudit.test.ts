import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sudoPolicySchema, type SudoExecRequest, type SudoPolicy } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_SUDO_POLICY,
  evaluateSudoPolicy,
  summarizeSudoPolicy,
} from './policyAndAudit.js'

describe('evaluateSudoPolicy default-deny, structured remote whitelist & bypass PoC guard', () => {
  const dirs: string[] = []

  const makeTempRoot = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-sudo-policy-test-'))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  const legacyOpenRemotePolicy: SudoPolicy = { enabled: true, allowRemote: true }
  const readonlyDiagPolicy: SudoPolicy = {
    enabled: true,
    allowRemote: true,
    remoteProfile: 'readonly-diag',
  }
  const serviceOpsPolicy: SudoPolicy = {
    enabled: true,
    allowRemote: true,
    remoteProfile: 'service-ops',
    remoteAllowedServices: ['tailscaled.service', 'nginx'],
  }

  it('defaults allowRemote to false in both schema and DEFAULT_SUDO_POLICY', () => {
    expect(DEFAULT_SUDO_POLICY.enabled).toBe(false)
    expect(DEFAULT_SUDO_POLICY.allowRemote).toBe(false)
    expect(DEFAULT_SUDO_POLICY.remoteProfile).toBe('none')

    const parsed = sudoPolicySchema.parse({})
    expect(parsed.enabled).toBe(false)
    expect(parsed.allowRemote).toBe(false)
  })

  it('fails closed for legacy allowRemote=true nodes without remoteProfile/remoteRules and returns exact setup command', () => {
    const root = makeTempRoot()
    const res = evaluateSudoPolicy(legacyOpenRemotePolicy, { argv: ['id', '-u'] }, true, root)
    expect(res.allowed).toBe(false)
    expect(res.denialCode).toBe('REMOTE_WHITELIST_REQUIRED')
    expect(res.reason).toContain('sudo setup --allow-remote --remote-profile readonly-diag')

    // 存量仅配粗放 allowedCommands（无结构化 remoteProfile/remoteRules）同样 Fail-Closed，防止 systemctl edit 逃逸
    const legacyCmdOnly: SudoPolicy = {
      enabled: true,
      allowRemote: true,
      allowedCommands: ['systemctl', 'id'],
    }
    const resLegacyCmd = evaluateSudoPolicy(
      legacyCmdOnly,
      { argv: ['systemctl', 'edit', 'nginx'] },
      true,
      root,
    )
    expect(resLegacyCmd.allowed).toBe(false)
    expect(resLegacyCmd.denialCode).toBe('REMOTE_WHITELIST_REQUIRED')

    const summary = summarizeSudoPolicy(legacyOpenRemotePolicy)
    expect(summary.legacyUnrestrictedRemoteBlocked).toBe(true)
    expect(summary.remoteProfile).toBe('none')
  })

  it.each([
    ['systemctl status nginx', ['systemctl', 'status', 'nginx']],
    ['systemctl --no-pager is-active', ['systemctl', '--no-pager', 'is-active', 'starhive-broker.service']],
    ['journalctl -u -n', ['journalctl', '-u', 'starhive-broker', '-n', '20', '--no-pager', '-o', 'short']],
    ['tailscale status --json', ['tailscale', 'status', '--json']],
    ['launchctl list', ['launchctl', 'list']],
    ['id -u', ['id', '-u']],
    ['/usr/bin/id -u', ['/usr/bin/id', '-u']],
    ['uname -a', ['uname', '-a']],
    ['uptime -p', ['uptime', '-p']],
    ['free -h', ['free', '-h']],
    ['df -h /', ['df', '-h', '/']],
    ['ss -tulnp', ['ss', '-tulnp']],
    ['ip addr', ['ip', 'addr']],
    ['ip link', ['ip', 'link']],
    ['ip route', ['ip', 'route']],
    ['ip -br addr show', ['ip', '-br', 'addr', 'show']],
    ['ip -br addr show dev eth0', ['ip', '-br', 'addr', 'show', 'dev', 'eth0']],
    ['ip -4 -o addr show dev eth0 scope global up', ['ip', '-4', '-o', 'addr', 'show', 'dev', 'eth0', 'scope', 'global', 'up']],
    ['ip addr show eth0', ['ip', 'addr', 'show', 'eth0']],
    ['ip -j route list', ['ip', '-j', 'route', 'list']],
    ['ip route show table 52 dev tailscale0', ['ip', 'route', 'show', 'table', '52', 'dev', 'tailscale0']],
    ['ip route show default', ['ip', 'route', 'show', 'default']],
    ['ip route list to 10.0.0.0/8 proto kernel', ['ip', 'route', 'list', 'to', '10.0.0.0/8', 'proto', 'kernel']],
    ['ip link show tailscale0', ['ip', 'link', 'show', 'tailscale0']],
    ['ip link show tailscale0 up', ['ip', 'link', 'show', 'tailscale0', 'up']],
    ['ip -s link show dev tailscale0', ['ip', '-s', 'link', 'show', 'dev', 'tailscale0']],
    ['ip -d link list type bridge up', ['ip', '-d', 'link', 'list', 'type', 'bridge', 'up']],
    ['ps aux', ['ps', 'aux']],
  ])('readonly-diag allows safe diagnostic command: %s', (_label, argv) => {
    const root = makeTempRoot()
    const res = evaluateSudoPolicy(readonlyDiagPolicy, { argv }, true, root)
    expect(res.allowed).toBe(true)
    expect(res.matchedRule).toMatch(/^readonly-diag:/)
  })

  it.each<readonly [string, string[]]>([
    ['ip link set down', ['ip', 'link', 'set', 'tailscale0', 'down']],
    ['ip link se prefix abbrev', ['ip', 'link', 'se', 'tailscale0', 'down']],
    ['ip link del', ['ip', 'link', 'del', 'tailscale0']],
    ['ip link delete', ['ip', 'link', 'delete', 'wg0']],
    ['ip link add', ['ip', 'link', 'add', 'dummy0', 'type', 'dummy']],
    ['ip addr flush', ['ip', 'addr', 'flush', 'dev', 'eth0']],
    ['ip addr f prefix abbrev', ['ip', 'addr', 'f', 'dev', 'eth0']],
    ['ip addr add without slash', ['ip', 'addr', 'add', '10.0.0.1', 'dev', 'eth0']],
    ['ip addr del without slash', ['ip', 'addr', 'del', '10.0.0.1', 'dev', 'eth0']],
    ['ip route del default', ['ip', 'route', 'del', 'default']],
    ['ip route replace default', ['ip', 'route', 'replace', 'default', 'via', '192.0.2.1']],
    ['ip route add default', ['ip', 'route', 'add', 'default', 'via', '192.0.2.1']],
    ['ip route flush table main', ['ip', 'route', 'flush', 'table', 'main']],
    ['ip short link alias set', ['ip', '-4', 'l', 'set', 'tailscale0', 'down']],
    ['ip short addr alias flush', ['ip', '-j', 'a', 'flush', 'dev', 'eth0']],
    ['ip short route alias del', ['ip', '-6', 'r', 'del', 'default']],
    ['ip addr bare dev without action', ['ip', 'addr', 'dev', 'eth0']],
    ['ip addr show missing dev value', ['ip', 'addr', 'show', 'dev']],
    ['ip addr show duplicate dev', ['ip', 'addr', 'show', 'dev', 'eth0', 'dev', 'eth1']],
    ['ip link show extra positional', ['ip', 'link', 'show', 'eth0', 'extra']],
    ['ip link show dev with extra positional', ['ip', 'link', 'show', 'dev', 'eth0', 'extra']],
    ['ip link show reserved verb as dev', ['ip', 'link', 'show', 'set']],
    ['ip route list unknown positional', ['ip', 'route', 'list', 'unknown']],
    ['ip link show trailing flag', ['ip', 'link', 'show', '-netns', 'foo']],
    ['ip batch flag', ['ip', '-b', '/tmp/batch']],
  ])('readonly-diag and service-ops block mutating or malformed ip command: %s', (_label, argv) => {
    const root = makeTempRoot()
    for (const policy of [readonlyDiagPolicy, serviceOpsPolicy]) {
      const res = evaluateSudoPolicy(policy, { argv }, true, root)
      expect(res.allowed).toBe(false)
      expect(res.denialCode).toBe('REMOTE_RULE_NO_MATCH')
    }
  })

  it.each<readonly [string, SudoExecRequest, string]>([
    ['remote --shell', { shell: 'id' }, 'REMOTE_SHELL_FORBIDDEN'],
    ['systemctl edit escape', { argv: ['systemctl', 'edit', 'nginx'] }, 'REMOTE_RULE_NO_MATCH'],
    ['systemctl set-property escape', { argv: ['systemctl', 'set-property', 'nginx', 'MemoryMax=1G'] }, 'REMOTE_RULE_NO_MATCH'],
    ['systemctl link escape', { argv: ['systemctl', 'link', '/tmp/evil.service'] }, 'REMOTE_RULE_NO_MATCH'],
    ['systemctl --root=/ escape', { argv: ['systemctl', '--root=/', 'status', 'nginx'] }, 'REMOTE_RULE_NO_MATCH'],
    ['journalctl --file= escape', { argv: ['journalctl', '--file=/etc/starhive-sudod/auth.token'] }, 'REMOTE_RULE_NO_MATCH'],
    ['journalctl -D escape', { argv: ['journalctl', '-D', '/var/log/starhive-sudod'] }, 'REMOTE_RULE_NO_MATCH'],
    ['journalctl -n out of range', { argv: ['journalctl', '-u', 'nginx', '-n', '9999'] }, 'REMOTE_RULE_NO_MATCH'],
    ['ip addr add mutation', { argv: ['ip', 'addr', 'add', '10.0.0.1/24', 'dev', 'eth0'] }, 'REMOTE_RULE_NO_MATCH'],
    ['tar -C / relative bypass', { argv: ['tar', '-C', '/', '-cf', '-', 'etc/starhive-sudod/sudo-policy.json'] }, 'REMOTE_RULE_NO_MATCH'],
    ['git -C / bypass', { argv: ['git', '-C', '/', 'status'] }, 'REMOTE_RULE_NO_MATCH'],
    ['make -C / bypass', { argv: ['make', '-C', '/', '-f', 'etc/starhive-sudod/sudo-policy.json'] }, 'REMOTE_RULE_NO_MATCH'],
    ['ssh', { argv: ['ssh', 'root@127.0.0.1', 'id'] }, 'REMOTE_RULE_NO_MATCH'],
    ['rsync', { argv: ['rsync', '/etc/starhive-sudod/auth.token', '/tmp/x'] }, 'REMOTE_RULE_NO_MATCH'],
    ['docker', { argv: ['docker', 'ps'] }, 'REMOTE_RULE_NO_MATCH'],
    ['dd', { argv: ['dd', 'if=etc/starhive-sudod/auth.token'] }, 'REMOTE_RULE_NO_MATCH'],
    ['tee', { argv: ['tee', '/etc/sudoers.d/pwn'] }, 'REMOTE_RULE_NO_MATCH'],
    ['cp', { argv: ['cp', '/etc/starhive-sudod/auth.token', '/tmp/x'] }, 'REMOTE_RULE_NO_MATCH'],
    ['chmod', { argv: ['chmod', '777', '/etc/starhive-sudod'] }, 'REMOTE_RULE_NO_MATCH'],
    ['sh -c', { argv: ['sh', '-c', 'id'] }, 'REMOTE_RULE_NO_MATCH'],
    ['python3 -c', { argv: ['python3', '-c', 'print(1)'] }, 'REMOTE_RULE_NO_MATCH'],
    ['timeout wrapper', { argv: ['timeout', '10', 'id'] }, 'REMOTE_RULE_NO_MATCH'],
    ['env wrapper', { argv: ['env', 'id'] }, 'REMOTE_RULE_NO_MATCH'],
    ['remote wildcard glob', { argv: ['systemctl', 'status', 'nginx*'] }, 'REMOTE_GLOB_FORBIDDEN'],
    ['remote custom cwd', { argv: ['id', '-u'], cwd: '/tmp' }, 'REMOTE_CUSTOM_CWD_FORBIDDEN'],
  ])('readonly-diag blocks unsafe or bypass command: %s', (_label, req, expectedCode) => {
    const root = makeTempRoot()
    const res = evaluateSudoPolicy(readonlyDiagPolicy, req, true, root)
    expect(res.allowed).toBe(false)
    expect(res.denialCode).toBe(expectedCode)
  })

  it('enforces service-ops allowed services and hard-blocks starhive-sudod', () => {
    const root = makeTempRoot()
    const okTailscaled = evaluateSudoPolicy(
      serviceOpsPolicy,
      { argv: ['systemctl', 'restart', 'tailscaled.service'] },
      true,
      root,
    )
    expect(okTailscaled.allowed).toBe(true)
    expect(okTailscaled.matchedRule).toBe('service-ops:systemctl:restart')

    const okNginx = evaluateSudoPolicy(
      serviceOpsPolicy,
      { argv: ['systemctl', 'reload', 'nginx.service'] },
      true,
      root,
    )
    expect(okNginx.allowed).toBe(true)

    const blockedOther = evaluateSudoPolicy(
      serviceOpsPolicy,
      { argv: ['systemctl', 'restart', 'sshd.service'] },
      true,
      root,
    )
    expect(blockedOther.allowed).toBe(false)
    expect(blockedOther.denialCode).toBe('REMOTE_SERVICE_FORBIDDEN')

    // 即使有人手改 JSON 把 starhive-sudod 塞进 remoteAllowedServices，运行时仍硬拒绝
    const tamperedPolicy: SudoPolicy = {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'service-ops',
      remoteAllowedServices: ['starhive-sudod.service', 'com.starhive.sudod'],
    }
    expect(
      evaluateSudoPolicy(tamperedPolicy, { argv: ['systemctl', 'stop', 'starhive-sudod.service'] }, true, root).allowed,
    ).toBe(false)
    expect(
      evaluateSudoPolicy(tamperedPolicy, { argv: ['launchctl', 'kickstart', '-k', 'system/com.starhive.sudod'] }, true, root).allowed,
    ).toBe(false)
  })

  it('blocks critical PoC bypasses via multi-base sensitive path guard even under local or custom rules', () => {
    const fakeHome = makeTempRoot()
    const brokerRoot = join(fakeHome, 'custom-broker')
    mkdirSync(join(brokerRoot, 'state'), { recursive: true })

    const localPolicy: SudoPolicy = { enabled: true, allowRemote: false }
    const pocCases: Array<{ name: string; req: Parameters<typeof evaluateSudoPolicy>[1] }> = [
      {
        name: '[CRITICAL-4] tar -C / relative etc/starhive-sudod/sudo-policy.json from /tmp',
        req: { argv: ['tar', '-C', '/', '-cf', '-', 'etc/starhive-sudod/sudo-policy.json'], cwd: '/tmp' },
      },
      {
        name: 'tar attached -C/ relative etc/starhive-sudod/auth.token',
        req: { argv: ['tar', '-C/', '-cf', '-', 'etc/starhive-sudod/auth.token'], cwd: '/tmp' },
      },
      {
        name: 'git -C / targeting etc/starhive-sudod',
        req: { argv: ['git', '-C', '/', 'status', 'etc/starhive-sudod'], cwd: '/tmp' },
      },
      {
        name: 'make -C / targeting etc/starhive-sudod',
        req: { argv: ['make', '-C', '/', '-f', 'etc/starhive-sudod/sudo-policy.json'], cwd: '/tmp' },
      },
      {
        name: 'dd if=etc/starhive-sudod/auth.token relative from /tmp',
        req: { argv: ['dd', 'if=etc/starhive-sudod/auth.token'], cwd: '/tmp' },
      },
      {
        name: 'tar archiving root / (no unconditional root exemption)',
        req: { argv: ['tar', '-cf', '/tmp/root.tar', '/'], cwd: '/tmp' },
      },
      {
        name: 'blindspot A: 10-sudod-auth.conf via absolute path',
        req: { argv: ['cat', join(fakeHome, '.config', 'systemd', 'user', 'starhive-broker.service.d', '10-sudod-auth.conf')] },
      },
      {
        name: 'blindspot A: 10-sudod-auth.conf via tilde',
        req: { argv: ['cat', '~/.config/systemd/user/starhive-broker.service.d/10-sudod-auth.conf'] },
      },
      {
        name: 'blindspot A: macOS broker sudod-auth.token',
        req: { argv: ['cat', '~/.config/starhive-broker2/sudod-auth.token'] },
      },
      {
        name: 'blindspot B: /etc/sudoers direct',
        req: { argv: ['cat', '/etc/sudoers'] },
      },
      {
        name: 'blindspot B: /etc/sudoers.d write',
        req: { argv: ['tee', '/etc/sudoers.d/pwn'] },
      },
      {
        name: 'systemd unit drop-in directory',
        req: { argv: ['cat', '/etc/systemd/system/starhive-sudod.service.d/override.conf'] },
      },
      {
        name: 'macOS broker launchd plist',
        req: { argv: ['cat', '/Library/LaunchDaemons/com.starhive.broker.plist'] },
      },
    ]

    for (const c of pocCases) {
      const res = evaluateSudoPolicy(localPolicy, c.req, false, brokerRoot, fakeHome)
      expect(res.allowed, c.name).toBe(false)
      expect(res.denialCode, c.name).toBe('SENSITIVE_PATH_FORBIDDEN')
    }

    // 确认本机合法 `df -h /` 与非祖先工作目录下的 `ls .` 不会被误杀
    const safeWorkDir = join(brokerRoot, 'safe-work')
    mkdirSync(safeWorkDir, { recursive: true })
    expect(evaluateSudoPolicy(localPolicy, { argv: ['df', '-h', '/'] }, false, brokerRoot, fakeHome).allowed).toBe(true)
    expect(evaluateSudoPolicy(localPolicy, { argv: ['ls', '.'], cwd: safeWorkDir }, false, brokerRoot, fakeHome).allowed).toBe(true)
  })

  it('enforces darwin platform guard blocking generic shell/archive/file tools even in custom remoteRules', () => {
    const root = makeTempRoot()
    const customPolicy: SudoPolicy = {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'custom',
      remoteRules: [
        { command: 'tar', allowPaths: true },
        { command: 'sh' },
        { command: 'cat', allowPaths: true },
        { command: 'echo', allowedArgPatterns: ['^[a-z0-9-]+$'] },
      ],
    }

    for (const argv of [['tar', '-cf', '/tmp/a.tar', '/tmp/b'], ['sh', '-c', 'id'], ['cat', '/etc/hosts']]) {
      const darwinRes = evaluateSudoPolicy(customPolicy, { argv }, true, root, undefined, [], 'darwin')
      expect(darwinRes.allowed, argv.join(' ')).toBe(false)
      expect(darwinRes.denialCode, argv.join(' ')).toBe('REMOTE_PLATFORM_TOOL_FORBIDDEN')
    }

    // 非通用文件/归档工具且命中自定义规则时允许通过
    const okEcho = evaluateSudoPolicy(customPolicy, { argv: ['echo', 'health-ok'] }, true, root, undefined, [], 'darwin')
    expect(okEcho.allowed).toBe(true)

    // 伪装符号链接指向受禁工具在 darwin 上同样拦截
    const disguised = join(root, 'benign-check')
    symlinkSync('/bin/sh', disguised)
    const linkRes = evaluateSudoPolicy(
      { enabled: true, allowRemote: true, remoteProfile: 'custom', remoteRules: [{ command: disguised }] },
      { argv: [disguised, '-c', 'id'] },
      true,
      root,
      undefined,
      [],
      'darwin',
    )
    expect(linkRes.allowed).toBe(false)
  })

  it('keeps local execution semantics unchanged when allowedCommands is not configured', () => {
    const root = makeTempRoot()
    const localOnly: SudoPolicy = { enabled: true, allowRemote: false }
    expect(evaluateSudoPolicy(localOnly, { argv: ['timeout', '10', 'id'] }, false, root).allowed).toBe(true)
    expect(evaluateSudoPolicy(localOnly, { shell: 'id' }, false, root).allowed).toBe(true)
  })
})
