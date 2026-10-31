/**
 * One-time retirement of control-held device SSH material (WP14a, design §11.3).
 *
 * Retired device SSH registration left three artifacts that must not survive:
 *
 * - `<pki>/device-hostkeys` — TOFU known_hosts shared by password/key targets;
 * - `<pki>/device-cred.key` — AES-256-GCM key for stored SSH passwords;
 * - `<pki>/devices/<id>/<name>.key` — private-key copies control generated for
 *   SCP-delivered identities (new devices own their keys).
 *
 * The two tables that held ciphertext/targets are dropped by migration
 * `devices/0008-retire-ssh-registration`. This hook removes only those exact
 * file classes (never a directory tree) and writes one secret-free audit row.
 *
 * @module @starhive/control/devices/retire-legacy
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { StoreService } from '../core/store/index.js'

const HOST_KEYS_FILE = 'device-hostkeys'
const CREDENTIAL_KEY_FILE = 'device-cred.key'
const DEVICE_KEY_DIR = 'devices'

export interface RetiredSshMaterial {
  readonly files: readonly string[]
  readonly deviceKeys: number
}

function removeFile(path: string, removed: string[], label: string): void {
  if (!existsSync(path)) return
  rmSync(path, { force: true })
  removed.push(label)
}

function removeDevicePrivateKeys(pkiDir: string): number {
  const root = join(pkiDir, DEVICE_KEY_DIR)
  if (!existsSync(root)) return 0
  let removed = 0
  for (const device of readdirSync(root, { withFileTypes: true })) {
    if (!device.isDirectory()) continue
    const directory = join(root, device.name)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.key')) continue
      rmSync(join(directory, entry.name), { force: true })
      removed += 1
    }
  }
  return removed
}

/**
 * Remove retired material and audit it once. Missing files are a no-op; the
 * audit row is written only when something was actually removed so a clean
 * install does not accumulate duplicate rows on every boot.
 */
export function retireLegacySshMaterial(options: {
  readonly store: StoreService
  readonly pkiDir: string
  readonly now?: () => Date
}): RetiredSshMaterial {
  const files: string[] = []
  removeFile(join(options.pkiDir, HOST_KEYS_FILE), files, HOST_KEYS_FILE)
  removeFile(join(options.pkiDir, CREDENTIAL_KEY_FILE), files, CREDENTIAL_KEY_FILE)
  const deviceKeys = removeDevicePrivateKeys(options.pkiDir)
  if (files.length === 0 && deviceKeys === 0) return { files: [], deviceKeys: 0 }

  const at = (options.now?.() ?? new Date()).toISOString()
  options.store.withTx(() => {
    options.store.audit(
      'system:devices',
      'device.ssh-registration.retired',
      'repository:devices',
      {
        retiredAt: at,
        files,
        deviceKeys,
        note: 'device SSH registration retired; no password, hash or private key retained',
      },
    )
  })
  return { files, deviceKeys }
}
