/**
 * Gateway-only SSH host trust (gateway-plan §4, §8.3, §9.1).
 *
 * `ssh-managed` gateways never use the interactive user's `~/.ssh/config` or
 * the device `device-hostkeys` file. Control owns one file,
 * `<STARHIVE_HOME>/gateways/known_hosts` (0600, parent 0700), and applies TOFU:
 *
 *   - first contact records every scanned key type;
 *   - a later scan whose material differs is rejected **before** any SSH client
 *     starts (`HOST_KEY_CHANGED`);
 *   - an optionally pinned fingerprint must match the stored key.
 *
 * The gateway owns this implementation (not `transport/known-hosts`): the
 * device adapter is being retired and the two files/policies must not share a
 * code path that could silently mix trust.
 *
 * @module @starhive/control/gateways/known-hosts
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

const KEY_PREFERENCE = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
] as const

export interface ScannedHostKey {
  readonly type: string
  readonly base64: string
}

export interface HostKeyRegistration {
  /** `registered`: first contact wrote the keys; `existing`: identical set. */
  readonly status: 'registered' | 'existing' | 'changed'
  /** `SHA256:...` of the preferred key (ed25519 first). */
  readonly fingerprint?: string
  readonly keyTypes: string[]
  /** Types whose material differs from the stored entry. */
  readonly changedTypes: string[]
}

/** `host` for port 22, `[host]:port` otherwise (OpenSSH known_hosts form). */
export function knownHostEntry(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`
}

/** OpenSSH-style `SHA256:` fingerprint of one key blob. */
export function hostKeyFingerprint(base64: string): string {
  const digest = createHash('sha256').update(Buffer.from(base64, 'base64')).digest('base64')
  return `SHA256:${digest.replace(/=+$/, '')}`
}

function preferenceIndex(type: string): number {
  const index = KEY_PREFERENCE.indexOf(type as (typeof KEY_PREFERENCE)[number])
  return index === -1 ? KEY_PREFERENCE.length : index
}

function preferred(keys: readonly ScannedHostKey[]): ScannedHostKey | undefined {
  return [...keys].sort((a, b) => preferenceIndex(a.type) - preferenceIndex(b.type))[0]
}

/** Parse the three-column known_hosts / keyscan line format. */
export function parseHostKeyLines(text: string): Array<{ host: string } & ScannedHostKey> {
  const keys: Array<{ host: string } & ScannedHostKey> = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const [host, type, base64] = trimmed.split(/\s+/)
    if (host === undefined || type === undefined || base64 === undefined) continue
    keys.push({ host, type, base64 })
  }
  return keys
}

function matches(
  stored: readonly ScannedHostKey[],
  scanned: readonly ScannedHostKey[],
): { changedTypes: string[]; shared: number } {
  const scannedByType = new Map(scanned.map((key) => [key.type, key.base64]))
  const storedByType = new Map(stored.map((key) => [key.type, key.base64]))
  const changedTypes: string[] = []
  let shared = 0
  for (const [type, base64] of storedByType) {
    const current = scannedByType.get(type)
    if (current === undefined) continue
    if (current === base64) shared += 1
    else changedTypes.push(type)
  }
  return { changedTypes, shared }
}

export interface GatewayKnownHostsOptions {
  readonly file: string
  readonly sshKeyscanBinary?: string
  readonly timeoutMs?: number
}

/** Owns one gateway known_hosts file. */
export class GatewayKnownHostsStore {
  readonly file: string
  readonly #sshKeyscanBinary: string
  readonly #timeoutMs: number

  constructor(options: GatewayKnownHostsOptions) {
    this.file = options.file
    this.#sshKeyscanBinary = options.sshKeyscanBinary ?? 'ssh-keyscan'
    this.#timeoutMs = options.timeoutMs ?? 10_000
  }

  /** Create the file at 0600 and its parent at 0700 when absent. */
  ensureFile(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    chmodSync(dirname(this.file), 0o700)
    if (!existsSync(this.file)) {
      writeFileSync(this.file, '', { mode: 0o600, flag: 'wx' })
    }
    chmodSync(this.file, 0o600)
    if ((statSync(this.file).mode & 0o777) !== 0o600) {
      throw new Error(`gateway known_hosts is not 0600: ${this.file}`)
    }
  }

  /** Scan every host key the target offers (`ssh-keyscan`). */
  scan(host: string, port: number): Promise<ScannedHostKey[]> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(
        this.#sshKeyscanBinary,
        ['-T', '5', '-p', String(port), host],
        { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
      )
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGKILL')
        reject(new Error('ssh-keyscan timed out'))
      }, this.#timeoutMs)
      timer.unref?.()
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 8 * 1024) stderr += chunk.toString('utf8')
      })
      child.on('error', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error('ssh-keyscan could not run'))
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code !== 0) {
          reject(new Error(`ssh-keyscan failed with code ${code ?? 1}`))
          return
        }
        resolvePromise(parseHostKeyLines(stdout).map(({ type, base64 }) => ({ type, base64 })))
      })
    })
  }

  /**
   * TOFU registration for one normalized host:port. The file is only rewritten
   * on first contact (temp + rename, 0600); a conflicting key never rewrites.
   */
  async register(host: string, port: number): Promise<HostKeyRegistration> {
    this.ensureFile()
    const scanned = await this.scan(host, port)
    if (scanned.length === 0) {
      throw new Error('the gateway host offered no host key')
    }
    const entry = knownHostEntry(host, port)
    const lines = parseHostKeyLines(readFileSync(this.file, 'utf8'))
    const stored = lines.filter((line) => line.host === entry)

    if (stored.length === 0) {
      const keys = [...scanned].sort((a, b) => preferenceIndex(a.type) - preferenceIndex(b.type))
      const text =
        lines
          .map((line) => `${line.host} ${line.type} ${line.base64}`)
          .concat(keys.map((key) => `${entry} ${key.type} ${key.base64}`))
          .join('\n') + '\n'
      this.#writeAtomically(text)
      const first = preferred(scanned)
      return {
        status: 'registered',
        ...(first === undefined ? {} : { fingerprint: hostKeyFingerprint(first.base64) }),
        keyTypes: keys.map((key) => key.type),
        changedTypes: [],
      }
    }

    const { changedTypes, shared } = matches(stored, scanned)
    const first = preferred(stored)
    if (changedTypes.length > 0 || shared === 0) {
      return {
        status: 'changed',
        ...(first === undefined ? {} : { fingerprint: hostKeyFingerprint(first.base64) }),
        keyTypes: stored.map((key) => key.type),
        changedTypes:
          changedTypes.length > 0 ? changedTypes : stored.map((key) => key.type),
      }
    }
    return {
      status: 'existing',
      ...(first === undefined ? {} : { fingerprint: hostKeyFingerprint(first.base64) }),
      keyTypes: stored.map((key) => key.type),
      changedTypes: [],
    }
  }

  /**
   * TOFU + optional pin. Throws stable codes used by the SSH provisioner:
   * `HOST_KEY_CHANGED` (never auto-rewritten) and `HOST_KEY_UNVERIFIED`.
   */
  async verify(
    host: string,
    port: number,
    pinnedFingerprint?: string,
  ): Promise<HostKeyRegistration> {
    this.ensureFile()
    const registration = await this.register(host, port)
    if (registration.status === 'changed') {
      throw new GatewayHostKeyError(
        'HOST_KEY_CHANGED',
        `the gateway host key for ${knownHostEntry(host, port)} changed; refusing to connect`,
      )
    }
    if (pinnedFingerprint !== undefined) {
      if (registration.fingerprint === undefined) {
        throw new GatewayHostKeyError(
          'HOST_KEY_UNVERIFIED',
          'the gateway host offered no usable host key',
        )
      }
      if (registration.fingerprint !== pinnedFingerprint) {
        throw new GatewayHostKeyError(
          'HOST_KEY_UNVERIFIED',
          'the gateway host key does not match the pinned fingerprint',
        )
      }
    }
    return registration
  }

  #writeAtomically(text: string): void {
    const directory = dirname(this.file)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temp = `${this.file}.${process.pid}.tmp`
    try {
      writeFileSync(temp, text, { mode: 0o600, flag: 'wx' })
      chmodSync(temp, 0o600)
      renameSync(temp, this.file)
    } finally {
      rmSync(temp, { force: true })
    }
  }
}

/** Stable failure for host-trust problems (mapped to a closed DTO code). */
export class GatewayHostKeyError extends Error {
  readonly code: 'HOST_KEY_CHANGED' | 'HOST_KEY_UNVERIFIED'

  constructor(code: 'HOST_KEY_CHANGED' | 'HOST_KEY_UNVERIFIED', message: string) {
    super(message)
    this.name = 'GatewayHostKeyError'
    this.code = code
  }
}
