/**
 * HTTPS/mTLS listener shell for `ControlTransportServer` (oracle-plan §8.1).
 *
 * Owns the `https.Server` + `ws` in `noServer` mode and the upgrade pipeline:
 *
 *   1. exact path ACL (before any certificate work);
 *   2. TLS client certificate → immutable peer;
 *   3. admission decision + SPKI/serial pin;
 *   4. channel capability (`/maintenance` requires `capabilities.maintenance`).
 *
 * Connection lifecycle and dispatch stay in `server.ts`/`session.ts`.
 *
 * @module @starhive/control/transport/control/listener
 */
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import { WebSocketServer, type WebSocket } from 'ws'
import type { PkiPaths } from '../pki.js'
import { assertSecureTlsOptions } from '../pki.js'
import type { AdmissionGate } from './admission.js'
import type { TransportPathAcl, TransportRoute } from './path-acl.js'
import type { ConnectionRegistry } from './registry.js'
import {
  authenticateCertificate,
  isBusinessClosed,
  maintenanceChannelAllowed,
  refuseUpgrade,
  verifyAdmission,
} from './tls-auth.js'
import type {
  AdmissionDecision,
  SecurePeerIdentity,
  SecureTransportLogger,
  TransportChannel,
  TransportHttpRouteSpec,
} from './types.js'

interface TlsListenerOptions {
  readonly pki: PkiPaths
  readonly host: string
  readonly port: number
  readonly acl: TransportPathAcl
  readonly admission: AdmissionGate
  readonly registry: ConnectionRegistry
  readonly logger: SecureTransportLogger
  readonly onConnection: (
    socket: WebSocket,
    peer: SecurePeerIdentity,
    decision: AdmissionDecision,
    channel: TransportChannel,
  ) => void
  /** Live route list; the artifacts plugin may mount routes after start. */
  readonly httpRoutes: () => readonly TransportHttpRouteSpec[]
}

function sendHttpError(
  response: ServerResponse,
  status: number,
  code: string,
): void {
  if (response.headersSent) {
    response.destroy()
    return
  }
  const body = JSON.stringify({ error: { code, message: code } })
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

export class TlsListener {
  readonly #options: TlsListenerOptions
  #server: HttpsServer | null = null
  #wss: WebSocketServer | null = null

  constructor(options: TlsListenerOptions) {
    this.#options = options
  }

  get port(): number | undefined {
    const address = this.#server?.address()
    return typeof address === 'object' && address !== null ? address.port : undefined
  }

  async start(): Promise<void> {
    if (this.#server !== null) return
    const { pki, host, port, acl, logger } = this.#options
    const tlsOptions = {
      key: readFileSync(pki.serverKeyPath),
      cert: readFileSync(pki.serverCertPath),
      ca: readFileSync(pki.caCertPath),
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true,
    } as const
    // §7.5: no code path may serve the mTLS listener without verification.
    assertSecureTlsOptions(tlsOptions)
    const server = createHttpsServer(tlsOptions)
    server.on('request', (req, res) => {
      void this.#handleHttp(req, res).catch((error: unknown) => {
        logger.error('[starhive-transport] artifact HTTP failed', {
          error: error instanceof Error ? error.name : 'unknown',
        })
        sendHttpError(res, 500, 'INTERNAL')
      })
    })
    server.on('tlsClientError', (error) => {
      logger.warn('[starhive-transport] TLS client rejected', {
        error: error.message,
      })
    })

    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      this.#handleUpgrade(req, socket as Duplex, head, wss)
    })
    this.#server = server
    this.#wss = wss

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
    const wss = this.#wss
    this.#wss = null
    if (wss !== null) await new Promise<void>((resolve) => wss.close(() => resolve()))
    const server = this.#server
    this.#server = null
    if (server !== null) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  async #handleHttp(
    req: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { acl, admission, logger } = this.#options
    // 1. Path ACL before certificate work (same order as upgrades).
    const resolution = acl.resolveHttp(req.method, req.url)
    if (!resolution.ok) {
      sendHttpError(response, resolution.status, resolution.code)
      return
    }
    const spec = this.#options
      .httpRoutes()
      .find((candidate) =>
        candidate.exact === true
          ? candidate.pathPrefix === resolution.route.path
          : candidate.pathPrefix === resolution.route.pathPrefix,
      )
    if (spec === undefined) {
      sendHttpError(response, 404, 'NOT_FOUND')
      return
    }

    // 2. Certificate/EKU/identity + admission pin.
    const tlsSocket = req.socket as TLSSocket
    const certificate = tlsSocket.getPeerX509Certificate?.()
    const auth = authenticateCertificate(certificate, tlsSocket.getProtocol() ?? 'unknown')
    if (!auth.ok) {
      sendHttpError(response, auth.status, auth.code)
      return
    }
    if (certificate === undefined || certificate === null) {
      sendHttpError(response, 401, 'CLIENT_CERT_REQUIRED')
      return
    }
    const decision = admission.lookup(auth.peer.deviceId as string)
    let approved = decision
    let identityGeneration: number | undefined
    if (spec.authorize !== undefined) {
      // Proof-only routes (identity confirmation) authorize by generation,
      // not by the current enrollment pin.
      const authorization = spec.authorize({ certificate, peer: auth.peer, decision })
      if (!authorization.ok) {
        sendHttpError(response, authorization.status, authorization.code)
        return
      }
      approved = authorization.decision ?? decision
      identityGeneration = authorization.identityGeneration
    } else {
      const admitted = verifyAdmission(decision, certificate, auth.peer)
      if (!admitted.ok) {
        sendHttpError(response, admitted.status, admitted.code)
        return
      }
      approved = admitted.decision
    }
    if (
      approved !== undefined &&
      (approved.approvalState === 'rejected' || approved.approvalState === 'revoked')
    ) {
      sendHttpError(
        response,
        403,
        approved.approvalState === 'rejected' ? 'DEVICE_REJECTED' : 'DEVICE_REVOKED',
      )
      return
    }
    // §7.6: an uninstalled/result-only identity gets the maintenance result
    // path only. Artifact HTTP is ordinary business and never reopens.
    if (isBusinessClosed(approved)) {
      sendHttpError(response, 403, 'RESULT_ONLY_SCOPE')
      return
    }

    // 3. Restricted handler. The event loop stays free for WS dispatch,
    // heartbeats and tty while a bounded blob chunk streams.
    await spec.handler(req, response, {
      deviceId: String(auth.peer.deviceId),
      enrollmentId: approved?.enrollmentId ?? '',
      approvalRevision: approved?.approvalRevision ?? 0,
      approvalState: approved?.approvalState ?? 'pending',
      certificate,
      peer: auth.peer,
      ...(identityGeneration === undefined ? {} : { identityGeneration }),
    })
    logger.info('[starhive-transport] artifact HTTP served', {
      deviceId: auth.peer.deviceId,
      path: req.url?.startsWith('/artifacts/v1/manifest/') === true ? 'manifest' : 'blob',
    })
  }

  #handleUpgrade(
    req: import('node:http').IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    const { acl, admission, registry, logger } = this.#options

    // 1. Exact path ACL before any certificate work.
    const routing = acl.resolveUpgrade(req.url)
    if (!routing.ok) {
      refuseUpgrade(socket, routing.status, routing.code, logger)
      return
    }
    const route: TransportRoute = routing.route
    const channel: TransportChannel = route.channel === 'node' ? 'node' : 'maintenance'

    // 2. Certificate/EKU/identity.
    const tlsSocket = req.socket as TLSSocket
    const certificate = tlsSocket.getPeerX509Certificate?.()
    const auth = authenticateCertificate(certificate, tlsSocket.getProtocol() ?? 'unknown')
    if (!auth.ok) {
      refuseUpgrade(socket, auth.status, auth.code, logger)
      return
    }
    if (certificate === undefined || certificate === null) {
      refuseUpgrade(socket, 401, 'CLIENT_CERT_REQUIRED', logger)
      return
    }

    // 3. Admission + identity pin.
    const decision = admission.lookup(auth.peer.deviceId as string)
    const admitted = verifyAdmission(decision, certificate, auth.peer)
    if (!admitted.ok) {
      refuseUpgrade(socket, admitted.status, admitted.code, logger)
      return
    }

    // 4. Channel capability. `/maintenance` is authorized by trusted persistent
    // admission facts (approved enrollment / active result-only scope) as well
    // as a broker-declared capability, so a cold restart with no `/node`
    // registration cannot lock the supervisor out of repair.
    if (channel === 'maintenance') {
      const capabilities = registry.getCapabilities(auth.peer.deviceId as string)
      if (!maintenanceChannelAllowed(admitted.decision, capabilities)) {
        refuseUpgrade(socket, 403, 'MAINTENANCE_NOT_SUPPORTED', logger)
        return
      }
    } else if (isBusinessClosed(admitted.decision)) {
      // §7.6: after the uninstall capsule phase the business channel is closed
      // permanently; the result-only exception never widens to `/node`.
      refuseUpgrade(socket, 403, 'RESULT_ONLY_SCOPE', logger)
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      this.#options.onConnection(ws, auth.peer, admitted.decision, channel)
    })
  }
}
