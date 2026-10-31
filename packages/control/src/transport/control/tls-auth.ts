/**
 * TLS peer authentication for `ControlTransportServer` (oracle-plan §8.1).
 *
 * TLS itself enforces `requestCert/rejectUnauthorized` before this code runs.
 * These helpers turn the presented X.509 certificate into a typed
 * {@link SecurePeerIdentity} and apply the admission/pin checks. They are pure
 * except for the socket writer in {@link refuseUpgrade}.
 *
 * @module @starhive/control/transport/control/tls-auth
 */
import type { Duplex } from 'node:stream'
import type { X509Certificate } from 'node:crypto'
import { deviceIdSchema, type DeviceId } from '@starhive/contracts'
import {
  commonNameFromCertificate,
  deviceIdFromCertificate,
  hasExtendedKeyUsage,
  isCertificateTimeValid,
  spkiSha256,
} from '../pki.js'
import type {
  AdmissionDecision,
  SecurePeerIdentity,
  SecureTransportLogger,
} from './types.js'

export type CertificateAuthResult =
  | { readonly ok: true; readonly peer: SecurePeerIdentity }
  | { readonly ok: false; readonly status: number; readonly code: string }

/**
 * Validate certificate time/EKU/identity and build the immutable peer facts.
 * The CN must independently agree with the URI SAN.
 */
export function authenticateCertificate(
  certificate: X509Certificate | undefined | null,
  tlsVersion: string,
): CertificateAuthResult {
  if (certificate === undefined || certificate === null) {
    return { ok: false, status: 401, code: 'CLIENT_CERT_REQUIRED' }
  }
  if (!isCertificateTimeValid(certificate)) {
    return { ok: false, status: 403, code: 'CERTIFICATE_EXPIRED' }
  }
  if (!hasExtendedKeyUsage(certificate, 'clientAuth')) {
    return { ok: false, status: 403, code: 'EKU_MISMATCH' }
  }
  const rawDeviceId = deviceIdFromCertificate(certificate)
  if (rawDeviceId === undefined) {
    return { ok: false, status: 403, code: 'IDENTITY_MISMATCH' }
  }
  const parsedDeviceId = deviceIdSchema.safeParse(rawDeviceId)
  if (!parsedDeviceId.success) {
    return { ok: false, status: 403, code: 'IDENTITY_MISMATCH' }
  }
  const deviceId = parsedDeviceId.data
  if (commonNameFromCertificate(certificate) !== deviceId) {
    return { ok: false, status: 403, code: 'IDENTITY_MISMATCH' }
  }
  const spki = spkiSha256(certificate)
  return {
    ok: true,
    peer: {
      subject: certificate.subject,
      serial: certificate.serialNumber,
      notBefore: new Date(certificate.validFrom).toISOString(),
      notAfter: new Date(certificate.validTo).toISOString(),
      spkiSha256: spki,
      deviceId,
      tlsVersion,
    },
  }
}

/** Admission state and identity pin for the authenticated device. */
export function verifyAdmission(
  decision: AdmissionDecision | undefined,
  certificate: X509Certificate,
  peer: SecurePeerIdentity,
  now = Date.now(),
): { readonly ok: true; readonly decision: AdmissionDecision } | {
  readonly ok: false
  readonly status: number
  readonly code: string
} {
  if (decision === undefined) {
    return { ok: false, status: 403, code: 'UNKNOWN_DEVICE' }
  }
  if (decision.approvalState === 'rejected' || decision.approvalState === 'revoked') {
    return {
      ok: false,
      status: 403,
      code: decision.approvalState === 'rejected' ? 'DEVICE_REJECTED' : 'DEVICE_REVOKED',
    }
  }
  if (decision.spkiSha256 !== undefined && decision.spkiSha256 !== peer.spkiSha256) {
    // §7.5 overlap: a certificate just rotated out stays accepted only inside
    // its explicit window. An absent/expired alternate is a hard mismatch.
    const alternate = decision.alternateSpki?.find(
      (candidate) =>
        candidate.spkiSha256 === peer.spkiSha256 &&
        Date.parse(candidate.validUntil) > now &&
        (candidate.serial === undefined || candidate.serial === certificate.serialNumber),
    )
    if (alternate === undefined) {
      return { ok: false, status: 403, code: 'IDENTITY_MISMATCH' }
    }
  }
  if (decision.serial !== undefined && decision.serial !== certificate.serialNumber) {
    const alternateSerial = decision.alternateSpki?.find(
      (candidate) =>
        candidate.spkiSha256 === peer.spkiSha256 &&
        candidate.serial === certificate.serialNumber &&
        Date.parse(candidate.validUntil) > now,
    )
    if (alternateSerial === undefined) {
      return { ok: false, status: 403, code: 'IDENTITY_MISMATCH' }
    }
  }
  return { ok: true, decision }
}

/** True when a registration declared the maintenance capability. */
export function supportsMaintenance(
  capabilities: Record<string, unknown> | undefined,
): boolean {
  if (capabilities === undefined) return false
  const value = capabilities.maintenance
  return value === true || (typeof value === 'object' && value !== null)
}

/**
 * Maintenance capability gate.
 *
 * The broker may declare `capabilities.maintenance` on `/node`, but the
 * maintenance channel must survive a control cold restart that lost the
 * in-memory registry (and a broker that never comes back). Trusted persistent
 * admission facts are therefore sufficient: an approved enrollment, or an
 * active uninstall result-only scope, may open `/maintenance` to repair or
 * re-deliver its scoped result. This never widens `/node` or artifact access.
 */
export function maintenanceChannelAllowed(
  decision: AdmissionDecision | undefined,
  capabilities: Record<string, unknown> | undefined,
): boolean {
  if (supportsMaintenance(capabilities)) return true
  if (decision === undefined) return false
  if (decision.approvalState === 'approved') return true
  return activeResultOnly(decision) !== undefined
}

/** True while an uninstall result-only scope is still inside its expiry. */
export function activeResultOnly(
  decision: AdmissionDecision | undefined,
  now = Date.now(),
): { readonly operationId: string; readonly expiresAt: string } | undefined {
  const scope = decision?.resultOnly
  if (scope === undefined) return undefined
  return Date.parse(scope.expiresAt) > now ? scope : undefined
}

/**
 * True when ordinary business traffic is closed for this identity: either the
 * uninstall result-only window is active, or a committed uninstall closed the
 * identity permanently. `/maintenance` is still reachable for the handshake
 * and the scoped result only; `/node` and artifact HTTP are refused.
 */
export function isBusinessClosed(
  decision: AdmissionDecision | undefined,
  now = Date.now(),
): boolean {
  if (decision === undefined) return false
  void now
  // A started uninstall never reopens business, even after the receipt window
  // expires; only the result re-delivery itself becomes impossible.
  return decision.businessClosedAt !== undefined || decision.resultOnly !== undefined
}

/** Write an HTTP-shaped refusal on the raw upgrade socket, then destroy it. */
export function refuseUpgrade(
  socket: Duplex,
  status: number,
  code: string,
  logger: SecureTransportLogger,
): void {
  logger.warn('[starhive-transport] upgrade refused', { status, code })
  const body = JSON.stringify({ ok: false, code })
  try {
    socket.write(
      `HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    )
  } catch {
    // socket may already be gone
  }
  socket.destroy()
}

/** Device id binding used by tests and diagnostics. */
export { type DeviceId }
