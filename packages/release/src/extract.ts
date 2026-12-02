import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { TextDecoder } from 'node:util'
import { gunzipSync } from 'node:zlib'

import { ReleaseError } from './errors.js'

/**
 * 严格解包 `.tar.gz`。
 *
 * 安全模型：
 * - 只接受普通文件（typeflag 0/NUL）与目录（5）；symlink/hardlink/设备/FIFO/PAX 头一律拒绝。
 * - 路径逐条校验：拒绝绝对路径、`..` 段、空段、反斜杠、NUL，且解析后必须落在 staging 内。
 * - 重复路径、头部校验和错误、截断数据、结束标记之后有非零字节均拒绝。
 * - 先解到 `<parent>/.staging-<random>`，全部通过后 rename 成 destDir；失败删除 staging，
 *   destDir 从不出现半成品。destDir 已存在则拒绝（DEST_EXISTS）。
 * - 权限只按目录 0755 / 文件（含执行位）0755 否则 0644 设置；忽略归档里的 uid/gid、
 *   setuid/setgid/sticky 位与其他 mode 位。
 */

const BLOCK_BYTES = 512
const ZERO_BLOCK = Buffer.alloc(BLOCK_BYTES)
const HEADER_CHECKSUM_OFFSET = 148
const HEADER_CHECKSUM_END = 156

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface ExtractLimits {
  /** 所有普通文件解压后字节数之和上限。 */
  maxTotalBytes: number
  /** 条目数（文件 + 目录）上限。 */
  maxEntries: number
  /** 单个普通文件字节数上限。 */
  maxFileBytes: number
}

export const DEFAULT_EXTRACT_LIMITS: Readonly<ExtractLimits> = Object.freeze({
  maxTotalBytes: 1024 * 1024 * 1024,
  maxEntries: 50_000,
  maxFileBytes: 512 * 1024 * 1024,
})

export interface ExtractTarGzOptions {
  /** 归档路径或内存中的 gzip 数据。 */
  archive: string | Buffer
  /** 解包目标；必须不存在。 */
  destDir: string
  limits?: Partial<ExtractLimits>
}

export interface ExtractResult {
  destDir: string
  /** 条目数（文件 + 目录）。 */
  entries: number
  files: number
  dirs: number
  totalBytes: number
}

function unsafe(message: string): ReleaseError {
  return new ReleaseError('UNSAFE_ENTRY', message)
}

function corrupt(message: string): ReleaseError {
  return new ReleaseError('ARCHIVE_CORRUPT', message)
}

function limitExceeded(message: string): ReleaseError {
  return new ReleaseError('LIMIT_EXCEEDED', message)
}

function ioError(message: string): ReleaseError {
  return new ReleaseError('IO_ERROR', message)
}

function normalizeLimits(limits: Partial<ExtractLimits> | undefined): ExtractLimits {
  const merged = { ...DEFAULT_EXTRACT_LIMITS, ...limits }
  for (const [name, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw limitExceeded(`extract limit ${name} must be a positive safe integer`)
    }
  }
  return merged
}

async function assertDestAbsent(destDir: string): Promise<void> {
  try {
    await lstat(destDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw ioError(`cannot inspect destDir ${destDir}: ${(error as Error).message}`)
  }
  throw new ReleaseError('DEST_EXISTS', `destination already exists: ${destDir}`)
}

async function readArchive(archive: string | Buffer): Promise<Buffer> {
  if (Buffer.isBuffer(archive)) return archive
  try {
    return await readFile(archive)
  } catch (error) {
    throw ioError(`cannot read archive ${archive}: ${(error as Error).message}`)
  }
}

function gunzipStrict(compressed: Buffer, limits: ExtractLimits): Buffer {
  // tar 头部/填充会额外占用空间；留足余量，真实文件字节数在解析时另行累计校验。
  const overhead = limits.maxEntries * BLOCK_BYTES * 2 + BLOCK_BYTES * 8
  const maxOutputLength = Math.min(limits.maxTotalBytes + overhead, Number.MAX_SAFE_INTEGER)
  try {
    return gunzipSync(compressed, { maxOutputLength })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw limitExceeded('decompressed archive exceeds the total byte limit')
    }
    throw corrupt(`gzip decompression failed: ${(error as Error).message}`)
  }
}

/** 8 字节八进制字段；允许前置空格与尾部 NUL/空格。非法编码直接视为损坏。 */
function parseOctal(header: Buffer, offset: number, length: number, field: string): number {
  const raw = header.subarray(offset, offset + length)
  let end = raw.length
  while (end > 0) {
    const byte = raw[end - 1]
    if (byte !== 0 && byte !== 0x20) break
    end -= 1
  }
  let start = 0
  while (start < end && raw[start] === 0x20) start += 1
  if (start === end) return 0
  const text = raw.subarray(start, end).toString('ascii')
  if (!/^[0-7]+$/.test(text)) {
    throw corrupt(`invalid octal ${field} field in tar header`)
  }
  const value = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(value)) throw corrupt(`unsafe ${field} value in tar header`)
  return value
}

/**
 * 取 NUL/空格结尾的 UTF-8 文本字段。字段内部出现 NUL 之后还有非填充字节视为损坏，
 * 避免截断歧义。
 */
function readTextField(header: Buffer, offset: number, length: number, field: string): string {
  const raw = header.subarray(offset, offset + length)
  const nul = raw.indexOf(0)
  const end = nul === -1 ? raw.length : nul
  if (nul !== -1) {
    for (let index = nul + 1; index < raw.length; index += 1) {
      const byte = raw[index]
      if (byte !== 0 && byte !== 0x20) {
        throw corrupt(`embedded NUL in tar ${field} field`)
      }
    }
  }
  try {
    return utf8Decoder.decode(raw.subarray(0, end))
  } catch {
    throw corrupt(`tar ${field} field is not valid UTF-8`)
  }
}

function isZeroBlock(block: Buffer): boolean {
  return block.equals(ZERO_BLOCK)
}

function verifyChecksum(header: Buffer): void {
  const stored = parseOctal(header, HEADER_CHECKSUM_OFFSET, 8, 'checksum')
  let computed = 0
  for (let index = 0; index < BLOCK_BYTES; index += 1) {
    const inChecksumField = index >= HEADER_CHECKSUM_OFFSET && index < HEADER_CHECKSUM_END
    computed += inChecksumField ? 0x20 : (header[index] ?? 0)
  }
  if (computed !== stored) {
    throw corrupt('tar header checksum mismatch')
  }
}

function verifyMagic(header: Buffer): void {
  if (header.subarray(257, 262).toString('ascii') !== 'ustar') {
    throw corrupt('tar header is not POSIX ustar')
  }
}

/**
 * 校验条目路径并返回规范化的 `/` 分隔相对路径（去掉 `.` 段）。
 * 目录允许一个尾部斜杠。
 */
function canonicalEntryPath(rawPath: string, kind: 'file' | 'dir'): string {
  if (rawPath === '') throw unsafe('empty entry path')
  if (rawPath.includes('\\')) throw unsafe(`entry path must not contain backslash: ${rawPath}`)
  if (rawPath.includes('\0')) throw unsafe('entry path must not contain NUL')
  if (rawPath.startsWith('/')) throw unsafe(`absolute entry path is not allowed: ${rawPath}`)
  if (/^[A-Za-z]:/.test(rawPath)) throw unsafe(`drive-letter entry path is not allowed: ${rawPath}`)

  let value = rawPath
  if (value.endsWith('/')) {
    if (kind === 'file') throw unsafe(`file entry has a trailing slash: ${rawPath}`)
    value = value.slice(0, -1)
  }
  if (value === '') throw unsafe('empty entry path')

  const segments: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '') throw unsafe(`entry path has an empty segment: ${rawPath}`)
    if (segment === '..') throw unsafe(`entry path must not contain ..: ${rawPath}`)
    if (segment === '.') continue
    segments.push(segment)
  }
  if (segments.length === 0) throw unsafe(`entry path resolves to nothing: ${rawPath}`)
  return segments.join('/')
}

function targetPath(stagingDir: string, canonical: string): string {
  const target = join(stagingDir, ...canonical.split('/'))
  if (target !== stagingDir && !target.startsWith(`${stagingDir}${sep}`)) {
    throw unsafe(`entry escapes destination: ${canonical}`)
  }
  return target
}

async function writeDirectory(stagingDir: string, canonical: string): Promise<void> {
  targetPath(stagingDir, canonical)
  await ensureDirectoryChain(stagingDir, canonical.split('/'))
}

/**
 * 逐级创建目录并强制 0755（不依赖 umask，也不信任归档 mode）。
 * 已存在的路径必须是目录；遇到普通文件视为路径冲突。
 */
async function ensureDirectoryChain(
  stagingDir: string,
  segments: readonly string[],
): Promise<string> {
  let current = stagingDir
  for (const segment of segments) {
    current = join(current, segment)
    try {
      await mkdir(current, { mode: 0o755 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw ioError(`cannot create directory ${current}: ${(error as Error).message}`)
      }
      let existing
      try {
        existing = await lstat(current)
      } catch (statError) {
        throw ioError(`cannot inspect ${current}: ${(statError as Error).message}`)
      }
      if (!existing.isDirectory()) {
        throw unsafe(`path component is not a directory: ${current}`)
      }
    }
    await chmod(current, 0o755)
  }
  return current
}

async function writeFile(
  stagingDir: string,
  canonical: string,
  data: Buffer,
  mode: number,
): Promise<void> {
  const segments = canonical.split('/')
  await ensureDirectoryChain(stagingDir, segments.slice(0, -1))
  const target = targetPath(stagingDir, canonical)

  let handle
  try {
    handle = await open(target, 'wx', mode)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw unsafe(`duplicate entry path: ${canonical}`)
    }
    throw ioError(`cannot create file ${canonical}: ${(error as Error).message}`)
  }
  try {
    await handle.writeFile(data)
  } finally {
    await handle.close()
  }
  await chmod(target, mode)
}

interface ExtractStats {
  entries: number
  files: number
  dirs: number
  totalBytes: number
}

async function extractBlocks(
  tar: Buffer,
  stagingDir: string,
  limits: ExtractLimits,
): Promise<ExtractStats> {
  const seen = new Set<string>()
  let offset = 0
  let entries = 0
  let files = 0
  let dirs = 0
  let totalBytes = 0
  let sawEnd = false

  while (offset < tar.length) {
    if (tar.length - offset < BLOCK_BYTES) throw corrupt('truncated tar header')
    const header = tar.subarray(offset, offset + BLOCK_BYTES)

    if (isZeroBlock(header)) {
      for (let index = offset; index < tar.length; index += 1) {
        if (tar[index] !== 0) throw corrupt('nonzero data after end-of-archive marker')
      }
      sawEnd = true
      break
    }

    entries += 1
    if (entries > limits.maxEntries) {
      throw limitExceeded(`archive has more than ${limits.maxEntries} entries`)
    }

    verifyChecksum(header)
    verifyMagic(header)

    const typeflagByte = header[156] ?? 0
    const typeflag = typeflagByte === 0 ? '0' : String.fromCharCode(typeflagByte)
    let kind: 'file' | 'dir'
    switch (typeflag) {
      case '0':
        kind = 'file'
        break
      case '5':
        kind = 'dir'
        break
      case '1':
        throw unsafe('hardlink entries are not allowed')
      case '2':
        throw unsafe('symlink entries are not allowed')
      case '3':
        throw unsafe('character device entries are not allowed')
      case '4':
        throw unsafe('block device entries are not allowed')
      case '6':
        throw unsafe('FIFO entries are not allowed')
      default:
        throw unsafe(`unsupported tar entry type: ${JSON.stringify(typeflag)}`)
    }

    const mode = parseOctal(header, 100, 8, 'mode')
    const size = parseOctal(header, 124, 12, 'size')
    const prefixField = readTextField(header, 345, 155, 'prefix')
    const nameField = readTextField(header, 0, 100, 'name')
    const rawPath = prefixField === '' ? nameField : `${prefixField}/${nameField}`
    const canonical = canonicalEntryPath(rawPath, kind)
    if (seen.has(canonical)) throw unsafe(`duplicate entry path: ${canonical}`)
    seen.add(canonical)

    if (kind === 'dir') {
      if (size !== 0) throw corrupt(`directory entry has nonzero size: ${canonical}`)
      dirs += 1
      await writeDirectory(stagingDir, canonical)
      offset += BLOCK_BYTES
      continue
    }

    if (size > limits.maxFileBytes) {
      throw limitExceeded(`file ${canonical} exceeds the per-file byte limit`)
    }
    if (totalBytes + size > limits.maxTotalBytes) {
      throw limitExceeded('archive exceeds the total byte limit')
    }
    const padded = Math.ceil(size / BLOCK_BYTES) * BLOCK_BYTES
    const dataStart = offset + BLOCK_BYTES
    if (dataStart + padded > tar.length) throw corrupt(`truncated data for entry ${canonical}`)
    const data = tar.subarray(dataStart, dataStart + size)

    files += 1
    totalBytes += size
    const fileMode = (mode & 0o111) !== 0 ? 0o755 : 0o644
    await writeFile(stagingDir, canonical, data, fileMode)
    offset = dataStart + padded
  }

  if (!sawEnd) throw corrupt('missing end-of-archive marker')
  return { entries, files, dirs, totalBytes }
}

/**
 * 严格解包 `.tar.gz` 到 destDir。返回解包统计；失败时 destDir 与 staging 均不留残留。
 */
export async function extractTarGzStrict(options: ExtractTarGzOptions): Promise<ExtractResult> {
  const destDir = resolve(options.destDir)
  const limits = normalizeLimits(options.limits)
  await assertDestAbsent(destDir)

  const compressed = await readArchive(options.archive)
  const tar = gunzipStrict(compressed, limits)

  const parent = dirname(destDir)
  try {
    await mkdir(parent, { recursive: true })
  } catch (error) {
    throw ioError(`cannot create parent directory ${parent}: ${(error as Error).message}`)
  }

  const stagingDir = join(parent, `.staging-${randomBytes(8).toString('hex')}`)
  try {
    await mkdir(stagingDir, { mode: 0o700 })
  } catch (error) {
    throw ioError(`cannot create staging directory: ${(error as Error).message}`)
  }

  try {
    const stats = await extractBlocks(tar, stagingDir, limits)
    try {
      await rename(stagingDir, destDir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') {
        throw new ReleaseError('DEST_EXISTS', `destination already exists: ${destDir}`)
      }
      throw ioError(`cannot move staging into place: ${(error as Error).message}`)
    }
    return { destDir, ...stats }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}
