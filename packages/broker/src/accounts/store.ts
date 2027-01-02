import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'

import {
  SUBSCRIPTION_ACCOUNT_ID_RE,
  subscriptionAccountConfigSchema,
  type AccountShareScope,
  type EngineAuthStatus,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
  type SubscriptionAccountStorageKind,
} from '@starhive/protocol'

import {
  computeAgyIdentityFingerprint,
  computeCodexIdentityFingerprint,
  extractAgyIdentityFromTokenObject,
  extractCodexIdentityFromAuthObject,
  hasCodexSubscriptionTokens,
  type ExtractedAccountIdentity,
  type ExtractedAgyIdentity,
  type ExtractedCodexIdentity,
} from './identity.js'

export {
  computeAgyIdentityFingerprint,
  computeCodexIdentityFingerprint,
  extractAgyIdentityFromTokenObject,
  extractCodexIdentityFromAuthObject,
  type ExtractedAccountIdentity,
  type ExtractedAgyIdentity,
  type ExtractedCodexIdentity,
}

export type AccountStoreErrorCode =
  | 'INVALID_ACCOUNT_ID'
  | 'PATH_ESCAPE'
  | 'SYMLINK_REJECTED'
  | 'HOST_HOME_UNAVAILABLE'

export class AccountStoreError extends Error {
  readonly code: AccountStoreErrorCode

  constructor(code: AccountStoreErrorCode, message: string) {
    super(message)
    this.name = 'AccountStoreError'
    this.code = code
  }
}

export interface StoredAccountMeta {
  engine: SubscriptionAccountEngine
  storageKind: SubscriptionAccountStorageKind
  createdAt: string
  accountEmail?: string
  identityFingerprint?: string
}

export interface HostHomeInspection {
  available: boolean
  engine: SubscriptionAccountEngine
  geminiDir?: string
  authJsonPath?: string
  accountEmail?: string
  identityFingerprint?: string
}

export interface BindHostHomeAccountInput {
  root: string
  home: string
  engine: SubscriptionAccountEngine
  hostDeviceId: string
  label: string
  accountId?: string
  sharedTo?: AccountShareScope
  maxConcurrent?: number
  egressHint?: string
  now?: () => Date
}

export type HostAccountCredentialLocation =
  | { engine: 'agy'; storageKind: SubscriptionAccountStorageKind; geminiDir: string }
  | { engine: 'codex'; storageKind: SubscriptionAccountStorageKind; authJsonPath: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyTrimmed(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined
}

/** 严格校验 `accountId` 符合 `^acc_[a-z0-9]{8,24}$`，杜绝路径穿越与非法目录名。 */
export function assertValidAccountId(accountId: string): string {
  if (!SUBSCRIPTION_ACCOUNT_ID_RE.test(accountId)) {
    throw new AccountStoreError('INVALID_ACCOUNT_ID', `invalid accountId: ${accountId}`)
  }
  return accountId
}

/** 生成符合协议正则的稳定账号 ID（`acc_<16位小写hex>`）。 */
export function generateAccountId(): string {
  return `acc_${randomBytes(8).toString('hex')}`
}

function assertWithinBoundary(boundaryRoot: string, targetPath: string): void {
  const base = resolvePath(boundaryRoot)
  const target = resolvePath(targetPath)
  const rel = relative(base, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new AccountStoreError('PATH_ESCAPE', `path escapes boundary: ${targetPath}`)
  }
}

async function chmodBestEffort(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode)
  } catch {
    // 非 POSIX 文件系统忽略 chmod
  }
}

async function assertPathChainNoSymlink(
  boundaryRoot: string,
  targetPath: string,
  allowMissingLeaf: boolean,
): Promise<void> {
  const base = resolvePath(boundaryRoot)
  const target = resolvePath(targetPath)
  assertWithinBoundary(base, target)

  const baseStat = await lstat(base).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (baseStat !== null) {
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new AccountStoreError('SYMLINK_REJECTED', `boundary root is not a real directory: ${base}`)
    }
  }

  const rel = relative(base, target)
  if (rel.length === 0) return
  const segments = rel.split(sep).filter(Boolean)
  let current = base
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!)
    const isLeaf = i === segments.length - 1
    const st = await lstat(current).catch(err => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    })
    if (st === null) {
      if (isLeaf && allowMissingLeaf) return
      return
    }
    if (st.isSymbolicLink()) {
      throw new AccountStoreError('SYMLINK_REJECTED', `refusing symlink path: ${current}`)
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new AccountStoreError('SYMLINK_REJECTED', `expected directory segment: ${current}`)
    }
  }
}

/** 逐级以 0700 创建并校验目录，严格拒绝任意层级的符号链接。 */
export async function ensurePrivateDirNoFollow(
  boundaryRoot: string,
  targetDir: string,
): Promise<void> {
  const base = resolvePath(boundaryRoot)
  const target = resolvePath(targetDir)
  assertWithinBoundary(base, target)

  const ensureSingleDir = async (dir: string): Promise<void> => {
    const existing = await lstat(dir).catch(err => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    })
    if (existing === null) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const created = await lstat(dir)
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new AccountStoreError('SYMLINK_REJECTED', `refusing symlink directory: ${dir}`)
      }
      await chmodBestEffort(dir, 0o700)
      return
    }
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new AccountStoreError('SYMLINK_REJECTED', `refusing symlink or non-directory: ${dir}`)
    }
    await chmodBestEffort(dir, 0o700)
  }

  await ensureSingleDir(base)
  const rel = relative(base, target)
  if (rel.length === 0) return
  let current = base
  for (const segment of rel.split(sep).filter(Boolean)) {
    current = join(current, segment)
    await ensureSingleDir(current)
  }
}

/**
 * 0600 + 防 symlink 原子写盘（同目录临时文件 + O_NOFOLLOW + fsync + rename）。
 * 任意父目录或目标路径为 symlink 时立即拒绝。
 */
export async function writePrivateFileNoFollow(
  boundaryRoot: string,
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const base = resolvePath(boundaryRoot)
  const target = resolvePath(filePath)
  assertWithinBoundary(base, target)

  await ensurePrivateDirNoFollow(base, dirname(target))
  const existing = await lstat(target).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new AccountStoreError('SYMLINK_REJECTED', `refusing to overwrite symlink or non-file: ${target}`)
  }

  const tmpPath = join(dirname(target), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag
  const handle = await open(tmpPath, flags, 0o600)
  try {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    await handle.writeFile(buf)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
  await handle.close()
  await chmodBestEffort(tmpPath, 0o600)

  const beforeRename = await lstat(target).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (beforeRename !== null && (beforeRename.isSymbolicLink() || !beforeRename.isFile())) {
    await unlink(tmpPath).catch(() => undefined)
    throw new AccountStoreError('SYMLINK_REJECTED', `refusing to overwrite symlink: ${target}`)
  }

  try {
    await rename(tmpPath, target)
    await chmodBestEffort(target, 0o600)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

/** 防 symlink 读取私有文件；路径不存在返回 null，命中 symlink 立即拒绝。 */
export async function readPrivateFileNoFollow(
  boundaryRoot: string,
  filePath: string,
): Promise<string | null> {
  const base = resolvePath(boundaryRoot)
  const target = resolvePath(filePath)
  assertWithinBoundary(base, target)
  await assertPathChainNoSymlink(base, target, true)

  const st = await lstat(target).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (st === null) return null
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new AccountStoreError('SYMLINK_REJECTED', `refusing to read symlink or non-file: ${target}`)
  }
  return readFile(target, 'utf8')
}

// ---------------------------------------------------------------------------
// 宿主机与借用端目录布局（严格位于 <root>/state/ 禁区下）
// ---------------------------------------------------------------------------

export function accountsRootDir(root: string): string {
  return join(resolvePath(root), 'state', 'accounts')
}

export function accountDir(root: string, accountId: string): string {
  const validId = assertValidAccountId(accountId)
  const base = accountsRootDir(root)
  const dir = join(base, validId)
  assertWithinBoundary(base, dir)
  return dir
}

export function accountMetaPath(root: string, accountId: string): string {
  return join(accountDir(root, accountId), 'meta.json')
}

export function accountAgyDir(root: string, accountId: string): string {
  return join(accountDir(root, accountId), 'agy')
}

export function accountAgyGeminiDir(root: string, accountId: string): string {
  return join(accountAgyDir(root, accountId), '.gemini')
}

export function accountAgyTokenPath(root: string, accountId: string): string {
  return join(accountAgyGeminiDir(root, accountId), 'antigravity-cli', 'antigravity-oauth-token')
}

export function accountCodexDir(root: string, accountId: string): string {
  return join(accountDir(root, accountId), 'codex')
}

export function accountCodexAuthPath(root: string, accountId: string): string {
  return join(accountCodexDir(root, accountId), 'auth.json')
}

export function accountLeasesRootDir(root: string): string {
  return join(resolvePath(root), 'state', 'account-leases')
}

export function accountLeaseDir(root: string, accountId: string): string {
  const validId = assertValidAccountId(accountId)
  const base = accountLeasesRootDir(root)
  const dir = join(base, validId)
  assertWithinBoundary(base, dir)
  return dir
}

export function accountLeaseAgyGeminiDir(root: string, accountId: string): string {
  return join(accountLeaseDir(root, accountId), 'agy', '.gemini')
}

export function accountLeaseCodexAuthPath(root: string, accountId: string): string {
  return join(accountLeaseDir(root, accountId), 'codex', 'auth.json')
}

/** 预先创建宿主机托管账号隔离目录（0700 + 防 symlink）。 */
export async function prepareManagedAccountDirs(
  root: string,
  accountId: string,
  engine: SubscriptionAccountEngine,
): Promise<{ accountDir: string; agyGeminiDir?: string; codexDir?: string }> {
  const rootAccounts = accountsRootDir(root)
  const accDir = accountDir(root, accountId)
  await ensurePrivateDirNoFollow(rootAccounts, accDir)
  if (engine === 'agy') {
    const geminiDir = accountAgyGeminiDir(root, accountId)
    await ensurePrivateDirNoFollow(rootAccounts, join(geminiDir, 'antigravity-cli'))
    return { accountDir: accDir, agyGeminiDir: geminiDir }
  }
  const codexDir = accountCodexDir(root, accountId)
  await ensurePrivateDirNoFollow(rootAccounts, codexDir)
  return { accountDir: accDir, codexDir }
}

/** 安全写入宿主机账号元数据 `<root>/state/accounts/<id>/meta.json`（0600 + 防 symlink）。 */
export async function writeAccountMeta(
  root: string,
  accountId: string,
  meta: StoredAccountMeta,
): Promise<void> {
  const rootAccounts = accountsRootDir(root)
  const path = accountMetaPath(root, accountId)
  await writePrivateFileNoFollow(rootAccounts, path, `${JSON.stringify(meta, null, 2)}\n`)
}

/** 安全读取宿主机账号元数据；不存在返回 null，symlink 拒绝。 */
export async function readAccountMeta(
  root: string,
  accountId: string,
): Promise<StoredAccountMeta | null> {
  const raw = await readPrivateFileNoFollow(accountsRootDir(root), accountMetaPath(root, accountId))
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return null
    const engine = parsed.engine
    const storageKind = parsed.storageKind
    const createdAt = parsed.createdAt
    if ((engine !== 'agy' && engine !== 'codex') || typeof createdAt !== 'string') return null
    const normalizedKind: SubscriptionAccountStorageKind =
      storageKind === 'host-home' ? 'host-home' : 'managed'
    const accountEmail = nonEmptyTrimmed(parsed.accountEmail, 200)
    const identityFingerprint =
      typeof parsed.identityFingerprint === 'string' && /^[0-9a-f]{16}$/.test(parsed.identityFingerprint)
        ? parsed.identityFingerprint
        : undefined
    return {
      engine,
      storageKind: normalizedKind,
      createdAt,
      ...(accountEmail !== undefined ? { accountEmail } : {}),
      ...(identityFingerprint !== undefined ? { identityFingerprint } : {}),
    }
  } catch {
    return null
  }
}

/** 安全删除宿主机账号目录（仅限校验通过的 `<root>/state/accounts/<id>`）。 */
export async function removeAccountStorage(root: string, accountId: string): Promise<void> {
  const rootAccounts = accountsRootDir(root)
  const dir = accountDir(root, accountId)
  await assertPathChainNoSymlink(rootAccounts, dir, true)
  await rm(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 宿主机与托管目录身份探测（仅单向 16 hex 指纹 + 脱敏邮箱，绝不返回任何 token）
// ---------------------------------------------------------------------------

async function readJsonSafely(
  filePath: string,
  boundaryRoot?: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw =
      boundaryRoot !== undefined
        ? await readPrivateFileNoFollow(boundaryRoot, filePath)
        : await readFile(filePath, 'utf8')
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch (error) {
    if (error instanceof AccountStoreError) throw error
    return null
  }
}

async function isNonEmptyRegularFile(filePath: string, boundaryRoot?: string): Promise<boolean> {
  if (boundaryRoot !== undefined) {
    await assertPathChainNoSymlink(boundaryRoot, filePath, true)
    const st = await lstat(filePath).catch(() => null)
    if (st === null) return false
    if (st.isSymbolicLink()) {
      throw new AccountStoreError('SYMLINK_REJECTED', `refusing symlink file: ${filePath}`)
    }
    return st.isFile() && st.size > 0
  }
  const st = await stat(filePath).catch(() => null)
  return st !== null && st.isFile() && st.size > 0
}

/** 读取 Codex `auth.json` 的脱敏身份信息与跨机指纹。 */
export async function readCodexAccountIdentity(
  authJsonPath: string,
  options: { boundaryRoot?: string } = {},
): Promise<ExtractedCodexIdentity> {
  const auth = await readJsonSafely(authJsonPath, options.boundaryRoot)
  return extractCodexIdentityFromAuthObject(auth)
}

/** 读取 Agy `.gemini` 目录的脱敏身份信息与跨机指纹。 */
export async function readAgyAccountIdentity(
  geminiDir: string,
  options: { boundaryRoot?: string } = {},
): Promise<ExtractedAgyIdentity> {
  const accountsJson = await readJsonSafely(join(geminiDir, 'google_accounts.json'), options.boundaryRoot)
  const fallbackEmail = nonEmptyTrimmed(accountsJson?.active, 200)
  const tokenObj =
    (await readJsonSafely(
      join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
      options.boundaryRoot,
    )) ?? (await readJsonSafely(join(geminiDir, 'oauth_creds.json'), options.boundaryRoot))
  return extractAgyIdentityFromTokenObject(tokenObj, fallbackEmail)
}

/** 探测托管目录 `<root>/state/accounts/<id>/` 中的登录态与身份信息。 */
export async function probeManagedAccountAuth(
  root: string,
  accountId: string,
  engine: SubscriptionAccountEngine,
): Promise<{ auth: EngineAuthStatus; identity: ExtractedAccountIdentity }> {
  const rootAccounts = accountsRootDir(root)
  if (engine === 'codex') {
    const authPath = accountCodexAuthPath(root, accountId)
    const authObj = await readJsonSafely(authPath, rootAccounts)
    if (!hasCodexSubscriptionTokens(authObj)) {
      return { auth: { loggedIn: false }, identity: {} }
    }
    const identity = extractCodexIdentityFromAuthObject(authObj)
    return {
      auth: {
        loggedIn: true,
        account: identity.accountEmail ?? 'ChatGPT 订阅',
        source: 'host-auth-json',
      },
      identity,
    }
  }
  const geminiDir = accountAgyGeminiDir(root, accountId)
  const tokenPath = accountAgyTokenPath(root, accountId)
  const oauthPath = join(geminiDir, 'oauth_creds.json')
  const hasToken =
    (await isNonEmptyRegularFile(tokenPath, rootAccounts)) ||
    (await isNonEmptyRegularFile(oauthPath, rootAccounts))
  const identity = await readAgyAccountIdentity(geminiDir, { boundaryRoot: rootAccounts })
  if (!hasToken && identity.accountEmail === undefined) {
    return { auth: { loggedIn: false }, identity: {} }
  }
  return {
    auth: {
      loggedIn: true,
      account: identity.accountEmail ?? 'Google 订阅',
      source: 'host-oauth',
    },
    identity,
  }
}

// ---------------------------------------------------------------------------
// D1：存量宿主机 ~/.gemini 与 ~/.codex 按需一键纳管（绝不复制用户凭据文件）
// ---------------------------------------------------------------------------

/** 只读探测宿主机 `~/.gemini` 或 `~/.codex` 存量登录是否可用于一键纳管。 */
export async function inspectHostHomeAccount(
  engine: SubscriptionAccountEngine,
  home: string,
): Promise<HostHomeInspection> {
  if (engine === 'codex') {
    const authJsonPath = join(home, '.codex', 'auth.json')
    const authObj = await readJsonSafely(authJsonPath)
    if (!hasCodexSubscriptionTokens(authObj)) {
      return { available: false, engine }
    }
    const identity = extractCodexIdentityFromAuthObject(authObj)
    return {
      available: true,
      engine,
      authJsonPath,
      ...(identity.accountEmail !== undefined ? { accountEmail: identity.accountEmail } : {}),
      ...(identity.identityFingerprint !== undefined
        ? { identityFingerprint: identity.identityFingerprint }
        : {}),
    }
  }

  const geminiDir = join(home, '.gemini')
  const tokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token')
  const oauthPath = join(geminiDir, 'oauth_creds.json')
  const hasToken =
    (await isNonEmptyRegularFile(tokenPath)) || (await isNonEmptyRegularFile(oauthPath))
  const identity = await readAgyAccountIdentity(geminiDir)
  if (!hasToken && identity.accountEmail === undefined) {
    return { available: false, engine }
  }
  return {
    available: true,
    engine,
    geminiDir,
    ...(identity.accountEmail !== undefined ? { accountEmail: identity.accountEmail } : {}),
    ...(identity.identityFingerprint !== undefined
      ? { identityFingerprint: identity.identityFingerprint }
      : {}),
  }
}

/**
 * 将宿主机既有 `~/.gemini` / `~/.codex` 一键纳管为 `storageKind: 'host-home'` 订阅账号：
 * - 绝不复制宿主机凭据文件（避免双份 refresh_token 旋转冲突）；
 * - 仅在 `<root>/state/accounts/<id>/meta.json` 以 0600 落盘元数据；
 * - 返回通过 Schema 校验、默认 `sharedTo: 'all'` 的 `SubscriptionAccountConfig`。
 */
export async function bindHostHomeAccount(
  input: BindHostHomeAccountInput,
): Promise<SubscriptionAccountConfig> {
  const inspection = await inspectHostHomeAccount(input.engine, input.home)
  if (!inspection.available) {
    throw new AccountStoreError(
      'HOST_HOME_UNAVAILABLE',
      `no existing host-home ${input.engine} subscription login found under ${input.home}`,
    )
  }
  const id = input.accountId !== undefined ? assertValidAccountId(input.accountId) : generateAccountId()
  const createdAt = (input.now?.() ?? new Date()).toISOString()
  const account = subscriptionAccountConfigSchema.parse({
    id,
    engine: input.engine,
    label: input.label,
    hostDeviceId: input.hostDeviceId,
    storageKind: 'host-home',
    sharedTo: input.sharedTo ?? 'all',
    enabled: true,
    ...(input.maxConcurrent !== undefined ? { maxConcurrent: input.maxConcurrent } : {}),
    ...(input.egressHint !== undefined ? { egressHint: input.egressHint } : {}),
    ...(inspection.accountEmail !== undefined ? { accountEmail: inspection.accountEmail } : {}),
    ...(inspection.identityFingerprint !== undefined
      ? { identityFingerprint: inspection.identityFingerprint }
      : {}),
    createdAt,
  })
  await writeAccountMeta(input.root, id, {
    engine: input.engine,
    storageKind: 'host-home',
    createdAt,
    ...(account.accountEmail !== undefined ? { accountEmail: account.accountEmail } : {}),
    ...(account.identityFingerprint !== undefined
      ? { identityFingerprint: account.identityFingerprint }
      : {}),
  })
  return account
}

/** 解析宿主机上某个账号对应的实际凭据位置（managed 指向 state/accounts，host-home 指向 ~/.gemini 或 ~/.codex）。 */
export function resolveHostAccountCredentialLocation(
  root: string,
  home: string | undefined,
  account: Pick<SubscriptionAccountConfig, 'id' | 'engine' | 'storageKind'>,
): HostAccountCredentialLocation | null {
  assertValidAccountId(account.id)
  if (account.engine === 'agy') {
    if (account.storageKind === 'host-home') {
      if (home === undefined || home.trim().length === 0) return null
      return { engine: 'agy', storageKind: 'host-home', geminiDir: join(home, '.gemini') }
    }
    return {
      engine: 'agy',
      storageKind: 'managed',
      geminiDir: accountAgyGeminiDir(root, account.id),
    }
  }
  if (account.storageKind === 'host-home') {
    if (home === undefined || home.trim().length === 0) return null
    return { engine: 'codex', storageKind: 'host-home', authJsonPath: join(home, '.codex', 'auth.json') }
  }
  return {
    engine: 'codex',
    storageKind: 'managed',
    authJsonPath: accountCodexAuthPath(root, account.id),
  }
}
