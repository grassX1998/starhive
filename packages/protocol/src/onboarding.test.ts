import { describe, expect, it } from 'vitest'

import { sshTargetInputSchema } from './onboarding.js'

describe('sshTargetInputSchema', () => {
  it.each([
    { host: 'localhost', username: 'root' },
    { host: 'home-nas', username: 'ubuntu' },
    { host: 'node-01.tailnet.ts.net', username: 'deploy_user.1-prod' },
    { host: '192.168.1.50', username: '_svc-user' },
    { host: '100.64.0.15', username: 'admin' },
    { host: '::1', username: 'root' },
    { host: '2001:db8::1', username: 'ops' },
    { host: '::ffff:192.0.2.1', username: 'root' },
    { host: '2001:0db8:85a3:0000:0000:8a2e:0370:7334', username: 'root' },
  ])('accepts valid SSH target host=$host username=$username', input => {
    expect(sshTargetInputSchema.safeParse(input).success).toBe(true)
  })

  it.each([
    '-oProxyCommand=sh -c id',
    '-Jjump',
    '--help',
    'root user',
    'root\nid',
    'root\tid',
    'root@host',
    'root;id',
    'root:22',
  ])('rejects unsafe SSH username: %j', username => {
    const res = sshTargetInputSchema.safeParse({ host: '192.168.1.50', username })
    expect(res.success).toBe(false)
  })

  it.each([
    '-oProxyCommand=sh -c id',
    '-Jjump',
    '--version',
    '[::1]',
    '[2001:db8::1]',
    'host name',
    'host\nid',
    'host\tid',
    'user@host',
    'host;id',
    '999.999.999.999',
    '-bad.example.com',
    'bad-.example.com',
    'a..b.example.com',
    '2001::db8::1',
    ':::',
    'fe80::1%eth0',
  ])('rejects unsafe or invalid SSH host: %j', host => {
    const res = sshTargetInputSchema.safeParse({ host, username: 'root' })
    expect(res.success).toBe(false)
  })
})
