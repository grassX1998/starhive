import { createHash, createHmac, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BROKER_FEATURES, type BrokerRequestFrame } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { dispatchMeshRequest } from '../rpc/meshHandlers.js'
import { BrokerRequestError } from '../rpc/router.js'
import {
  DEFAULT_DSH_COOKIE_TTL_MS,
  computeDshCookieName,
  extractDshBrowserSessionSecret,
  issueDshBrowserCookie,
} from './dshCookieIssuer.js'

function encodeBase64Url(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - (value.length % 4)) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

function makeCredentialsYaml(secretB64Url: string, extraSecret = 'super-secret-api-key-do-not-leak'): string {
  return [
    'version: 1',
    'refs:',
    `  OPENAI_API_KEY: "${extraSecret}"`,
    'records:',
    '  other-plugin/token:',
    '    kind: api-key',
    `    key: "${extraSecret}"`,
    '  client-connection/browser-session:',
    '    kind: grant',
    '    payload:',
    '      version: 1',
    `      secret: ${secretB64Url}`,
    '',
  ].join('\n')
}

/** 严格对照 `@deepseek-ai/dsh-client-connection` `BrowserAuth.authenticate` 的独立验签函数。 */
function verifyDshV1Cookie(
  cookieName: string,
  cookieValue: string,
  authority: string,
  secret: Buffer,
  nowMs: number,
  maxAgeMs = 30 * 24 * 60 * 60 * 1000,
): { version: number; authority: string; issuedAt: number; expiresAt: number; nonce: string } | null {
  const expectedName = `dsh-auth-${encodeBase64Url(createHash('sha256').update(authority).digest())}`
  if (cookieName !== expectedName) return null
  const parts = cookieValue.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return null
  const [, body, sig] = parts as [string, string, string]
  const expectedSig = encodeBase64Url(createHmac('sha256', secret).update(body).digest())
  if (sig !== expectedSig) return null
  const bodyBuf = decodeBase64Url(body)
  if (bodyBuf === undefined) return null
  const decoded = JSON.parse(bodyBuf.toString('utf8')) as {
    version: number
    authority: string
    issuedAt: number
    expiresAt: number
    nonce?: unknown
  }
  if (decoded.version !== 1 || decoded.authority !== authority) return null
  if (decoded.issuedAt > nowMs || decoded.expiresAt <= nowMs) return null
  if (decoded.expiresAt - decoded.issuedAt > maxAgeMs) return null
  if (typeof decoded.nonce !== 'string') return null
  const nonceBuf = decodeBase64Url(decoded.nonce)
  if (nonceBuf === undefined || nonceBuf.byteLength !== 16) return null
  return {
    version: decoded.version,
    authority: decoded.authority,
    issuedAt: decoded.issuedAt,
    expiresAt: decoded.expiresAt,
    nonce: decoded.nonce,
  }
}

describe('dshCookieIssuer', () => {
  const temps: string[] = []

  afterEach(() => {
    for (const dir of temps.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('issues 15m dsh v1 cookie with stable nonce compatible with dsh BrowserAuth (HTTP & HTTPS)', () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'starhive-dsh-home-'))
    temps.push(homeDir)
    const dshDir = join(homeDir, '.dsh')
    mkdirSync(dshDir, { recursive: true })
    const secret = randomBytes(32)
    const secretB64 = encodeBase64Url(secret)
    const credPath = join(dshDir, '.credentials.yaml')
    writeFileSync(credPath, makeCredentialsYaml(secretB64), { mode: 0o600 })
    chmodSync(credPath, 0o600)

    const nowMs = 1_760_000_000_000
    const res1 = issueDshBrowserCookie({
      authority: '100.64.0.5:3080',
      homeDir,
      selfDeviceId: 'dev-mba-m4',
      nowMs,
      platform: 'linux',
      localAddresses: ['100.64.0.5'],
    })
    const res2 = issueDshBrowserCookie({
      authority: '100.64.0.5:3080',
      homeDir,
      selfDeviceId: 'dev-mba-m4',
      nowMs: nowMs + 60_000,
      platform: 'linux',
      localAddresses: ['100.64.0.5'],
    })

    expect(res1.cookieName).toBe(computeDshCookieName('100.64.0.5:3080'))
    expect(res1.expiresAt).toBe(new Date(nowMs + DEFAULT_DSH_COOKIE_TTL_MS).toISOString())
    expect(res1.cookieValue).not.toContain(secretB64)

    const verified1 = verifyDshV1Cookie(res1.cookieName, res1.cookieValue, '100.64.0.5:3080', secret, nowMs + 1000)
    const verified2 = verifyDshV1Cookie(res2.cookieName, res2.cookieValue, '100.64.0.5:3080', secret, nowMs + 61_000)
    expect(verified1).not.toBeNull()
    expect(verified2).not.toBeNull()
    expect(verified1!.expiresAt - verified1!.issuedAt).toBe(DEFAULT_DSH_COOKIE_TTL_MS)
    // 确定性稳定 nonce：避免频繁续签在 dsh 侧产生设备/会话膨胀，且严格满足 dsh 16 字节 nonce 校验
    expect(verified1!.nonce).toBeTruthy()
    expect(decodeBase64Url(verified1!.nonce)?.byteLength).toBe(16)
    expect(verified1!.nonce).toBe(verified2!.nonce)

    // HTTPS authority 使用完整 origin
    const httpsRes = issueDshBrowserCookie({
      authority: 'https://100.64.0.5:3443',
      homeDir,
      selfDeviceId: 'dev-mba-m4',
      nowMs,
      platform: 'linux',
      localAddresses: ['100.64.0.5'],
    })
    expect(
      verifyDshV1Cookie(
        httpsRes.cookieName,
        httpsRes.cookieValue,
        'https://100.64.0.5:3443',
        secret,
        nowMs + 1000,
      ),
    ).not.toBeNull()
  })

  it('enforces POSIX 0600 mode on Linux/macOS but skips POSIX mode check on Windows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-dsh-perm-'))
    temps.push(dir)
    const secret = randomBytes(32)
    const credPath = join(dir, '.credentials.yaml')
    writeFileSync(credPath, makeCredentialsYaml(encodeBase64Url(secret)), { mode: 0o644 })
    chmodSync(credPath, 0o644)

    expect(() =>
      issueDshBrowserCookie({
        authority: '127.0.0.1:3080',
        dshHome: dir,
        selfDeviceId: 'dev-linux',
        platform: 'linux',
      }),
    ).toThrow(/chmod 600|readable beyond owner/i)

    const winRes = issueDshBrowserCookie({
      authority: '127.0.0.1:3080',
      dshHome: dir,
      selfDeviceId: 'dev-grass-fam',
      platform: 'win32',
    })
    expect(winRes.cookieName.startsWith('dsh-auth-')).toBe(true)
    expect(winRes.cookieValue.startsWith('v1.')).toBe(true)
  })

  it('rejects non-local authority, non-canonical authority, and Starhive <root>/state paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-dsh-sec-'))
    temps.push(root)
    const brokerRoot = join(root, 'broker')
    const stateDir = join(brokerRoot, 'state')
    const dshDir = join(root, 'dsh')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(dshDir, { recursive: true })

    const secretB64 = encodeBase64Url(randomBytes(32))
    const goodCred = join(dshDir, '.credentials.yaml')
    writeFileSync(goodCred, makeCredentialsYaml(secretB64), { mode: 0o600 })
    chmodSync(goodCred, 0o600)

    const stateCred = join(stateDir, '.credentials.yaml')
    writeFileSync(stateCred, makeCredentialsYaml(secretB64), { mode: 0o600 })
    chmodSync(stateCred, 0o600)

    // 拒绝非本机 IP 越权签发
    expect(() =>
      issueDshBrowserCookie({
        authority: '100.64.0.10:3080',
        dshHome: dshDir,
        selfDeviceId: 'dev-mba',
        platform: 'linux',
        localAddresses: ['100.64.0.5'],
      }),
    ).toThrow(/does not belong to this node/i)

    // 拒绝非规范/路径注入 authority
    for (const bad of ['127.0.0.1:3080/path', 'user@127.0.0.1:3080', 'http://127.0.0.1:3080', 'https://127.0.0.1:3080/x']) {
      expect(() =>
        issueDshBrowserCookie({
          authority: bad,
          dshHome: dshDir,
          selfDeviceId: 'dev-mba',
          platform: 'linux',
        }),
      ).toThrow(BrokerRequestError)
    }

    // 拒绝直接读取 <brokerRoot>/state
    expect(() =>
      issueDshBrowserCookie({
        authority: '127.0.0.1:3080',
        dshHome: stateDir,
        brokerRoot,
        selfDeviceId: 'dev-mba',
        platform: 'linux',
      }),
    ).toThrow(/state directory is forbidden/i)

    // 拒绝通过 symlink 绕过读取 <brokerRoot>/state
    const linkDir = join(root, 'link-dsh')
    mkdirSync(linkDir, { recursive: true })
    symlinkSync(stateCred, join(linkDir, '.credentials.yaml'))
    expect(() =>
      issueDshBrowserCookie({
        authority: '127.0.0.1:3080',
        dshHome: linkDir,
        brokerRoot,
        selfDeviceId: 'dev-mba',
        platform: 'linux',
      }),
    ).toThrow(/state directory is forbidden/i)
  })

  it('parses only browser-session secret and never leaks other credentials in errors', () => {
    const secret = randomBytes(32)
    const parsed = extractDshBrowserSessionSecret(makeCredentialsYaml(encodeBase64Url(secret)))
    expect(parsed.equals(secret)).toBe(true)

    const leakedToken = 'mock-test-secret-do-not-leak-123456'
    let caught: unknown
    try {
      extractDshBrowserSessionSecret(
        `version: 1\nrefs:\n  API_KEY: "${leakedToken}"\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: bad-short\n`,
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(BrokerRequestError)
    expect((caught as Error).message).not.toContain(leakedToken)
    expect((caught as Error).message).not.toContain('bad-short')
  })

  it('enforces member authz on proxy.issueUpstreamAuth RPC', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'starhive-dsh-rpc-'))
    temps.push(homeDir)
    const dshDir = join(homeDir, '.dsh')
    mkdirSync(dshDir, { recursive: true })
    const credPath = join(dshDir, '.credentials.yaml')
    writeFileSync(credPath, makeCredentialsYaml(encodeBase64Url(randomBytes(32))), { mode: 0o600 })
    chmodSync(credPath, 0o600)

    const frame: BrokerRequestFrame = {
      t: 'req',
      id: 'req-1',
      op: 'proxy.issueUpstreamAuth',
      body: { kind: 'dsh', authority: '127.0.0.1:3080' },
    }

    // 已吊销设备被拒绝
    await expect(
      dispatchMeshRequest(frame, {
        negotiated: BROKER_FEATURES,
        projects: null,
        localUsage: null,
        peerDeviceId: 'dev-revoked',
        peerRole: 'revoked',
        isRemote: true,
        selfDeviceId: 'dev-self',
        homeDir,
      }),
    ).rejects.toThrow(/已吊销或未授权/)

    // 合法已认证成员放行
    const res = (await dispatchMeshRequest(frame, {
      negotiated: BROKER_FEATURES,
      projects: null,
      localUsage: null,
      peerDeviceId: 'dev-member',
      peerRole: 'member',
      isRemote: true,
      selfDeviceId: 'dev-self',
      homeDir,
    })) as { cookieName: string; cookieValue: string; expiresAt: string }
    expect(res.cookieName.startsWith('dsh-auth-')).toBe(true)
    expect(res.cookieValue.startsWith('v1.')).toBe(true)
  })
})
