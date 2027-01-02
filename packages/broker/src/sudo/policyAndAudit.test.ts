import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

  it('blocks attached short flags, deniedFlags bundles & malformed short tokens in custom remoteRules', () => {
    const root = makeTempRoot()
    const allowedDir = join(root, 'allowed')
    mkdirSync(allowedDir, { recursive: true })

    const makeCustomPolicy = (rules: NonNullable<SudoPolicy['remoteRules']>): SudoPolicy => ({
      enabled: true,
      allowRemote: true,
      remoteProfile: 'custom',
      remoteRules: rules,
    })

    const openPathsPolicy = makeCustomPolicy([{ command: 'tar', allowPaths: true }])
    for (const argv of [
      ['tar', '-C/etc', '-cf', '-', 'passwd'],
      ['tar', '-D/var/log', '-cf', '-', 'syslog'],
      ['tar', '-Hroot@host', '-cf', '-', 'a'],
      ['tar', '-Mfoo', '-cf', '-', 'a'],
      ['tar', '-xC/etc', 'passwd'],
    ]) {
      expect(
        evaluateSudoPolicy(openPathsPolicy, { argv }, true, root, undefined, [], 'linux').allowed,
        argv.join(' '),
      ).toBe(false)
    }

    const deniedShortPolicy = makeCustomPolicy([
      { command: 'grep', allowPaths: true, deniedFlags: ['-f'] },
    ])
    for (const argv of [
      ['grep', '-f/etc/shadow', 'root'],
      ['grep', '-xf/etc/shadow', 'root'],
      ['grep', '-lf', 'root'],
    ]) {
      expect(
        evaluateSudoPolicy(deniedShortPolicy, { argv }, true, root, undefined, [], 'linux').allowed,
        argv.join(' '),
      ).toBe(false)
    }

    const constrainedPolicy = makeCustomPolicy([
      { command: 'grep', allowPaths: false },
      { command: 'cat', allowPaths: true, allowedPathPrefixes: [allowedDir] },
      { command: 'echo', allowPaths: true, allowedArgPatterns: ['^[a-z0-9-]+$'] },
    ])
    for (const argv of [
      ['grep', '-f/etc/shadow', 'root'],
      ['grep', '-xf/etc/shadow', 'root'],
      ['grep', '-f../etc/shadow', 'root'],
      ['grep', '-f~/secret', 'root'],
      ['cat', '-file=/etc/shadow'],
      ['cat', '-/'],
      ['echo', '-n123'],
    ]) {
      expect(
        evaluateSudoPolicy(constrainedPolicy, { argv }, true, root, undefined, [], 'linux').allowed,
        argv.join(' '),
      ).toBe(false)
    }

    // 同时配置 allowedFlags 与 deniedFlags 时，deniedFlags 优先拦截短参数组合
    const precedencePolicy = makeCustomPolicy([
      { command: 'ls', allowedFlags: ['-l', '-a', '-f'], deniedFlags: ['-f'] },
    ])
    expect(
      evaluateSudoPolicy(precedencePolicy, { argv: ['ls', '-lf'] }, true, root, undefined, [], 'linux').allowed,
    ).toBe(false)
    expect(
      evaluateSudoPolicy(precedencePolicy, { argv: ['ls', '-la'] }, true, root, undefined, [], 'linux').allowed,
    ).toBe(true)
  })

  it('blocks symlink, dangling symlink & prefix-boundary escapes in allowedPathPrefixes', () => {
    const root = makeTempRoot()
    const allowedDir = join(root, 'allowed')
    const siblingDir = join(root, 'allowed2')
    const outsideDir = join(root, 'outside')
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(siblingDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const okFile = join(allowedDir, 'ok.log')
    const siblingFile = join(siblingDir, 'sibling.log')
    const secretFile = join(outsideDir, 'secret.txt')
    writeFileSync(okFile, 'ok\n')
    writeFileSync(siblingFile, 'sibling\n')
    writeFileSync(secretFile, 'secret\n')

    const leakFile = join(allowedDir, 'leak-file')
    const leakDir = join(allowedDir, 'leak-dir')
    const danglingFile = join(allowedDir, 'dangling-file')
    const danglingDir = join(allowedDir, 'dangling-dir')
    symlinkSync(secretFile, leakFile)
    symlinkSync(outsideDir, leakDir)
    symlinkSync(join(outsideDir, 'nonexistent.txt'), danglingFile)
    symlinkSync(join(outsideDir, 'nonexistent-dir'), danglingDir)

    const prefixPolicy: SudoPolicy = {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'custom',
      remoteRules: [{ command: 'cat', allowPaths: true, allowedPathPrefixes: [allowedDir] }],
    }

    for (const safeTarget of [okFile, join(allowedDir, 'sub', 'future.log')]) {
      expect(
        evaluateSudoPolicy(prefixPolicy, { argv: ['cat', safeTarget] }, true, root, undefined, [], 'linux').allowed,
        safeTarget,
      ).toBe(true)
    }

    for (const blockedTarget of [
      leakFile,
      join(leakDir, 'secret.txt'),
      danglingFile,
      join(danglingDir, 'child.txt'),
      join(allowedDir, '..', 'outside', 'secret.txt'),
      siblingFile,
      '~/secret.txt',
      '$HOME/secret.txt',
      '${HOME}/secret.txt',
    ]) {
      expect(
        evaluateSudoPolicy(prefixPolicy, { argv: ['cat', blockedTarget] }, true, root, undefined, [], 'linux').allowed,
        blockedTarget,
      ).toBe(false)
    }

    // 根路径 `/` 前缀不因 `//` 失真
    const rootPrefixPolicy: SudoPolicy = {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'custom',
      remoteRules: [{ command: 'cat', allowPaths: true, allowedPathPrefixes: ['/'] }],
    }
    expect(
      evaluateSudoPolicy(rootPrefixPolicy, { argv: ['cat', okFile] }, true, root, undefined, [], 'linux').allowed,
    ).toBe(true)
  })

  it('enforces custom cwd prefix guard, blocks bare/attached symlink escapes & preserves valid short bundles', () => {
    const root = makeTempRoot()
    const allowedDir = join(root, 'allowed')
    const outsideDir = join(root, 'outside')
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(allowedDir, 'ok.log'), 'ERROR line\n')
    writeFileSync(join(outsideDir, 'secret.txt'), 'root:x:0:0\n')

    symlinkSync(join(outsideDir, 'secret.txt'), join(allowedDir, 'leak'))
    symlinkSync(join(outsideDir, 'secret.txt'), join(allowedDir, 'escape'))
    symlinkSync(join(outsideDir, 'future.txt'), join(allowedDir, 'dangling'))
    symlinkSync(outsideDir, join(allowedDir, 'dir-link'))
    symlinkSync(join(outsideDir, 'future-dir'), join(allowedDir, 'dangling-dir'))

    // allowCustomCwd=true 但未开启 allowPaths 时必须拒绝 cwd 绕过
    const noPathsCwdPolicy: SudoPolicy = {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'custom',
      remoteRules: [{ command: 'cat', allowCustomCwd: true }],
    }
    const noPathsRes = evaluateSudoPolicy(
      noPathsCwdPolicy,
      { argv: ['cat', 'shadow'], cwd: '/etc' },
      true,
      root,
      undefined,
      [],
      'linux',
    )
    expect(noPathsRes.allowed).toBe(false)
    expect(noPathsRes.denialCode).toBe('REMOTE_CUSTOM_CWD_FORBIDDEN')

    const cwdPrefixPolicy: SudoPolicy = {
      enabled: true,
      allowRemote: true,
      remoteProfile: 'custom',
      remoteRules: [
        { command: 'cat', allowPaths: true, allowCustomCwd: true, allowedPathPrefixes: [allowedDir] },
        { command: 'grep', allowPaths: true, allowCustomCwd: true, allowedPathPrefixes: [allowedDir] },
        { command: 'ls', allowPaths: true, allowCustomCwd: true, allowedPathPrefixes: [allowedDir] },
      ],
    }

    for (const badCwd of [
      outsideDir,
      'relative-dir',
      join(allowedDir, 'dir-link'),
      join(allowedDir, 'dangling-dir'),
    ]) {
      const res = evaluateSudoPolicy(
        cwdPrefixPolicy,
        { argv: ['cat', 'ok.log'], cwd: badCwd },
        true,
        root,
        undefined,
        [],
        'linux',
      )
      expect(res.allowed, badCwd).toBe(false)
      expect(res.denialCode, badCwd).toBe('REMOTE_CUSTOM_CWD_FORBIDDEN')
    }

    // 合法 cwd 下的裸名 symlink、悬空 symlink 与纯字母粘连短参数逃逸均被拒绝
    for (const argv of [
      ['cat', 'leak'],
      ['cat', 'dangling'],
      ['grep', '-fescape', 'root'],
      ['grep', '-xfescape', 'root'],
    ]) {
      expect(
        evaluateSudoPolicy(
          cwdPrefixPolicy,
          { argv, cwd: allowedDir },
          true,
          root,
          undefined,
          [],
          'linux',
        ).allowed,
        argv.join(' '),
      ).toBe(false)
    }

    // 合法裸文件、非文件模式串与纯字母短参数组合继续放行
    for (const req of [
      { argv: ['cat', 'ok.log'], cwd: allowedDir },
      { argv: ['grep', 'ERROR', 'ok.log'], cwd: allowedDir },
      { argv: ['ls', '-la', allowedDir] },
      { argv: ['ls', '-la'], cwd: allowedDir },
    ] satisfies SudoExecRequest[]) {
      expect(
        evaluateSudoPolicy(cwdPrefixPolicy, req, true, root, undefined, [], 'linux').allowed,
        req.argv?.join(' '),
      ).toBe(true)
    }

    // 预设规则短参数组合回归
    for (const argv of [
      ['ss', '-tulnp'],
      ['ps', '-ef'],
      ['systemctl', '-al', 'status', 'nginx'],
    ]) {
      expect(
        evaluateSudoPolicy(readonlyDiagPolicy, { argv }, true, root, undefined, [], 'linux').allowed,
        argv.join(' '),
      ).toBe(true)
    }
  })
})
