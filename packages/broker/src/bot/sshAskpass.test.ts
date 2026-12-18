import { EventEmitter } from 'node:events'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}))

import { execSshWithAskpass } from './sshAskpass.js'

function createFakeChild(exitCode = 0): EventEmitter & {
  stdout: EventEmitter
  stderr: EventEmitter
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }
  kill: ReturnType<typeof vi.fn>
} {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write: vi.fn(), end: vi.fn() },
    kill: vi.fn(),
  })
  queueMicrotask(() => {
    child.emit('close', exitCode)
  })
  return child
}

describe('execSshWithAskpass option-injection hardening', () => {
  beforeEach(() => {
    spawnMock.mockReset()
  })

  it.each([
    { host: '192.168.1.50', port: 22, username: 'root' },
    { host: 'home-nas.tailnet.ts.net', port: 2222, username: 'deploy_1' },
    { host: '2001:db8::1', port: 22, username: 'ops' },
  ])('places "--" option terminator immediately before $username@$host', async target => {
    spawnMock.mockImplementation(() => createFakeChild(0))

    const res = await execSshWithAskpass({
      target,
      remoteCommand: 'echo ok',
    })

    expect(res.exitCode).toBe(0)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [bin, args] = spawnMock.mock.calls[0] as [string, string[]]
    expect(bin).toBe('ssh')
    const terminatorIdx = args.indexOf('--')
    expect(terminatorIdx).toBeGreaterThan(-1)
    expect(args.slice(terminatorIdx)).toEqual(['--', `${target.username}@${target.host}`, 'echo ok'])
  })

  it.each([
    { host: '192.168.1.50', port: 22, username: "-oProxyCommand=sh -c 'id'" },
    { host: '-oProxyCommand=id', port: 22, username: 'root' },
    { host: '[::1]', port: 22, username: 'root' },
    { host: '192.168.1.50\nid', port: 22, username: 'root' },
    { host: '192.168.1.50', port: 22, username: 'root extra' },
  ])('rejects malicious target at execution layer before spawning ssh: %j', async target => {
    await expect(
      execSshWithAskpass({
        target,
        remoteCommand: 'echo ok',
      }),
    ).rejects.toThrow()
    expect(spawnMock).not.toHaveBeenCalled()
  })
})
