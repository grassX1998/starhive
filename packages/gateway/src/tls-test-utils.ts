import { createServer as createNetServer } from 'node:net'
import { Agent, request as httpsRequest } from 'node:https'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingHttpHeaders } from 'node:http'
import type { TLSSocket } from 'node:tls'

import { createGateway, type GatewayInstance } from './index.js'
import { ADMIN_TOKEN } from './test-utils.js'
import { initTls } from './tls.js'
import { silentLogger } from './types.js'

/** TLS 测试共享辅助：临时目录、空闲端口、带 CA 的 HTTPS 请求、临时 TLS gateway。 */

const cleanup: Array<() => void | Promise<void>> = []

export async function runCleanup(): Promise<void> {
  while (cleanup.length > 0) await cleanup.pop()?.()
}

export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function onCleanup(fn: () => void | Promise<void>): void {
  cleanup.push(fn)
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        rejectPort(new Error('no port'))
        return
      }
      const port = address.port
      server.close(() => resolvePort(port))
    })
  })
}

export interface HttpsOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  ca: string
  agent?: Agent
  timeoutMs?: number
}

export interface HttpsResult {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  serial: string
}

export function httpsCall(url: string, options: HttpsOptions): Promise<HttpsResult> {
  return new Promise((resolveCall, rejectCall) => {
    const request = httpsRequest(
      url,
      {
        method: options.method ?? 'GET',
        headers: options.headers,
        ca: options.ca,
        ...(options.agent !== undefined ? { agent: options.agent } : {}),
        timeout: options.timeoutMs ?? 5000,
      },
      response => {
        const chunks: Buffer[] = []
        const socket = response.socket as TLSSocket
        const serial = socket.getPeerCertificate().serialNumber
        response.on('data', chunk => chunks.push(chunk as Buffer))
        response.on('end', () =>
          resolveCall({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
            serial,
          }),
        )
      },
    )
    request.on('timeout', () => request.destroy(new Error(`request timed out: ${url}`)))
    request.on('error', rejectCall)
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}

export interface TlsHarness {
  root: string
  caDir: string
  gateway: GatewayInstance
  ca: string
}

export function cookieFrom(headers: IncomingHttpHeaders): string {
  const setCookie = headers['set-cookie']
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie === undefined ? [] : [setCookie]
  const session = cookies.find(value => value.startsWith('starhive_session='))
  if (session === undefined) throw new Error('login response did not set starhive_session')
  return session.split(';')[0] as string
}

export async function startTlsGateway(options: { publicUrl?: boolean } = {}): Promise<TlsHarness> {
  const root = tempDir('starhive-tls-root-')
  const caDir = tempDir('starhive-tls-ca-')
  initTls({ root, caDir, sans: ['127.0.0.1'] })
  const port = await freePort()
  const publicUrl = options.publicUrl === true ? `https://127.0.0.1:${port}` : undefined
  const gateway = await createGateway({
    root,
    host: '127.0.0.1',
    port,
    adminToken: ADMIN_TOKEN,
    logger: silentLogger,
    caDir,
    tlsCheckIntervalMs: 0,
    ...(publicUrl !== undefined ? { publicUrl } : {}),
  })
  onCleanup(() => gateway.close())
  return { root, caDir, gateway, ca: readFileSync(join(root, 'state', 'tls', 'ca.crt'), 'utf8') }
}

export async function loginHttps(harness: TlsHarness): Promise<string> {
  const response = await httpsCall(`${harness.gateway.url}/api/login`, {
    method: 'POST',
    ca: harness.ca,
    headers: { 'content-type': 'application/json', origin: harness.gateway.url },
    body: JSON.stringify({ token: ADMIN_TOKEN }),
  })
  if (response.status !== 200) throw new Error(`admin login failed: HTTP ${response.status}`)
  const cookie = cookieFrom(response.headers)
  if (!cookie.includes('starhive_session=')) throw new Error('missing session cookie')
  const raw = response.headers['set-cookie']
  const cookies = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
  if (!cookies.some(value => value.includes('; Secure'))) {
    throw new Error('session cookie is not marked Secure')
  }
  return cookie
}
