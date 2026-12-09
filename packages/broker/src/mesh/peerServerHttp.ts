import type { X509Certificate } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'

import { extractDeviceIdFromCert } from '../shared/tlsMaterial.js'
import { PairingHttpError } from '../workspace/pairing.js'
import type { PeerCertClassification } from '../workspace/tls.js'

export function rejectUpgrade(
  socket: Duplex,
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): void {
  const extra =
    extraHeaders === undefined
      ? ''
      : Object.entries(extraHeaders)
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join('')
  socket.write(`HTTP/1.1 ${status} ${message}\r\n${extra}Connection: close\r\n\r\n`)
  socket.destroy()
}

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw.join(',') : raw
}

export function safeParsePathname(rawUrl: string | undefined): string | undefined {
  try {
    return new URL(rawUrl ?? '/', 'https://localhost').pathname
  } catch {
    return undefined
  }
}

export function readBoundedJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume()
    return Promise.reject(new PairingHttpError(413, 'BAD_REQUEST', 'pairing request body too large'))
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.byteLength
      if (size > maxBytes) {
        chunks.length = 0
        req.destroy()
        finish(() =>
          reject(new PairingHttpError(413, 'BAD_REQUEST', 'pairing request body too large')),
        )
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) {
        finish(() => resolve({}))
        return
      }
      try {
        const parsed = JSON.parse(text) as unknown
        finish(() => resolve(parsed))
      } catch {
        finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', 'invalid JSON body')))
      }
    })
    req.on('aborted', () => {
      finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', 'request aborted')))
    })
    req.on('close', () => {
      if (!req.complete) {
        finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', 'request closed early')))
      }
    })
    req.on('error', err =>
      finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', err.message))),
    )
  })
}

export function classifyPeerFromSocket(
  req: IncomingMessage,
  classifyPeerCert: ((cert: X509Certificate) => PeerCertClassification) | undefined,
  verifyPeerCert: ((cert: X509Certificate) => string | undefined) | undefined,
  isRevoked: (deviceId: string) => boolean,
  allowLegacyCa: boolean,
): PeerCertClassification {
  const tlsSocket = req.socket as TLSSocket
  if (typeof tlsSocket.getPeerX509Certificate !== 'function') return { status: 'invalid' }
  const peerCert = tlsSocket.getPeerX509Certificate()
  if (peerCert === undefined) return { status: 'invalid' }
  if (classifyPeerCert !== undefined) {
    const res = classifyPeerCert(peerCert)
    if (res.status !== 'invalid') return res
    if (!allowLegacyCa || !tlsSocket.authorized) return { status: 'invalid' }
  } else if (verifyPeerCert !== undefined) {
    const verifiedId = verifyPeerCert(peerCert)
    if (verifiedId !== undefined) {
      return isRevoked(verifiedId)
        ? { status: 'revoked', deviceId: verifiedId }
        : { status: 'ok', deviceId: verifiedId }
    }
    if (!allowLegacyCa || !tlsSocket.authorized) return { status: 'invalid' }
  }
  const legacyId = extractDeviceIdFromCert(peerCert)
  if (legacyId === undefined) return { status: 'invalid' }
  return isRevoked(legacyId)
    ? { status: 'revoked', deviceId: legacyId }
    : { status: 'ok', deviceId: legacyId }
}
