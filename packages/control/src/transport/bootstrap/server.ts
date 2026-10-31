/**
 * Public bootstrap HTTPS listener (gateway-plan §1, §2.1, §8.2).
 *
 * Server-only TLS 1.3 on its own port, `requestCert: false`: a device that has
 * no certificate yet can reach exactly three POST endpoints plus the two
 * static assets (`install.sh`, `bootstrap.tar.gz`) introduced in WP05. There is
 * no redirect, no directory root and no WebSocket upgrade handler, so this
 * listener can never be used as the `/node` business channel.
 *
 * Node's TLS stack does not expose TLS 1.3 early data (0-RTT), so there is no
 * early-data API to disable; `minVersion`/`maxVersion` pin TLS 1.3 only. The
 * listener never trusts `X-Forwarded-For` or any client-supplied identity.
 *
 * @module @starhive/control/transport/bootstrap/server
 */
import { readFileSync } from 'node:fs'
import type {
  IncomingMessage,
  Server as HttpsServer,
  ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import type { ControlPki } from '../pki.js'
import type { BootstrapAsset, BootstrapAssets } from './assets.js'
import {
  bootstrapClaimBodySchema,
  bootstrapResumeBodySchema,
  type BootstrapEnrollmentService,
} from './enrollment.js'
import { resolveBootstrapPath } from './paths.js'
import {
  BootstrapError,
  MAX_CLAIM_BODY_BYTES,
  type BootstrapLogger,
} from './types.js'

const NOOP_LOGGER: BootstrapLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export interface BootstrapServerOptions {
  readonly pki: ControlPki
  readonly host: string
  readonly port: number
  readonly service: BootstrapEnrollmentService
  readonly logger?: BootstrapLogger
  readonly bodyLimitBytes?: number
  /** Exact byte blobs served for `GET install.sh` / `GET bootstrap.tar.gz`. */
  readonly assets?: BootstrapAssets
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function sendError(response: ServerResponse, error: BootstrapError): void {
  sendJson(response, error.status, {
    error: { code: error.code, message: error.message },
  })
}

/**
 * Serve one in-memory blob. There is no filesystem path and no redirect: the
 * only way to reach this function is an exact GET route, so traversal and
 * query variants already failed in the path ACL.
 */
function sendAsset(
  request: IncomingMessage,
  response: ServerResponse,
  asset: BootstrapAsset | undefined,
  contentType: string,
): void {
  if (asset === undefined) {
    sendError(response, new BootstrapError('NOT_FOUND', 404, 'not found'))
    return
  }
  const etag = `"sha256-${asset.sha256}"`
  if (request.headers['if-none-match'] === etag) {
    response.writeHead(304, {
      etag,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    response.end()
    return
  }
  response.writeHead(200, {
    'content-type': contentType,
    'content-length': asset.size,
    etag,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(asset.bytes)
}

function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = request.headers['content-length']
  if (declared !== undefined) {
    const length = Number(declared)
    if (!Number.isFinite(length) || length < 0) {
      return Promise.reject(
        new BootstrapError('INVALID_REQUEST', 400, 'invalid content length'),
      )
    }
    if (length > limit) {
      return Promise.reject(
        new BootstrapError('REQUEST_TOO_LARGE', 413, 'request body is too large'),
      )
    }
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let exceeded = false
    request.on('data', (chunk: Buffer) => {
      if (exceeded) return
      total += chunk.length
      if (total > limit) {
        exceeded = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (exceeded) {
        reject(new BootstrapError('REQUEST_TOO_LARGE', 413, 'request body is too large'))
        return
      }
      resolve(Buffer.concat(chunks))
    })
    request.on('error', () => {
      reject(new BootstrapError('INVALID_REQUEST', 400, 'request body could not be read'))
    })
  })
}

function parseJson(body: Buffer): unknown {
  if (body.length === 0) {
    throw new BootstrapError('INVALID_REQUEST', 400, 'request body is required')
  }
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new BootstrapError('INVALID_REQUEST', 400, 'request body is not valid JSON')
  }
}

/** Schema validation failure is a value-free 400. */
function parseShape<T>(schema: { parse(value: unknown): T }, value: unknown): T {
  try {
    return schema.parse(value)
  } catch {
    throw new BootstrapError('INVALID_REQUEST', 400, 'invalid request')
  }
}

export class BootstrapServer {
  readonly #options: BootstrapServerOptions
  readonly #logger: BootstrapLogger
  #server: HttpsServer | null = null

  constructor(options: BootstrapServerOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  get port(): number | undefined {
    const address = this.#server?.address()
    return typeof address === 'object' && address !== null ? address.port : undefined
  }

  get url(): string {
    const port = this.port
    if (port === undefined) throw new Error('bootstrap server is not listening')
    return `https://${this.#options.host}:${port}/bootstrap/v1`
  }

  async start(): Promise<void> {
    if (this.#server !== null) return
    const { pki, host, port } = this.#options
    const server = createHttpsServer({
      key: readFileSync(pki.serverKeyPath),
      cert: readFileSync(pki.serverCertPath),
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      // Public enrollment: no client certificate is presented or requested.
      requestCert: false,
      rejectUnauthorized: false,
    })
    server.on('request', (request, response) => {
      void this.#handle(request, response)
    })
    server.on('tlsClientError', (error) => {
      this.#logger.warn('[starhive-bootstrap] TLS client rejected', {
        error: error.name,
      })
    })
    // A bootstrap port is not a business channel. Without this listener Node
    // closes unexpected upgrades anyway; being explicit makes the boundary
    // testable and avoids an accidental future handler inheriting it.
    server.on('upgrade', (_request: IncomingMessage, socket: Duplex) => {
      socket.destroy()
    })
    this.#server = server

    await new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      server.once('listening', onListening)
      server.once('error', onError)
      server.listen(port, host)
    })
  }

  async stop(): Promise<void> {
    const server = this.#server
    this.#server = null
    if (server === null) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const route = resolveBootstrapPath(request.method, request.url)
      if (!route.ok) {
        throw new BootstrapError(
          route.code,
          route.status,
          route.code === 'NOT_FOUND' ? 'not found' : 'method not allowed',
        )
      }
      const service = this.#options.service
      const limit = this.#options.bodyLimitBytes ?? MAX_CLAIM_BODY_BYTES

      if (route.route.kind === 'install-script') {
        sendAsset(
          request,
          response,
          this.#options.assets?.installScript,
          'text/x-shellscript; charset=utf-8',
        )
        return
      }
      if (route.route.kind === 'bootstrap-artifact') {
        sendAsset(
          request,
          response,
          this.#options.assets?.bootstrapArtifact,
          'application/gzip',
        )
        return
      }

      if (route.route.kind === 'challenges') {
        const challenge = service.createChallenge()
        sendJson(response, 200, {
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
          issuedAt: challenge.issuedAt,
          expiresAt: challenge.expiresAt,
        })
        return
      }

      const body = parseJson(await readBody(request, limit))
      if (route.route.kind === 'claims') {
        const parsed = parseShape(bootstrapClaimBodySchema, body)
        sendJson(response, 200, await service.claim(parsed))
        return
      }

      const parsed = parseShape(bootstrapResumeBodySchema, body)
      sendJson(response, 200, await service.resume(route.route.attemptId, parsed))
    } catch (error) {
      if (error instanceof BootstrapError) {
        sendError(response, error)
        return
      }
      // Never echo an exception message: it may contain filesystem paths or
      // library detail. The stable code is the wire contract.
      this.#logger.error('[starhive-bootstrap] request failed', {
        error: error instanceof Error ? error.name : 'unknown',
      })
      sendError(response, new BootstrapError('INTERNAL', 500, 'internal error'))
    }
  }
}
