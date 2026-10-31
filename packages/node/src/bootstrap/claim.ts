/**
 * Claim-result verification (gateway-plan §2.2 step 7).
 *
 * Control returns only public material, but the device still re-checks it
 * against the out-of-band descriptor and its own private key: CA/instance/
 * route/pin equality, certificate chain and key match, clientAuth EKU, SAN,
 * and the operation-scoped install grant.
 *
 * @module @starhive/node/bootstrap/claim
 */
import { X509Certificate } from 'node:crypto'
import type {
  BootstrapClaimResult,
  BootstrapPublicDescriptor,
} from '@starhive/contracts'
import { BootstrapClientError } from './errors.js'
import { sha256Hex, type TrustedDescriptor } from './transport.js'
import type { BootstrapIdentity } from './state.js'

const CLIENT_AUTH_EKU = '1.3.6.1.5.5.7.3.2'
const SHA256_PATTERN = /^[0-9a-f]{64}$/

function trustMismatch(message: string): never {
  throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', message)
}

export function validateClaimResult(
  claim: BootstrapClaimResult,
  trusted: TrustedDescriptor,
  identity: BootstrapIdentity,
  nowMs = Date.now(),
): BootstrapClaimResult {
  const descriptor: BootstrapPublicDescriptor = trusted.descriptor
  const config = claim.config

  if (config.controlInstanceId !== descriptor.instanceId) trustMismatch('config instance does not match')
  if (config.routeId !== descriptor.routeId) trustMismatch('config route does not match')
  if (config.caPemSha256 !== descriptor.caPemSha256) trustMismatch('config CA digest does not match')
  if (config.bootstrapServerSpkiSha256 !== descriptor.bootstrapServerSpkiSha256) {
    trustMismatch('config bootstrap pin does not match')
  }
  if (config.mtlsUrl !== descriptor.mtlsUrl) trustMismatch('config mTLS endpoint does not match')

  if (sha256Hex(claim.caBundle) !== descriptor.caPemSha256) {
    trustMismatch('returned CA bundle does not match the descriptor')
  }
  let ca: X509Certificate
  try {
    ca = new X509Certificate(claim.caBundle)
  } catch {
    trustMismatch('returned CA bundle is not a certificate')
  }

  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(claim.certificate)
  } catch {
    trustMismatch('issued certificate is not valid PEM')
  }
  let spkiDer: Buffer
  try {
    spkiDer = certificate.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  } catch {
    trustMismatch('issued certificate has no usable public key')
  }
  if (sha256Hex(spkiDer) !== identity.spkiSha256) {
    trustMismatch('issued certificate does not match the local device key')
  }
  try {
    if (!certificate.checkIssued(ca) || !certificate.verify(ca.publicKey)) {
      trustMismatch('issued certificate is not signed by the descriptor CA')
    }
  } catch {
    trustMismatch('issued certificate chain could not be verified')
  }
  if (!certificate.keyUsage.includes(CLIENT_AUTH_EKU)) {
    trustMismatch('issued certificate is not a clientAuth certificate')
  }
  if (!(certificate.subjectAltName ?? '').includes(`URI:urn:starhive:device:${claim.deviceId}`)) {
    trustMismatch('issued certificate SAN does not bind the device id')
  }

  const grant = claim.initialReleaseGrant
  if (grant.scope !== 'install') trustMismatch('grant scope is not install')
  if (grant.deviceId !== claim.deviceId || grant.enrollmentId !== claim.enrollmentId) {
    trustMismatch('grant does not match the claim')
  }
  if (grant.releaseDigest !== null && !SHA256_PATTERN.test(grant.releaseDigest)) {
    trustMismatch('grant release digest is invalid')
  }
  const expiresAt = Date.parse(grant.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
    trustMismatch('grant has expired')
  }
  return claim
}
