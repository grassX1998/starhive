import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  access,
  constants as fsConstants,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'

import {
  engineLockEntrySchema,
  getAgentPlugin,
  isAllowedEngineTarballUrl,
  type EngineLockEntry,
  type EngineName,
  type EnginePlatform,
} from '@starhive/protocol'

export class EngineError extends Error {
  readonly code: 'BAD_REQUEST' | 'CONFLICT' | 'INTERNAL'

  constructor(code: 'BAD_REQUEST' | 'CONFLICT' | 'INTERNAL', message: string) {
    super(message)
    this.name = 'EngineError'
    this.code = code
  }
}

export const INTEGRITY_PREFIX_SHA512 = 'sha512-'
export const INTEGRITY_PREFIX_SHA256 = 'sha256-'
export const INTEGRITY_PREFIX = INTEGRITY_PREFIX_SHA512

export interface DecodedIntegrity {
  algorithm: 'sha512' | 'sha256'
  digest: Buffer
}
export const MIN_DOWNLOAD_LIMIT = 64 * 1024 * 1024
export const ERROR_MAX_CHARS = 400
export const VERSION_PATTERN = /^[0-9A-Za-z._+-]{1,64}$/
export const ACTIVE_TARGET_FILE = '.active-target.json'
export const TARGET_META_FILE = '.starhive-engine-meta.json'

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function sanitizeError(raw: string): string {
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim()
  if (cleaned.length <= ERROR_MAX_CHARS) return cleaned
  return `${cleaned.slice(0, ERROR_MAX_CHARS - 1)}…`
}

export function isSafeRelativeBin(bin: string): boolean {
  if (bin.length === 0 || bin.startsWith('/') || bin.includes('\\')) return false
  return bin.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
}

/** 判断下载地址是否为单文件可执行程序（如 `.exe` 或无归档后缀的原生二进制），而非 `.tar.gz`/`.tgz` 归档。 */
export function isStandaloneExecutableUrl(rawUrl: string): boolean {
  let pathname: string
  try {
    pathname = new URL(rawUrl).pathname
  } catch {
    pathname = rawUrl.split(/[?#]/)[0] ?? rawUrl
  }
  return !/\.(?:tar\.gz|tgz|tar)$/i.test(pathname)
}

export function decodeIntegrity(integrity: string): DecodedIntegrity {
  if (integrity.startsWith(INTEGRITY_PREFIX_SHA512)) {
    const digest = Buffer.from(integrity.slice(INTEGRITY_PREFIX_SHA512.length), 'base64')
    if (digest.length !== 64) {
      throw new EngineError('INTERNAL', 'engine lock sha512 integrity must decode to 64 bytes')
    }
    return { algorithm: 'sha512', digest }
  }
  if (integrity.startsWith(INTEGRITY_PREFIX_SHA256)) {
    const digest = Buffer.from(integrity.slice(INTEGRITY_PREFIX_SHA256.length), 'base64')
    if (digest.length !== 32) {
      throw new EngineError('INTERNAL', 'engine lock sha256 integrity must decode to 32 bytes')
    }
    return { algorithm: 'sha256', digest }
  }
  throw new EngineError('INTERNAL', 'engine lock integrity must be sha512 or sha256')
}

export async function clearMacosQuarantine(filePath: string): Promise<void> {
  if (process.platform !== 'darwin') return
  await new Promise<void>(resolvePromise => {
    execFile('xattr', ['-d', 'com.apple.quarantine', filePath], { timeout: 5_000 }, () => {
      resolvePromise()
    })
  })
}

/** 检查路径是否存在、为普通文件（允许符号链接指向文件）且具备可执行权限。 */
export async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function isExecutableFile(
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    const stats = await stat(path)
    if (!stats.isFile()) return false
    if (platform === 'win32') {
      await access(path, fsConstants.F_OK)
      return true
    }
    await access(path, fsConstants.X_OK)
    return (stats.mode & 0o111) !== 0
  } catch {
    return false
  }
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await writeFile(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 })
  await rename(tmp, filePath)
}

export async function readJsonSafe(filePath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

export function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] =>
    value.split(/[.+-]/).map(part => {
      const numeric = Number.parseInt(part, 10)
      return Number.isNaN(numeric) ? 0 : numeric
    })
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (b[index] ?? 0) - (a[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function validateCustomEngineLockEntry(params: {
  engine: EngineName
  version: string
  lockEntry: EngineLockEntry
  platform: EnginePlatform
  allowTestUrls: boolean
  lock: Partial<Record<EngineName, Partial<Record<EnginePlatform, EngineLockEntry>>>>
}): EngineLockEntry {
  const { engine, version, lockEntry, platform, allowTestUrls, lock } = params
  if (!VERSION_PATTERN.test(version)) {
    throw new EngineError('BAD_REQUEST', `invalid engine version ${version}`)
  }
  if (!allowTestUrls) {
    const parsed = engineLockEntrySchema.safeParse(lockEntry)
    if (!parsed.success) {
      throw new EngineError('BAD_REQUEST', `invalid custom lockEntry for ${engine}`)
    }
    if (!isAllowedEngineTarballUrl(engine, parsed.data.tarballUrl)) {
      throw new EngineError('BAD_REQUEST', `disallowed custom lockEntry tarballUrl for ${engine}`)
    }
    const expectedBin = lock[engine]?.[platform]?.bin
    if (expectedBin !== undefined && parsed.data.bin !== expectedBin) {
      throw new EngineError('BAD_REQUEST', `unexpected bin path ${parsed.data.bin} for ${engine}`)
    }
    if (parsed.data.installKind === 'npm-package') {
      const expectedPkg = getAgentPlugin(engine).lifecycle.npmPackage?.packageName
      if (expectedPkg === undefined || parsed.data.npmPackage !== expectedPkg) {
        throw new EngineError(
          'BAD_REQUEST',
          `unexpected npmPackage ${parsed.data.npmPackage ?? 'missing'} for ${engine}`,
        )
      }
    }
  }
  if (lockEntry.version !== version) {
    throw new EngineError(
      'BAD_REQUEST',
      `lockEntry version ${lockEntry.version} does not match ${version}`,
    )
  }
  if (!isSafeRelativeBin(lockEntry.bin)) {
    throw new EngineError('BAD_REQUEST', `invalid bin path ${lockEntry.bin}`)
  }
  decodeIntegrity(lockEntry.integrity)
  return lockEntry
}

export async function syncManagedBinLink(params: {
  binRoot: string
  engine: EngineName
  targetOs: NodeJS.Platform
  targetBinPath: string | null
  warn: (message: string) => void
}): Promise<void> {
  const { binRoot, engine, targetOs, targetBinPath, warn } = params
  const binaryName = getAgentPlugin(engine).lifecycle.binary
  const linkPath = join(binRoot, binaryName)
  const cmdShimPath = join(binRoot, `${binaryName}.cmd`)
  if (targetBinPath === null) {
    await rm(linkPath, { force: true }).catch(() => undefined)
    await rm(cmdShimPath, { force: true }).catch(() => undefined)
    return
  }
  await mkdir(binRoot, { recursive: true, mode: 0o700 })
  if (targetOs === 'win32') {
    const tmpCmd = `${cmdShimPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    const safeTarget = targetBinPath.replace(/"/g, '""')
    try {
      await writeFile(tmpCmd, `@echo off\r\n"${safeTarget}" %*\r\n`, 'utf8')
      await rename(tmpCmd, cmdShimPath)
    } catch (error) {
      await rm(tmpCmd, { force: true }).catch(() => undefined)
      warn(`failed to update managed bin cmd shim for ${engine}: ${describeError(error)}`)
    }
    return
  }
  const tmpLink = `${linkPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    await symlink(targetBinPath, tmpLink)
    await rename(tmpLink, linkPath)
  } catch (error) {
    await rm(tmpLink, { force: true }).catch(() => undefined)
    warn(`failed to update managed bin symlink for ${engine}: ${describeError(error)}`)
  }
}
