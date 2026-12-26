import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { LocalControlServer } from '../../../packages/broker/src/mesh/controlSocket.js'
import { generateDeviceIdentity } from '../../../packages/broker/src/workspace/crypto.js'
import { computeCertSpkiPin as brokerComputeSpkiPin } from '../../../packages/broker/src/workspace/pairing.js'
import { ensureWorkspaceSelfSignedTls } from '../../../packages/broker/src/workspace/tls.js'
import { buildDesktopHostBundle } from '../scripts/build-host.mjs'
import { DesktopHostManager } from './hostManager.js'
import { DesktopIdentityVault } from './identityVault.js'
import {
  attachToLocalBroker,
  probeLocalBroker,
  readWindowsControlEndpoint,
  resolveBrokerControlConnection,
  resolveBrokerControlEndpoint,
  sendLocalBrokerControlCommand,
} from './localBrokerProbe.js'
import {
  DESKTOP_APP_CSP,
  DESKTOP_APP_ORIGIN,
  DESKTOP_SESSION_COOKIE,
  DESKTOP_SPLASH_PATH,
  handleDesktopProtocolRequest,
  isAllowedDesktopPermission,
  isAllowedNavigationUrl,
  resolveSafeStaticPath,
  rewriteDesktopBackendHeaders,
} from './protocolHandler.js'
import { buildApplicationMenuTemplate, isSafeExternalUrl } from './trayAndMenu.js'
import type { DesktopBackendTarget, DesktopDeviceIdentity, SafeStorageLike } from './types.js'
import { createDesktopUpdater } from './updater.js'

function makeFakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: plain => Buffer.from(`ENC:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: cipher => {
      const text = cipher.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('corrupt ciphertext')
      return Buffer.from(text.slice(4), 'base64').toString('utf8')
    },
  }
}

const SAMPLE_IDENTITY: DesktopDeviceIdentity = {
  deviceId: 'dev-desktop-test',
  sign: { pubKey: 'pub-sign-abc', privKey: 'priv-sign-secret' },
  box: { pubKey: 'pub-box-abc', privKey: 'priv-box-secret' },
}

describe('M3 apps/desktop unit, security & integration tests', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('DesktopIdentityVault encrypts with safeStorage, purges both legacy plaintext locations, and refuses plaintext fallback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-vault-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const unavailableVault = new DesktopIdentityVault(dir, makeFakeSafeStorage(false))
    expect(() => unavailableVault.save(SAMPLE_IDENTITY)).toThrow(/refusing plaintext fallback/)
    expect(existsSync(unavailableVault.encryptedPath)).toBe(false)

    const vault = new DesktopIdentityVault(dir, makeFakeSafeStorage(true))
    for (const legacyPath of vault.legacyPlaintextPaths) {
      mkdirSync(resolve(legacyPath, '..'), { recursive: true })
      writeFileSync(legacyPath, '{"legacy":true}')
    }

    vault.save(SAMPLE_IDENTITY)
    expect(existsSync(vault.encryptedPath)).toBe(true)
    for (const legacyPath of vault.legacyPlaintextPaths) {
      expect(existsSync(legacyPath)).toBe(false)
    }

    const rawOnDisk = readFileSync(vault.encryptedPath, 'utf8')
    expect(rawOnDisk).not.toContain('priv-sign-secret')
    expect(vault.load()).toEqual(SAMPLE_IDENTITY)

    vault.clear()
    expect(existsSync(vault.encryptedPath)).toBe(false)
    expect(vault.load()).toBeUndefined()
  })

  it('protocolHandler blocks traversal/symlinks/file://, handles 204/304/HEAD/403/503, and enforces strict WS Origin+path+port', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-webdir-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const webDir = join(tmp, 'web')
    const outsideSecret = join(tmp, 'outside.txt')
    const splashPath = join(tmp, 'splash.html')
    mkdirSync(join(webDir, 'assets'), { recursive: true })
    writeFileSync(outsideSecret, 'SECRET')
    writeFileSync(splashPath, '<!doctype html><html><body>splash</body></html>')
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log(1)')
    symlinkSync(outsideSecret, join(webDir, 'leak.txt'))

    // Navigation whitelist strictly forbids file://
    expect(isAllowedNavigationUrl(`${DESKTOP_APP_ORIGIN}/`)).toBe(true)
    expect(isAllowedNavigationUrl(`${DESKTOP_APP_ORIGIN}${DESKTOP_SPLASH_PATH}?mode=crash`)).toBe(true)
    expect(isAllowedNavigationUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedNavigationUrl('https://example.com')).toBe(false)

    // Permission whitelist allows clipboard only for starhive-app://app and denies sensitive permissions
    expect(isAllowedDesktopPermission('clipboard-sanitized-write', `${DESKTOP_APP_ORIGIN}/`)).toBe(true)
    expect(isAllowedDesktopPermission('clipboard-read', DESKTOP_APP_ORIGIN)).toBe(true)
    expect(isAllowedDesktopPermission('media', `${DESKTOP_APP_ORIGIN}/`)).toBe(false)
    expect(isAllowedDesktopPermission('geolocation', `${DESKTOP_APP_ORIGIN}/`)).toBe(false)
    expect(isAllowedDesktopPermission('clipboard-sanitized-write', 'https://evil.example/')).toBe(false)

    // Static path & symlink traversal protection
    expect(resolveSafeStaticPath(webDir, '/assets/app.js')).toContain('app.js')
    expect(resolveSafeStaticPath(webDir, '/chat/123')).toContain('index.html')
    expect(resolveSafeStaticPath(webDir, '/../../etc/passwd')).toBeNull()
    expect(resolveSafeStaticPath(webDir, '/%2e%2e/%2e%2e/etc/passwd')).toBeNull()
    expect(resolveSafeStaticPath(webDir, '/leak.txt')).toBeNull()

    // Splash page served over starhive-app://app/__desktop/splash with CSP & security headers
    const splashRes = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}${DESKTOP_SPLASH_PATH}?mode=loading`),
      { webDir, splashHtmlPath: splashPath, getTarget: () => null },
    )
    expect(splashRes.status).toBe(200)
    expect(splashRes.headers.get('content-security-policy')).toBe(DESKTOP_APP_CSP)
    expect(splashRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(splashRes.headers.get('x-frame-options')).toBe('DENY')
    expect(await splashRes.text()).toContain('<body>splash</body>')

    // Static SPA index also carries CSP & security headers
    const indexRes = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/`),
      { webDir, getTarget: () => null },
    )
    expect(indexRes.status).toBe(200)
    expect(indexRes.headers.get('content-security-policy')).toContain("object-src 'none'")
    expect(indexRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(indexRes.headers.get('x-frame-options')).toBe('DENY')

    // Wrong host / port / userinfo -> 403; backend not ready -> 503
    for (const badUrl of [
      'starhive-app://evil/api/gateway',
      'starhive-app://app:8080/api/gateway',
      'starhive-app://user:pass@app/api/gateway',
    ]) {
      const fakeReq = {
        url: badUrl,
        method: 'GET',
        headers: new Headers(),
      } as unknown as Request
      const badHost = await handleDesktopProtocolRequest(fakeReq, {
        webDir,
        getTarget: () => null,
      })
      expect(badHost.status).toBe(403)
    }
    const unavail = await handleDesktopProtocolRequest(new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`), {
      webDir,
      getTarget: () => null,
    })
    expect(unavail.status).toBe(503)

    // Mock local backend covering 200, 204, HEAD & Set-Cookie stripping
    let seenCookie = ''
    let seenOrigin = ''
    let seenFeatures = ''
    const srv = createHttpServer((req, res) => {
      seenCookie = String(req.headers.cookie ?? '')
      seenOrigin = String(req.headers.origin ?? '')
      seenFeatures = String(req.headers['x-starhive-features'] ?? '')
      if (req.url === '/api/empty') {
        res.statusCode = 204
        res.end()
        return
      }
      res.setHeader('set-cookie', 'starhive_session=should_be_stripped; HttpOnly')
      res.setHeader('content-type', 'application/json')
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise<void>(r => srv.close(() => r())))
    const addr = srv.address() as { port: number }

    const secret = 'super-secret-desktop-key-123456'
    const target: DesktopBackendTarget = {
      port: addr.port,
      origin: `http://127.0.0.1:${addr.port}`,
      wsOrigin: `ws://127.0.0.1:${addr.port}`,
      wsPort: addr.port,
      mode: 'unpaired',
      cookieHeader: `${DESKTOP_SESSION_COOKIE}=${secret}`,
      wsCookieHeader: `${DESKTOP_SESSION_COOKIE}=${secret}`,
      backendProtocol: 'http:',
    }

    const apiRes = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/info?x=1`, {
        headers: { 'x-starhive-features': 'chat.v3,task.v1' },
      }),
      { webDir, getTarget: () => target },
    )
    expect(apiRes.status).toBe(200)
    expect(seenCookie).toBe(`${DESKTOP_SESSION_COOKIE}=${secret}`)
    expect(seenOrigin).toBe(target.origin)
    expect(seenFeatures).toBe('chat.v3,task.v1')
    expect(apiRes.headers.get('set-cookie')).toBeNull()

    // Non-GET/HEAD /api/* 校验：拒绝裸请求、跨源 Origin/Sec-Fetch-Site/Referer 与 OPTIONS 预检
    for (const req of [
      new Request(`${DESKTOP_APP_ORIGIN}/api/empty`, { method: 'DELETE' }),
      new Request(`${DESKTOP_APP_ORIGIN}/api/devices/dev-1`, { method: 'PATCH' }),
      new Request(`${DESKTOP_APP_ORIGIN}/api/empty`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'x-starhive-features': 'chat.v3' },
      }),
      new Request(`${DESKTOP_APP_ORIGIN}/api/devices/dev-1`, {
        method: 'PATCH',
        headers: { origin: 'https://evil.example', 'x-starhive-features': 'chat.v3' },
      }),
      new Request(`${DESKTOP_APP_ORIGIN}/api/empty`, {
        method: 'POST',
        headers: { origin: 'null', 'x-starhive-features': 'chat.v3' },
      }),
      new Request(`${DESKTOP_APP_ORIGIN}/api/empty`, {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site', 'x-starhive-features': 'chat.v3' },
      }),
      new Request(`${DESKTOP_APP_ORIGIN}/api/empty`, {
        method: 'POST',
        headers: { referer: 'https://evil.example/attack', 'x-starhive-features': 'chat.v3' },
      }),
      new Request(`${DESKTOP_APP_ORIGIN}/api/releases/sync`, {
        method: 'OPTIONS',
        headers: { origin: DESKTOP_APP_ORIGIN, 'x-starhive-features': 'chat.v3' },
      }),
    ]) {
      const blocked = await handleDesktopProtocolRequest(req, { webDir, getTarget: () => target })
      expect(blocked.status).toBe(403)
    }

    // Electron 自定义协议同源 fetch（含 PATCH/PUT/POST/DELETE，无 Origin/Sec-Fetch-Site）凭 Referer 或自定义头放行
    for (const method of ['DELETE', 'PATCH', 'PUT', 'POST'] as const) {
      for (const headers of [
        { origin: DESKTOP_APP_ORIGIN },
        { origin: 'STARHIVE-APP://APP' },
        { 'sec-fetch-site': 'same-origin' },
        { referer: `${DESKTOP_APP_ORIGIN}/` },
        { 'x-starhive-features': 'chat.v3,task.v1' },
        { 'x-requested-with': 'starhive-web' },
      ] as Array<Record<string, string>>) {
        const allowed = await handleDesktopProtocolRequest(
          new Request(`${DESKTOP_APP_ORIGIN}/api/empty`, {
            method,
            headers:
              method === 'PATCH'
                ? { ...headers, 'content-type': 'application/json' }
                : headers,
            ...(method === 'PATCH' ? { body: JSON.stringify({ name: '生产节点' }) } : {}),
          }),
          { webDir, getTarget: () => target },
        )
        expect(allowed.status).toBe(204)
      }
    }

    const resHead = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/info`, { method: 'HEAD' }),
      { webDir, getTarget: () => target },
    )
    expect(resHead.status).toBe(200)

    // WS header injection: strictly requires mainWinId + Origin===DESKTOP_APP_ORIGIN + 127.0.0.1:<wsPort>/ws/ui
    for (const wsUrl of [
      `ws://127.0.0.1:${addr.port}/ws/ui`,
      `http://127.0.0.1:${addr.port}/ws/ui?features=chat.v3`,
    ]) {
      const allowed = rewriteDesktopBackendHeaders(
        {
          url: wsUrl,
          webContentsId: 42,
          requestHeaders: { Origin: DESKTOP_APP_ORIGIN },
        },
        { getMainWebContentsId: () => 42, getTarget: () => target },
      )
      expect(allowed['Cookie']).toBe(`${DESKTOP_SESSION_COOKIE}=${secret}`)
      expect(allowed['Origin']).toBe(`http://127.0.0.1:${addr.port}`)
      expect(allowed['Host']).toBe(`127.0.0.1:${addr.port}`)
    }

    // Main process security & lifecycle invariants
    const mainSrc = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
    expect(mainSrc).not.toContain('ws://127.0.0.1:*/*')
    expect(mainSrc).toContain("urls: ['ws://127.0.0.1/*', 'http://127.0.0.1/*']")
    expect(mainSrc).toContain('trafficLightPosition:')
    expect(mainSrc).toContain('event.senderFrame !== mainFrame')
    expect(mainSrc).toContain('net.fetch')
    expect(mainSrc).toContain('enqueueBackendTransition')
    expect(mainSrc).not.toMatch(/starhive:attachLocalBroker['"],\s*async\s*\(event,\s*brokerRoot/)

    // Cross-origin iframe inside same mainWin must NOT receive secret
    const iframeAttack = rewriteDesktopBackendHeaders(
      {
        url: `ws://127.0.0.1:${addr.port}/ws/ui`,
        webContentsId: 42,
        requestHeaders: { Origin: 'https://evil.example' },
      },
      { getMainWebContentsId: () => 42, getTarget: () => target },
    )
    expect(iframeAttack['Cookie']).toBeUndefined()

    // Direct http:// fetch or wrong path must NOT receive secret
    const directHttp = rewriteDesktopBackendHeaders(
      {
        url: `http://127.0.0.1:${addr.port}/api/gateway`,
        webContentsId: 42,
        requestHeaders: { Origin: DESKTOP_APP_ORIGIN },
      },
      { getMainWebContentsId: () => 42, getTarget: () => target },
    )
    expect(directHttp['Cookie']).toBeUndefined()

    const wrongPath = rewriteDesktopBackendHeaders(
      {
        url: `ws://127.0.0.1:${addr.port}/ws/other`,
        webContentsId: 42,
        requestHeaders: { Origin: DESKTOP_APP_ORIGIN },
      },
      { getMainWebContentsId: () => 42, getTarget: () => target },
    )
    expect(wrongPath['Cookie']).toBeUndefined()
  })

  it('DESKTOP_APP_CSP allows data: scripts/styles and stays compatible with BOT_PAGE_SANDBOX_CSP', () => {
    const parseCsp = (csp: string): Map<string, Set<string>> => {
      const map = new Map<string, Set<string>>()
      for (const rawDirective of csp.split(';')) {
        const parts = rawDirective.trim().split(/\s+/).filter(Boolean)
        if (parts.length === 0) continue
        map.set(parts[0]!.toLowerCase(), new Set(parts.slice(1)))
      }
      return map
    }

    const desktopCsp = parseCsp(DESKTOP_APP_CSP)
    expect(desktopCsp.get('script-src')).toEqual(new Set(["'self'", "'unsafe-inline'", 'blob:', 'data:']))
    expect(desktopCsp.get('style-src')).toEqual(new Set(["'self'", "'unsafe-inline'", 'data:']))
    expect(desktopCsp.get('object-src')).toEqual(new Set(["'none'"]))
    expect(desktopCsp.get('frame-ancestors')).toEqual(new Set(["'none'"]))
    expect(desktopCsp.get('base-uri')).toEqual(new Set(["'self'"]))

    const compilerSrc = readFileSync(
      new URL('../../../packages/web/src/components/bot/pages/pageCompiler.ts', import.meta.url),
      'utf8',
    )
    const match = compilerSrc.match(/export const BOT_PAGE_SANDBOX_CSP\s*=\s*"([^"]+)"/)
    expect(match?.[1]).toBeTruthy()
    const sandboxCsp = parseCsp(match![1]!)

    // iframe[srcdoc] inherits parent CSP as intersection: every resource source allowed by sandbox must be permitted by desktop CSP
    for (const directive of ['script-src', 'style-src', 'img-src', 'font-src'] as const) {
      const sandboxSources = sandboxCsp.get(directive)
      const desktopSources = desktopCsp.get(directive)
      expect(sandboxSources).toBeDefined()
      expect(desktopSources).toBeDefined()
      for (const source of sandboxSources!) {
        if (source === "'none'") continue
        expect(desktopSources!.has(source), `${directive} missing ${source}`).toBe(true)
      }
    }

    // Ensure sandbox isolation directives remain strictly locked down
    expect(sandboxCsp.get('default-src')).toEqual(new Set(["'none'"]))
    expect(sandboxCsp.get('connect-src')).toEqual(new Set(["'none'"]))
    expect(sandboxCsp.get('form-action')).toEqual(new Set(["'none'"]))
    expect(sandboxCsp.get('base-uri')).toEqual(new Set(["'none'"]))
  })

  it('aligns with real broker LocalControlServer protocol and performs SPKI-pinned HTTPS web.desktopAttach', async () => {
    expect(isSafeExternalUrl('https://github.com/starhive')).toBe(true)
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false)

    const winPipe = resolveBrokerControlEndpoint('C:\\Users\\demo\\AppData\\Local\\starhive-broker2', 'win32')
    expect(winPipe).toMatch(/^\\\\\.\\pipe\\starhive-control-[0-9a-f]{12}$/)

    const macMenu = buildApplicationMenuTemplate('darwin', {
      onShowWindow: () => undefined,
      onRestartHost: () => undefined,
      onCheckUpdates: () => undefined,
      onQuit: () => undefined,
    })
    expect(macMenu[0]?.label).toBe('Starhive')

    // Real self-signed TLS HTTPS server simulating LocalWebService + real LocalControlServer
    const root = mkdtempSync(join(tmpdir(), 'starhive-real-ctrl-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const identity = generateDeviceIdentity('dev-local-real')
    const tlsMat = ensureWorkspaceSelfSignedTls({
      stateDir: join(root, 'state', 'workspace'),
      identity,
      persistKey: false,
    })
    const serverPin = brokerComputeSpkiPin(tlsMat.certPem)

    let seenTicket = ''
    let seenSessionCookie = ''
    const httpsSrv = createHttpsServer({ key: tlsMat.keyPem, cert: tlsMat.certPem }, (req, res) => {
      if (req.method === 'POST' && req.url === '/api/login/ticket') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ticket?: string }
          seenTicket = parsed.ticket ?? ''
          res.setHeader('set-cookie', 'starhive_session=real-session-token-xyz; HttpOnly; Path=/')
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
        })
        return
      }
      if (req.url === '/api/gateway') {
        seenSessionCookie = String(req.headers.cookie ?? '')
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ attached: true }))
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>(r => httpsSrv.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise<void>(r => httpsSrv.close(() => r())))
    const httpsPort = (httpsSrv.address() as { port: number }).port

    const ctrlServer = new LocalControlServer({
      root,
      handler: async action => {
        if (action === 'peer.status') return { deviceId: identity.deviceId }
        if (action === 'web.status')
          return { config: { enabled: true }, urls: [`https://127.0.0.1:${httpsPort}`] }
        if (action === 'web.desktopAttach') {
          return {
            url: `https://127.0.0.1:${httpsPort}`,
            ticket: 'one-time-ticket-60s',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            serverPin,
          }
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    await ctrlServer.listen()
    cleanups.push(() => ctrlServer.close())

    const probe = await probeLocalBroker({ brokerRoot: root, platform: 'linux' })
    expect(probe.available).toBe(true)
    expect(probe.deviceId).toBe(identity.deviceId)
    expect(probe.webEnabled).toBe(true)

    const attached = await attachToLocalBroker({ brokerRoot: root, platform: 'linux' })
    cleanups.push(() => attached.close())
    expect(seenTicket).toBe('one-time-ticket-60s')
    expect(attached.target.mode).toBe('attached')
    expect(attached.target.backendProtocol).toBe('https:')
    expect(attached.target.serverPin).toBe(serverPin)

    // Proxy /api/gateway through protocolHandler over SPKI-pinned HTTPS with in-memory session cookie
    const gwRes = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`),
      { webDir: root, getTarget: () => attached.target },
    )
    expect(gwRes.status).toBe(200)
    expect(seenSessionCookie).toBe('starhive_session=real-session-token-xyz')
    expect(await gwRes.json()).toEqual({ attached: true })

    // Windows control.endpoint.json reader + auth token transmission + fallback
    const winRoot = mkdtempSync(join(tmpdir(), 'starhive-win-ctrl-'))
    cleanups.push(() => rmSync(winRoot, { recursive: true, force: true }))
    expect(readWindowsControlEndpoint(winRoot)).toBeNull()
    expect(resolveBrokerControlConnection(winRoot, 'win32')).toEqual({
      endpoint: resolveBrokerControlEndpoint(winRoot, 'win32'),
    })
    mkdirSync(join(winRoot, 'state'), { recursive: true })
    const unixTestSock = join(winRoot, 'state', 'auth-test.sock')
    writeFileSync(
      join(winRoot, 'state', 'control.endpoint.json'),
      JSON.stringify({ endpoint: unixTestSock, token: 'win-secret-token-42' }),
    )
    expect(readWindowsControlEndpoint(winRoot)).toEqual({
      endpoint: unixTestSock,
      token: 'win-secret-token-42',
    })
    expect(resolveBrokerControlConnection(winRoot, 'win32')).toEqual({
      endpoint: unixTestSock,
      authToken: 'win-secret-token-42',
    })
    const { createServer: createNetServer } = await import('node:net')
    let receivedPayload: Record<string, unknown> | null = null
    const mockAuthSrv = createNetServer(sock => {
      let buf = ''
      sock.on('data', chunk => {
        buf += chunk.toString('utf8')
        if (!buf.includes('\n')) return
        receivedPayload = JSON.parse(buf.trim()) as Record<string, unknown>
        sock.end(`${JSON.stringify({ id: receivedPayload['id'], ok: true, body: { ok: true } })}\n`)
      })
    })
    await new Promise<void>(r => mockAuthSrv.listen(unixTestSock, r))
    cleanups.push(() => new Promise<void>(r => mockAuthSrv.close(() => r())))
    const authRes = await sendLocalBrokerControlCommand(
      unixTestSock,
      'web.status',
      undefined,
      1_500,
      'win-secret-token-42',
    )
    expect(authRes.ok).toBe(true)
    expect(receivedPayload?.['auth']).toBe('win-secret-token-42')

    // Production attachToLocalBroker rejects plaintext http:// and non-loopback hosts by default
    const insecureRoot = mkdtempSync(join(tmpdir(), 'starhive-insecure-ctrl-'))
    cleanups.push(() => rmSync(insecureRoot, { recursive: true, force: true }))
    let attachUrlToReturn = 'http://127.0.0.1:8443'
    let attachPinToReturn: string | undefined = serverPin
    const insecureCtrl = new LocalControlServer({
      root: insecureRoot,
      handler: async action => {
        if (action === 'web.desktopAttach') {
          return {
            url: attachUrlToReturn,
            ticket: 'tok',
            ...(attachPinToReturn !== undefined ? { serverPin: attachPinToReturn } : {}),
          }
        }
        throw new Error(`unexpected ${action}`)
      },
    })
    await insecureCtrl.listen()
    cleanups.push(() => insecureCtrl.close())

    await expect(attachToLocalBroker({ brokerRoot: insecureRoot, platform: 'linux' })).rejects.toThrow(
      /requires HTTPS/,
    )
    attachUrlToReturn = 'https://192.0.2.1:8443'
    await expect(attachToLocalBroker({ brokerRoot: insecureRoot, platform: 'linux' })).rejects.toThrow(
      /loopback 127\.0\.0\.1/,
    )
    attachUrlToReturn = `https://127.0.0.1:${httpsPort}`
    attachPinToReturn = 'invalid-pin'
    await expect(attachToLocalBroker({ brokerRoot: insecureRoot, platform: 'linux' })).rejects.toThrow(
      /serverPin/,
    )
  })

  it('builds zero-native desktop-host.mjs + CJS dist/preload.cjs, runs IPC handshake, and handles crash/updater states', async () => {
    // 1. Verify preload builds as CommonJS (.cjs) compatible with Electron sandbox:true
    execFileSync('pnpm', ['--filter', '@starhive/desktop', 'run', 'build:main'], {
      cwd: process.cwd(),
      stdio: 'pipe',
    })
    const preloadCjsPath = resolve(process.cwd(), 'apps/desktop/dist/preload.cjs')
    expect(existsSync(preloadCjsPath)).toBe(true)
    const preloadCode = readFileSync(preloadCjsPath, 'utf8')
    expect(preloadCode).toContain('require("electron")')
    expect(preloadCode).not.toMatch(/^\s*import\s+/m)

    // 2. Build zero-native desktop-host.mjs and launch via DesktopHostManager
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-host-bundle-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const outFile = join(tmp, 'desktop-host.mjs')
    const dataRoot = join(tmp, 'userData')
    const webDir = join(tmp, 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><body>starhive</body></html>')

    const built = await buildDesktopHostBundle({ outFile })
    expect(existsSync(built.outFile)).toBe(true)
    expect(built.bytes).toBeGreaterThan(10_000)

    const vault = new DesktopIdentityVault(dataRoot, makeFakeSafeStorage(true))
    let crashed = false
    const manager = new DesktopHostManager({
      execPath: process.execPath,
      hostScriptPath: built.outFile,
      dataRoot,
      webDir,
      version: '0.26.0-test',
      vault,
      onCrash: () => {
        crashed = true
      },
    })
    cleanups.push(() => manager.stop())

    const target = await manager.start()
    expect(target.port).toBeGreaterThan(0)
    expect(target.mode).toBe('unpaired')

    const infoRes = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`),
      { webDir, getTarget: () => manager.getTarget() },
    )
    expect(infoRes.status).toBe(200)
    const info = (await infoRes.json()) as {
      clientMode: string
      principal: { kind: string; authMethod: string }
    }
    expect(info.clientMode).toBe('unpaired')
    expect(info.principal.kind).toBe('desktop')
    expect(info.principal.authMethod).toBe('desktop-ipc')

    const statusRes = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/desktop/status`),
      { webDir, getTarget: () => manager.getTarget() },
    )
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toMatchObject({
      mode: 'unpaired',
      pairing: { phase: 'idle' },
    })

    await manager.stop()
    expect(manager.getTarget()).toBeNull()
    expect(crashed).toBe(false)

    // 3. Updater state machine & onBeforeInstall ordering
    const fakeEmitter = new EventEmitter()
    let quitInstalled = false
    let stoppedBeforeInstall = false
    const events: string[] = []
    const updater = createDesktopUpdater({
      isPackaged: true,
      onStateChange: st => events.push(st.status),
      onBeforeInstall: async () => {
        stoppedBeforeInstall = true
      },
      loadAutoUpdater: async () =>
        Object.assign(fakeEmitter, {
          autoDownload: false,
          autoInstallOnAppQuit: false,
          checkForUpdates: async () => {
            fakeEmitter.emit('update-available', { version: '1.2.3' })
            fakeEmitter.emit('download-progress', { percent: 55 })
            fakeEmitter.emit('update-downloaded', { version: '1.2.3' })
            return null
          },
          quitAndInstall: () => {
            expect(stoppedBeforeInstall).toBe(true)
            quitInstalled = true
          },
        }),
    })
    await updater.checkForUpdates()
    expect(updater.getState()).toMatchObject({ status: 'downloaded', version: '1.2.3', progress: 100 })
    await updater.installAndRestart()
    expect(quitInstalled).toBe(true)
    expect(events).toContain('available')
    expect(events).toContain('downloaded')
  }, 25_000)
})
