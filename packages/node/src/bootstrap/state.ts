/**
 * Device-local install slot and bootstrap identity (gateway-plan §2.2, §5).
 *
 * The slot root is `$HOME/.local/share/starhive-broker` (overridable through
 * `STARHIVE_BROKER_ROOT`, used only by tests). Ownership is proven by the
 * two-line `install-owner` marker written by install.sh; anything non-empty
 * without that marker is never adopted.
 *
 * `installId`, `attemptId` and the P-256 key are created once with 0700/0600,
 * atomic write + fsync, and are never silently regenerated: a rerun must resume
 * the same claim and the same device identity.
 *
 * @module @starhive/node/bootstrap/state
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { canonicalJson } from '@starhive/contracts'
import { BootstrapClientError } from './errors.js'

export const INSTALL_OWNER_SCHEMA_VERSION = '1'
export const INSTALL_LOCK_DIR = '.install.lock'
export const BOOTSTRAP_STATE_DIR = 'state/bootstrap'
export const INSTALL_ID_FILE = 'install-id'
export const ATTEMPT_ID_FILE = 'attempt-id'
export const DEVICE_KEY_FILE = 'device.key'
export const CLAIM_CACHE_FILE = 'claim-result.json'
export const REPAIR_CANDIDATE_FILE = 'repair-candidate.json'
export const REPAIR_CANDIDATE_KEY_FILE = 'repair-candidate.key'
export const REPAIR_CLAIM_CACHE_FILE = 'repair-claim-result.json'
export const REPAIR_CANDIDATE_SCHEMA_VERSION = 1 as const

const ID_PATTERN = /^[a-z0-9]{8,64}$/
const MAX_SMALL_FILE_BYTES = 1024 * 1024

export interface BootstrapLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

export interface BootstrapIdentity {
  readonly installId: string
  readonly attemptId: string
  readonly privateKeyPem: string
  readonly privateKey: KeyObject
  readonly publicKey: KeyObject
  readonly spkiDer: Buffer
  readonly spkiSha256: string
}

export interface InstallLock {
  release(): void
}

/** Standard root; an explicit override exists only for local tests/repair. */
export function resolveDataDir(override?: string): string {
  const root = override ?? process.env.STARHIVE_BROKER_ROOT ?? join(homedir(), '.local', 'share', 'starhive-broker')
  const absolute = resolve(root)
  if (absolute === '/' || absolute === homedir()) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', 'refusing an unsafe install root')
  }
  return absolute
}

function assertOwned(path: string, label: string): void {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', `${label} must not be a symlink`)
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', `${label} is not owned by this user`)
  }
}

function assertPrivateDirectory(path: string, label: string): void {
  const stat = lstatSync(path)
  if (!stat.isDirectory()) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', `${label} is not a directory`)
  }
  assertOwned(path, label)
  if ((stat.mode & 0o077) !== 0) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', `${label} permissions are not private`)
  }
}

/** Create our own directory with 0700; existing directories are verified. */
export function ensurePrivateDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    chmodSync(path, 0o700)
  }
  assertPrivateDirectory(path, path)
}

function ensureOwnedDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
  }
  assertPrivateDirectory(path, path)
}

export function fsyncDirectory(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Same-directory temporary file, fsync, rename, fsync directory. */
export function atomicWriteFile(path: string, data: Buffer | string, mode = 0o600): void {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const fd = openSync(temporary, 'wx', mode)
  try {
    if (typeof data === 'string') writeSync(fd, data)
    else writeSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  fsyncDirectory(directory)
}

export function atomicWriteJson(path: string, value: unknown, mode = 0o600): void {
  atomicWriteFile(path, `${canonicalJson(value)}\n`, mode)
}

/** Atomically replace a relative symlink. */
export function atomicSymlink(target: string, linkPath: string): void {
  const directory = dirname(linkPath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = `${linkPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  symlinkSync(target, temporary)
  try {
    renameSync(temporary, linkPath)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  fsyncDirectory(directory)
}

export function readSmallFile(path: string, maxBytes = MAX_SMALL_FILE_BYTES): Buffer {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', `${path} is not a regular file`)
  }
  if (stat.size > maxBytes) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', `${path} is too large`)
  }
  return readFileSync(path)
}

function readId(path: string): string | undefined {
  if (!existsSync(path)) return undefined
  const value = readSmallFile(path, 256).toString('utf8').trim()
  if (!ID_PATTERN.test(value)) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', `${path} is not a valid install id`)
  }
  return value
}

function createId(path: string): string {
  const value = randomBytes(16).toString('hex')
  atomicWriteFile(path, `${value}\n`, 0o600)
  return value
}

function loadOrCreateId(path: string): string {
  return readId(path) ?? createId(path)
}

/** Parse and validate the two-line owner marker. */
export function readOwnerMarker(dataDir: string): string | undefined {
  const path = join(dataDir, 'install-owner')
  if (!existsSync(path)) return undefined
  assertOwned(path, 'install-owner')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', 'install-owner is not a regular file')
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', 'install-owner permissions are not private')
  }
  const lines = readSmallFile(path, 512).toString('utf8').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length !== 2 || lines[0] !== INSTALL_OWNER_SCHEMA_VERSION) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', 'install-owner is malformed')
  }
  const instanceId = lines[1]
  if (instanceId === undefined || !/^ci_[a-z0-9]{16,64}$/.test(instanceId)) {
    throw new BootstrapClientError('INSTALL_SLOT_CONFLICT', 'install-owner is malformed')
  }
  return instanceId
}

function writeOwnerMarker(dataDir: string, instanceId: string): void {
  atomicWriteFile(
    join(dataDir, 'install-owner'),
    `${INSTALL_OWNER_SCHEMA_VERSION}\n${instanceId}\n`,
    0o600,
  )
}

/**
 * Establish or verify the install slot. An empty root is initialized for this
 * control instance; a non-empty directory without a marker is never adopted.
 */
export function ensureInstallSlot(dataDir: string, instanceId: string): void {
  if (existsSync(dataDir)) {
    assertPrivateDirectory(dataDir, 'install root')
    const existing = readOwnerMarker(dataDir)
    if (existing !== undefined) {
      if (existing !== instanceId) {
        throw new BootstrapClientError(
          'INSTALL_SLOT_CONFLICT',
          'install slot belongs to another control instance',
        )
      }
      return
    }
    const entries = readdirSync(dataDir)
    if (entries.length > 0) {
      throw new BootstrapClientError(
        'INSTALL_SLOT_CONFLICT',
        'install directory is not empty and has no owner marker',
      )
    }
  } else {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    assertPrivateDirectory(dataDir, 'install root')
  }
  writeOwnerMarker(dataDir, instanceId)
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** One installer per slot; a stale PID from a crashed run is reclaimed. */
export function acquireInstallLock(dataDir: string): InstallLock {
  const lockDir = join(dataDir, INSTALL_LOCK_DIR)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lockDir, { mode: 0o700 })
      atomicWriteFile(join(lockDir, 'pid'), `${process.pid}\n`, 0o600)
      return {
        release: () => {
          rmSync(lockDir, { recursive: true, force: true })
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const pidPath = join(lockDir, 'pid')
      let pid = 0
      try {
        pid = Number(readFileSync(pidPath, 'utf8').trim())
      } catch {
        pid = 0
      }
      if (processAlive(pid)) {
        throw new BootstrapClientError('INSTALL_LOCKED', 'another install is running')
      }
      rmSync(lockDir, { recursive: true, force: true })
    }
  }
  throw new BootstrapClientError('INSTALL_LOCKED', 'could not acquire the install lock')
}

function loadDeviceKey(path: string): { privateKey: KeyObject; privateKeyPem: string } {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'device key is not a regular file')
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'device key permissions are not private')
  }
  const pem = readSmallFile(path, 16 * 1024).toString('utf8')
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(pem)
  } catch {
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'device key is not valid PEM')
  }
  assertP256(privateKey)
  return { privateKey, privateKeyPem: pem }
}

function loadOrCreateDeviceKey(path: string): { privateKey: KeyObject; privateKeyPem: string } {
  if (existsSync(path)) return loadDeviceKey(path)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  atomicWriteFile(path, pem, 0o600)
  return { privateKey, privateKeyPem: pem }
}

function assertP256(key: KeyObject): void {
  if (key.asymmetricKeyType !== 'ec') {
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'device key is not EC')
  }
  const curve = key.asymmetricKeyDetails?.namedCurve
  if (curve !== 'prime256v1') {
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'device key is not P-256')
  }
}

export function spkiSha256(spkiDer: Buffer): string {
  return createHash('sha256').update(spkiDer).digest('hex')
}

/** Create or recover the one device identity for this install slot. */
export function loadOrCreateIdentity(dataDir: string): BootstrapIdentity {
  const stateDir = join(dataDir, BOOTSTRAP_STATE_DIR)
  ensureOwnedDir(stateDir)
  const installId = loadOrCreateId(join(stateDir, INSTALL_ID_FILE))
  const attemptId = loadOrCreateId(join(stateDir, ATTEMPT_ID_FILE))
  const { privateKey, privateKeyPem } = loadOrCreateDeviceKey(join(stateDir, DEVICE_KEY_FILE))
  const publicKey = createPublicKey(privateKey)
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  return {
    installId,
    attemptId,
    privateKeyPem,
    privateKey,
    publicKey,
    spkiDer,
    spkiSha256: spkiSha256(spkiDer),
  }
}

/**
 * Repair identity candidate journal (§7.5).
 *
 * A repair mints a fresh attempt id and P-256 key, but persists them **before**
 * any network request. A lost response or a crash therefore resumes the same
 * attempt instead of minting a second identity that control cannot match to the
 * original approved enrollment. The candidate is separate from the current
 * `attempt-id`/`device.key`; only a validated recovery claim promotes it.
 */
export interface RepairCandidate {
  readonly identity: BootstrapIdentity
  readonly createdAt: string
  /** True when this call minted a new candidate instead of resuming one. */
  readonly created: boolean
}

interface RepairCandidateJournal {
  readonly schemaVersion: typeof REPAIR_CANDIDATE_SCHEMA_VERSION
  readonly controlInstanceId: string
  readonly installId: string
  readonly attemptId: string
  readonly createdAt: string
  readonly updatedAt: string
}

function repairCandidateJournalPath(dataDir: string): string {
  return join(dataDir, BOOTSTRAP_STATE_DIR, REPAIR_CANDIDATE_FILE)
}

function repairCandidateKeyPath(dataDir: string): string {
  return join(dataDir, BOOTSTRAP_STATE_DIR, REPAIR_CANDIDATE_KEY_FILE)
}

function readRepairCandidateJournal(dataDir: string): RepairCandidateJournal | undefined {
  const path = repairCandidateJournalPath(dataDir)
  if (!existsSync(path)) return undefined
  let value: unknown
  try {
    value = JSON.parse(readSmallFile(path, 16 * 1024).toString('utf8'))
  } catch (error) {
    if (error instanceof BootstrapClientError) throw error
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'repair candidate journal is not JSON')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'repair candidate journal is malformed')
  }
  const record = value as Record<string, unknown>
  if (
    record.schemaVersion !== REPAIR_CANDIDATE_SCHEMA_VERSION ||
    typeof record.controlInstanceId !== 'string' ||
    typeof record.installId !== 'string' ||
    typeof record.attemptId !== 'string' ||
    !ID_PATTERN.test(record.attemptId) ||
    typeof record.createdAt !== 'string' ||
    typeof record.updatedAt !== 'string'
  ) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'repair candidate journal is malformed')
  }
  return record as unknown as RepairCandidateJournal
}

function writeRepairCandidateJournal(
  dataDir: string,
  journal: RepairCandidateJournal,
): void {
  atomicWriteJson(repairCandidateJournalPath(dataDir), journal, 0o600)
}

function identityFromKey(
  installId: string,
  attemptId: string,
  key: { privateKey: KeyObject; privateKeyPem: string },
): BootstrapIdentity {
  const publicKey = createPublicKey(key.privateKey)
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  return {
    installId,
    attemptId,
    privateKeyPem: key.privateKeyPem,
    privateKey: key.privateKey,
    publicKey,
    spkiDer,
    spkiSha256: spkiSha256(spkiDer),
  }
}

/**
 * Load the persisted repair candidate or mint and persist a new one. The key
 * and journal are written before the caller may contact control.
 */
export function loadOrCreateRepairCandidate(
  dataDir: string,
  controlInstanceId: string,
  now: () => number = Date.now,
): RepairCandidate {
  const stateDir = join(dataDir, BOOTSTRAP_STATE_DIR)
  if (!existsSync(stateDir)) {
    throw new BootstrapClientError(
      'IDENTITY_CORRUPT',
      'repair requires an existing install slot',
    )
  }
  assertPrivateDirectory(stateDir, 'bootstrap state')
  const installId = readId(join(stateDir, INSTALL_ID_FILE))
  if (installId === undefined) {
    throw new BootstrapClientError(
      'IDENTITY_CORRUPT',
      'repair requires the original install id',
    )
  }
  const journal = readRepairCandidateJournal(dataDir)
  const keyPath = repairCandidateKeyPath(dataDir)
  const hasKey = existsSync(keyPath)

  if (journal !== undefined && !hasKey) {
    throw new BootstrapClientError(
      'IDENTITY_CORRUPT',
      'repair candidate key is missing; refusing to mint a second identity',
    )
  }
  if (journal !== undefined) {
    if (journal.installId !== installId) {
      throw new BootstrapClientError(
        'IDENTITY_CORRUPT',
        'repair candidate belongs to another install slot',
      )
    }
    if (journal.controlInstanceId !== controlInstanceId) {
      throw new BootstrapClientError(
        'IDENTITY_CORRUPT',
        'repair candidate belongs to another control instance',
      )
    }
    return {
      identity: identityFromKey(installId, journal.attemptId, loadDeviceKey(keyPath)),
      createdAt: journal.createdAt,
      created: false,
    }
  }

  // No journal: mint a new key, or adopt a key orphaned by a crash between the
  // key write and the journal write (no request can have been sent yet).
  const key = hasKey ? loadDeviceKey(keyPath) : generateRepairKey(keyPath)
  const timestamp = new Date(now()).toISOString()
  const attemptId = randomBytes(16).toString('hex')
  writeRepairCandidateJournal(dataDir, {
    schemaVersion: REPAIR_CANDIDATE_SCHEMA_VERSION,
    controlInstanceId,
    installId,
    attemptId,
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  return {
    identity: identityFromKey(installId, attemptId, key),
    createdAt: timestamp,
    created: true,
  }
}

function generateRepairKey(path: string): {
  privateKey: KeyObject
  privateKeyPem: string
} {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  atomicWriteFile(path, privateKeyPem, 0o600)
  return { privateKey, privateKeyPem }
}

/** Candidate-scoped claim cache; a lost response can replay the same result. */
export function repairClaimCachePath(dataDir: string): string {
  return join(dataDir, BOOTSTRAP_STATE_DIR, REPAIR_CLAIM_CACHE_FILE)
}

export function readRepairCandidateClaim(dataDir: string): unknown {
  const path = repairClaimCachePath(dataDir)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readSmallFile(path, 256 * 1024).toString('utf8'))
  } catch (error) {
    if (error instanceof BootstrapClientError) throw error
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'repair claim cache is not valid JSON')
  }
}

export function writeRepairCandidateClaim(dataDir: string, cache: ClaimCache): void {
  atomicWriteJson(repairClaimCachePath(dataDir), cache, 0o600)
}

/** Remove the candidate journal/key/cache after the current identity is promoted. */
export function clearRepairCandidate(dataDir: string): void {
  for (const path of [
    repairCandidateJournalPath(dataDir),
    repairCandidateKeyPath(dataDir),
    repairClaimCachePath(dataDir),
  ]) {
    if (existsSync(path)) rmSync(path, { force: true })
  }
}

/** Commit the repaired identity only after the recovery claim was issued. */
export function persistRepairIdentity(
  dataDir: string,
  identity: BootstrapIdentity,
): void {
  const stateDir = join(dataDir, BOOTSTRAP_STATE_DIR)
  ensureOwnedDir(stateDir)
  atomicWriteFile(join(stateDir, ATTEMPT_ID_FILE), `${identity.attemptId}\n`, 0o600)
  atomicWriteFile(join(stateDir, DEVICE_KEY_FILE), identity.privateKeyPem, 0o600)
  // The previous claim cache belongs to an identity that no longer exists.
  const cache = claimCachePath(dataDir)
  if (existsSync(cache)) rmSync(cache, { force: true })
}

/** Verify an existing install for the WP14 migration skeleton; writes nothing. */export interface ExistingInstallFacts {
  readonly controlInstanceId: string
  readonly installId: string
  readonly attemptId: string
  readonly hasDeviceKey: boolean
}

export function inspectExistingInstall(dataDir: string): ExistingInstallFacts {
  const owner = readOwnerMarker(dataDir)
  if (owner === undefined) {
    throw new BootstrapClientError(
      'MIGRATION_PREFLIGHT_FAILED',
      'existing install has no valid owner marker',
    )
  }
  const stateDir = join(dataDir, BOOTSTRAP_STATE_DIR)
  if (existsSync(stateDir)) assertPrivateDirectory(stateDir, 'bootstrap state')
  const installId = readId(join(stateDir, INSTALL_ID_FILE))
  const attemptId = readId(join(stateDir, ATTEMPT_ID_FILE))
  if (installId === undefined || attemptId === undefined) {
    throw new BootstrapClientError(
      'MIGRATION_PREFLIGHT_FAILED',
      'existing install is missing its install/attempt id',
    )
  }
  const keyPath = join(stateDir, DEVICE_KEY_FILE)
  let hasDeviceKey = false
  if (existsSync(keyPath)) {
    loadOrCreateDeviceKey(keyPath)
    hasDeviceKey = true
  }
  return { controlInstanceId: owner, installId, attemptId, hasDeviceKey }
}

export interface ClaimCache {
  readonly schemaVersion: 1
  readonly controlInstanceId: string
  readonly installId: string
  readonly attemptId: string
  readonly receivedAt: string
  readonly result: unknown
}

export function claimCachePath(dataDir: string): string {
  return join(dataDir, BOOTSTRAP_STATE_DIR, CLAIM_CACHE_FILE)
}

export function writeClaimCache(dataDir: string, cache: ClaimCache): void {
  atomicWriteJson(claimCachePath(dataDir), cache, 0o600)
}

export function readClaimCache(dataDir: string): unknown {
  const path = claimCachePath(dataDir)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readSmallFile(path, 256 * 1024).toString('utf8'))
  } catch (error) {
    if (error instanceof BootstrapClientError) throw error
    throw new BootstrapClientError('IDENTITY_CORRUPT', 'claim cache is not valid JSON')
  }
}

/** Local, append-only progress log; it never receives token/key material. */
export function createFileLogger(logPath: string): BootstrapLogger {
  const append = (level: string, message: string, meta?: unknown): void => {
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
    const detail =
      meta === undefined || meta === null
        ? ''
        : ` ${JSON.stringify(meta, (_key, value) => (typeof value === 'bigint' ? String(value) : value))}`
    const line = `${new Date().toISOString()} ${level} ${message}${detail}\n`
    const fd = openSync(logPath, 'a', 0o600)
    try {
      writeSync(fd, line)
    } finally {
      closeSync(fd)
    }
  }
  return {
    info: (message, meta) => append('info', message, meta),
    warn: (message, meta) => append('warn', message, meta),
    error: (message, meta) => append('error', message, meta),
  }
}

export const NOOP_LOGGER: BootstrapLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}
