import { createHash } from 'node:crypto'

/** sha256 小写十六进制；manifest.sha256 与 digest 比对统一用它。 */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}
