import { describe, expect, it } from 'vitest'

import { scanFileContent } from './check-privacy.mjs'

describe('scripts/check-privacy.mjs', () => {
  it('flags forbidden sensitive files', () => {
    expect(scanFileContent({ filePath: '.env', content: '' }).map(f => f.rule)).toContain('sensitive-file-env')
    expect(scanFileContent({ filePath: 'certs/ca.key', content: '' }).map(f => f.rule)).toContain('sensitive-file-key')
    expect(scanFileContent({ filePath: '.ssh/id_ed25519', content: '' }).map(f => f.rule)).toContain(
      'sensitive-file-ssh',
    )
    expect(scanFileContent({ filePath: '.env.example', content: 'PORT=8443\n' })).toEqual([])
  })

  it('blocks self-hosted runners in GitHub workflows', () => {
    const findings = scanFileContent({
      filePath: '.github/workflows/ci.yml',
      content: 'jobs:\n  ci:\n    runs-on: [self-hosted, linux]\n',
    })
    expect(findings.map(f => f.rule)).toEqual(['workflow-self-hosted-runner'])
  })

  it('flags real private key PEM bodies while allowing test stubs', () => {
    const realLike = scanFileContent({
      filePath: 'packages/gateway/src/foo.ts',
      content: [
        'const key = `-----BEGIN PRIVATE KEY-----', // privacy-allow
        'MC4CAQAwBQYDK2VwBCIEIH7pQ1w8x9y2z3a4b5c6d7e8f9g0h1i2',
        '-----END PRIVATE KEY-----`',
      ].join('\n'),
    })
    expect(realLike.map(f => f.rule)).toContain('secret-private-key-pem')

    const testStub = scanFileContent({
      filePath: 'packages/gateway/src/foo.test.ts',
      content: "const pem = '-----BEGIN PRIVATE KEY-----\\nTEST\\n-----END PRIVATE KEY-----'\n",
    })
    expect(testStub).toEqual([])
  })

  it('flags non-standard private or public IPv4 addresses while allowing RFC 5737 & CGNAT', () => {
    const bad = scanFileContent({
      filePath: 'docs/guide.md',
      content: 'connect to https://10.99.88.77:8443 or 45.33.32.156\n',
    })
    expect(bad.map(f => f.rule)).toEqual(['non-standard-ipv4', 'non-standard-ipv4'])

    const good = scanFileContent({
      filePath: 'docs/guide.md',
      content: [
        'hub: https://192.0.2.10:8443',
        'relay: 203.0.113.10 and 198.51.100.20',
        'tailnet: https://100.64.0.3:8443',
        'local: 127.0.0.1 and 192.168.50.0/24',
        'oid: 1.3.6.1.5.5.7.3.1',
      ].join('\n'),
    })
    expect(good).toEqual([])
  })

  it('flags non-generic home paths and personal emails', () => {
    const bad = scanFileContent({
      filePath: 'packages/web/src/sample.test.ts',
      content: [
        "const cwd = '/home/johndoe/projects/secret-app'",
        "const email = 'johndoe@outlook.com'",
      ].join('\n'),
    })
    expect(bad.map(f => f.rule)).toEqual(['personal-home-path', 'personal-email'])

    const good = scanFileContent({
      filePath: 'packages/web/src/sample.test.ts',
      content: [
        "const cwd = '/home/alice/projects/demo'",
        "const email = 'alice@example.com'",
        "const noreply = '12345+alice@users.noreply.github.com'",
      ].join('\n'),
    })
    expect(good).toEqual([])
  })

  it('supports custom denylist and inline privacy-allow override', () => {
    const bad = scanFileContent({
      filePath: 'docs/notes.md',
      content: 'deploy to my-corp-host\n',
      denylist: ['my-corp-host'],
    })
    expect(bad.map(f => f.rule)).toEqual(['custom-denylist'])

    const allowed = scanFileContent({
      filePath: 'docs/notes.md',
      content: 'deploy to my-corp-host // privacy-allow\n',
      denylist: ['my-corp-host'],
    })
    expect(allowed).toEqual([])
  })
})
