import { X509Certificate } from 'node:crypto'

const DEVICE_SPIFFE_PREFIX = 'spiffe://starhive/device/'
const SAFE_DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface DeviceTlsMaterial {
  keyPem: string
  certPem: string
  caPem: string
  expiresAt: string
}

/** 从设备 X.509 证书中提取唯一 SPIFFE deviceId。 */
export function extractDeviceIdFromCert(certInput: string | X509Certificate): string | undefined {
  let cert: X509Certificate
  try {
    cert = typeof certInput === 'string' ? new X509Certificate(certInput) : certInput
  } catch {
    return undefined
  }
  const raw = cert.subjectAltName ?? ''
  const matched: string[] = []
  for (const entry of raw.split(/,\s*/)) {
    if (!entry.startsWith('URI:')) continue
    const uri = entry.slice(4)
    if (!uri.startsWith(DEVICE_SPIFFE_PREFIX)) continue
    const id = uri.slice(DEVICE_SPIFFE_PREFIX.length)
    if (SAFE_DEVICE_ID_PATTERN.test(id)) matched.push(id)
  }
  return matched.length === 1 ? matched[0] : undefined
}
