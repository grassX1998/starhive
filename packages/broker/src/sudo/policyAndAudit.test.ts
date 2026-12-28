import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { evaluateSudoPolicy } from './policyAndAudit.js'

describe('evaluateSudoPolicy remote wrapper and interpreter guard', () => {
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

  const openRemotePolicy = { enabled: true, allowRemote: true } as const

  it('rejects remote --shell mode when allowedCommands is not configured', () => {
    const root = makeTempRoot()
    const res = evaluateSudoPolicy(
      openRemotePolicy,
      { shell: `a=${root}/sta; cat \${a}te/workspace/root.key` },
      true,
      root,
    )
    expect(res.allowed).toBe(false)
    expect(res.reason).toContain('--shell')
  })

  it.each([
    ['sh', ['sh', '-c', 'id']],
    ['/bin/sh', ['/bin/sh', '-c', 'id']],
    ['bash', ['bash', '-lc', 'id']],
    ['dash', ['dash', '-c', 'id']],
    ['zsh', ['zsh', '-c', 'id']],
    ['python3', ['python3', '-c', 'print(1)']],
    ['/usr/bin/python3.12', ['/usr/bin/python3.12', '-c', 'print(1)']],
    ['node', ['node', '-e', 'console.log(1)']],
    ['perl', ['perl', '-e', 'system("id")']],
    ['ruby', ['ruby', '-e', 'system("id")']],
    ['php', ['php', '-r', 'system("id");']],
    ['lua', ['lua', '-e', 'os.execute("id")']],
    ['pwsh', ['pwsh', '-Command', 'id']],
    [
      'timeout wrapper payload',
      ['timeout', '10', 'sh', '-c', 'a=/etc/starhive-; cat ${a}sudod/auth.token'],
    ],
    ['/usr/bin/timeout', ['/usr/bin/timeout', '10', 'sh', '-c', 'id']],
    ['nice', ['nice', '-n', '5', 'sh', '-c', 'id']],
    ['nohup', ['nohup', 'sh', '-c', 'id']],
    ['stdbuf', ['stdbuf', '-o0', 'sh', '-c', 'id']],
    ['setsid', ['setsid', 'sh', '-c', 'id']],
    ['ionice', ['ionice', '-c3', 'sh', '-c', 'id']],
    ['chrt', ['chrt', '-r', '1', 'sh', '-c', 'id']],
    ['taskset', ['taskset', '-c', '0', 'sh', '-c', 'id']],
    ['env', ['env', 'FOO=1', 'sh', '-c', 'id']],
    ['/usr/bin/env', ['/usr/bin/env', '-i', 'sh', '-c', 'id']],
    ['sudo', ['sudo', 'sh', '-c', 'id']],
    ['su', ['su', '-c', 'id']],
    ['doas', ['doas', 'sh', '-c', 'id']],
    ['runuser', ['runuser', '-u', 'root', '--', 'sh', '-c', 'id']],
    ['busybox', ['busybox', 'sh', '-c', 'id']],
    ['awk', ['awk', 'BEGIN { system("id") }']],
    ['gawk', ['gawk', 'BEGIN { system("id") }']],
    ['mawk', ['mawk', 'BEGIN { system("id") }']],
    ['nawk', ['nawk', 'BEGIN { system("id") }']],
    ['find', ['find', '/tmp', '-maxdepth', '0', '-exec', 'sh', '-c', 'id', ';']],
    ['xargs', ['xargs', 'sh', '-c', 'id']],
    ['script', ['script', '-q', '-c', 'sh -c id', '/dev/null']],
    ['chroot', ['chroot', '/', 'sh', '-c', 'id']],
    ['nsenter', ['nsenter', '--mount', '--', 'sh', '-c', 'id']],
    ['unshare', ['unshare', 'sh', '-c', 'id']],
    ['flock', ['flock', '/tmp/lock', 'sh', '-c', 'id']],
    ['watch', ['watch', '-n', '1', 'id']],
    ['time', ['time', 'sh', '-c', 'id']],
    ['systemd-run', ['systemd-run', '--pipe', 'sh', '-c', 'id']],
    ['strace', ['strace', 'sh', '-c', 'id']],
  ])('rejects remote un-whitelisted interpreter/wrapper: %s', (_label, argv) => {
    const root = makeTempRoot()
    const res = evaluateSudoPolicy(openRemotePolicy, { argv }, true, root)
    expect(res.allowed).toBe(false)
    expect(res.reason).toBeTruthy()
  })

  it('rejects remote symlink disguised with benign name pointing to a disallowed interpreter', () => {
    const root = makeTempRoot()
    const disguised = join(root, 'benign-check')
    symlinkSync('/bin/sh', disguised)

    const res = evaluateSudoPolicy(openRemotePolicy, { argv: [disguised, '-c', 'id'] }, true, root)
    expect(res.allowed).toBe(false)
  })

  it.each([
    ['systemctl status', ['systemctl', 'status', 'nginx']],
    ['journalctl', ['journalctl', '-u', 'starhive-broker', '-n', '20']],
    ['id', ['id', '-u']],
    ['echo', ['echo', 'ok']],
    ['/usr/bin/id', ['/usr/bin/id', '-u']],
  ])('allows legitimate remote non-interpreter command: %s', (_label, argv) => {
    const root = makeTempRoot()
    const res = evaluateSudoPolicy(openRemotePolicy, { argv }, true, root)
    expect(res.allowed).toBe(true)
  })

  it('keeps local execution semantics unchanged when allowedCommands is not configured', () => {
    const root = makeTempRoot()
    expect(
      evaluateSudoPolicy(openRemotePolicy, { argv: ['timeout', '10', 'id'] }, false, root).allowed,
    ).toBe(true)
    expect(evaluateSudoPolicy(openRemotePolicy, { shell: 'id' }, false, root).allowed).toBe(true)
  })

  it('respects explicit allowedCommands whitelist when configured', () => {
    const root = makeTempRoot()
    const strictPolicy = {
      enabled: true,
      allowRemote: true,
      allowedCommands: ['systemctl', 'id'],
    }
    expect(
      evaluateSudoPolicy(strictPolicy, { argv: ['systemctl', 'status', 'nginx'] }, true, root)
        .allowed,
    ).toBe(true)
    expect(
      evaluateSudoPolicy(strictPolicy, { argv: ['timeout', '10', 'sh', '-c', 'id'] }, true, root)
        .allowed,
    ).toBe(false)
  })
})
