import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface TestPki {
  dir: string
  caPath: string
  caPem: string
  serverKeyPem: string
  serverCertPem: string
  wrongCaPath: string
  wrongCaPem: string
  dispose(): void
}

function openssl(dir: string, args: string[]): void {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
}

function createCa(dir: string, prefix: string): { key: string; cert: string; pem: string } {
  const key = `${prefix}-key.pem`
  const cert = `${prefix}.pem`
  openssl(dir, [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-sha256',
    '-nodes',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
    '-subj',
    `/CN=${prefix}`,
  ])
  return { key, cert, pem: readFileSync(join(dir, cert), 'utf8') }
}

/**
 * 测试用私有 CA + 服务器证书（SAN: 127.0.0.1/localhost）。
 * 依赖系统 openssl（网关生产也依赖）；测试结束调用 dispose() 清理。
 */
export function createTestPki(prefix = 'starhive-broker-tls-'): TestPki {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const ca = createCa(dir, 'starhive-test-ca')
  const wrong = createCa(dir, 'starhive-wrong-ca')

  openssl(dir, [
    'req',
    '-newkey',
    'rsa:2048',
    '-sha256',
    '-nodes',
    '-keyout',
    'server-key.pem',
    '-out',
    'server.csr',
    '-subj',
    '/CN=127.0.0.1',
  ])
  writeFileSync(
    join(dir, 'server-ext.cnf'),
    'subjectAltName=IP:127.0.0.1,DNS:localhost\n',
    'utf8',
  )
  openssl(dir, [
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    ca.cert,
    '-CAkey',
    ca.key,
    '-CAcreateserial',
    '-out',
    'server.pem',
    '-days',
    '1',
    '-sha256',
    '-extfile',
    'server-ext.cnf',
  ])

  return {
    dir,
    caPath: join(dir, ca.cert),
    caPem: ca.pem,
    serverKeyPem: readFileSync(join(dir, 'server-key.pem'), 'utf8'),
    serverCertPem: readFileSync(join(dir, 'server.pem'), 'utf8'),
    wrongCaPath: join(dir, wrong.cert),
    wrongCaPem: wrong.pem,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  }
}
