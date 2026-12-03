import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { TextDecoder } from 'node:util'
import { gunzipSync } from 'node:zlib'

import { isValidSemver } from './updateUtils.js'

export const DESKTOP_SHELL_API_VERSION = 1

const BLOCK_BYTES = 512
const ZERO_BLOCK = Buffer.alloc(BLOCK_BYTES)
const HEADER_CHECKSUM_OFFSET = 148
const HEADER_CHECKSUM_END = 156
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_ENTRIES = 10_000
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
const SAFE_FILE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface DesktopBundleManifest {
  schemaVersion: 1
  name: 'starhive-desktop-bundle'
  version: string
  shellApiVersion: number
  minShellVersion: string
  artifactFile: string
  sha256: string
  sizeBytes: number
  builtAt?: string
}

export type VerifyBundleManifestResult =
  | { ok: true; manifest: DesktopBundleManifest; signerFingerprint: string }
  | { ok: false; error: string }

function decodeEd25519Signature(signature: string): Buffer | null {
  const trimmed = signature.trim()
  if (trimmed.length === 0 || trimmed.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null
  const decoded = Buffer.from(trimmed, 'base64')
  if (decoded.length !== 64) return null
  if (decoded.toString('base64') !== trimmed) return null
  return decoded
}

export function parseEd25519PublicKey(pem: string): { key: KeyObject; fingerprint: string } | null {
  try {
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519') return null
    const der = key.export({ type: 'spki', format: 'der' })
    const fingerprint = createHash('sha256').update(der).digest('hex').slice(0, 16)
    return { key, fingerprint }
  } catch {
    return null
  }
}

export type VerifyDetachedSignatureResult =
  | { ok: true; signerFingerprint: string }
  | { ok: false; error: string }

/** 对任意原始字节载荷执行 Ed25519 分离签名验签。 */
export function verifyEd25519DetachedSignature(
  payloadBytes: Uint8Array,
  signatureBase64: string,
  trustedPublicKeys: readonly string[],
  label = '更新清单',
): VerifyDetachedSignatureResult {
  if (trustedPublicKeys.length === 0) {
    return { ok: false, error: `未配置${label}受信 Ed25519 公钥` }
  }
  const sigBytes = decodeEd25519Signature(signatureBase64)
  if (sigBytes === null) {
    return { ok: false, error: `${label}签名格式无效（须为 64 字节 base64）` }
  }

  const rawBuf = Buffer.from(payloadBytes)
  for (const pem of trustedPublicKeys) {
    const parsedKey = parseEd25519PublicKey(pem)
    if (parsedKey === null) continue
    try {
      if (cryptoVerify(null, rawBuf, parsedKey.key, sigBytes)) {
        return { ok: true, signerFingerprint: parsedKey.fingerprint }
      }
    } catch {
      // 继续尝试下一个受信公钥
    }
  }
  return { ok: false, error: `${label} Ed25519 签名校验失败` }
}

/**
 * 对热更新清单原始字节执行 Ed25519 验签，验签通过后再严格校验 JSON Schema。
 */
export function verifySignedBundleManifest(
  manifestBytes: Uint8Array,
  signatureBase64: string,
  trustedPublicKeys: readonly string[],
): VerifyBundleManifestResult {
  const sigCheck = verifyEd25519DetachedSignature(
    manifestBytes,
    signatureBase64,
    trustedPublicKeys,
    '热更新清单',
  )
  if (!sigCheck.ok) return sigCheck
  const { signerFingerprint } = sigCheck
  const rawBuf = Buffer.from(manifestBytes)

  let parsed: unknown
  try {
    parsed = JSON.parse(utf8Decoder.decode(rawBuf)) as unknown
  } catch {
    return { ok: false, error: '热更新清单不是合法的 UTF-8 JSON' }
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '热更新清单根节点必须是对象' }
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schemaVersion !== 1 || obj.name !== 'starhive-desktop-bundle') {
    return { ok: false, error: '热更新清单 schemaVersion 或 name 不匹配' }
  }
  if (typeof obj.version !== 'string' || !isValidSemver(obj.version)) {
    return { ok: false, error: '热更新清单 version 非法' }
  }
  if (
    typeof obj.shellApiVersion !== 'number' ||
    !Number.isInteger(obj.shellApiVersion) ||
    obj.shellApiVersion < 1
  ) {
    return { ok: false, error: '热更新清单 shellApiVersion 非法' }
  }
  if (typeof obj.minShellVersion !== 'string' || !isValidSemver(obj.minShellVersion)) {
    return { ok: false, error: '热更新清单 minShellVersion 非法' }
  }
  if (
    typeof obj.artifactFile !== 'string' ||
    !SAFE_FILE_NAME_PATTERN.test(obj.artifactFile) ||
    obj.artifactFile.includes('..') ||
    !obj.artifactFile.endsWith('.tgz')
  ) {
    return { ok: false, error: '热更新清单 artifactFile 非法' }
  }
  if (typeof obj.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(obj.sha256)) {
    return { ok: false, error: '热更新清单 sha256 非法' }
  }
  if (
    typeof obj.sizeBytes !== 'number' ||
    !Number.isSafeInteger(obj.sizeBytes) ||
    obj.sizeBytes <= 0 ||
    obj.sizeBytes > MAX_TOTAL_BYTES
  ) {
    return { ok: false, error: '热更新清单 sizeBytes 非法或超出上限' }
  }

  return {
    ok: true,
    signerFingerprint,
    manifest: {
      schemaVersion: 1,
      name: 'starhive-desktop-bundle',
      version: obj.version,
      shellApiVersion: obj.shellApiVersion,
      minShellVersion: obj.minShellVersion,
      artifactFile: obj.artifactFile,
      sha256: obj.sha256,
      sizeBytes: obj.sizeBytes,
      ...(typeof obj.builtAt === 'string' ? { builtAt: obj.builtAt } : {}),
    },
  }
}

export async function computeFileSha256Hex(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
    stream.on('error', rejectHash)
  })
}

export function sha256HexMatches(actualHex: string, expectedHex: string): boolean {
  const a = Buffer.from(actualHex.trim().toLowerCase(), 'utf8')
  const b = Buffer.from(expectedHex.trim().toLowerCase(), 'utf8')
  if (a.byteLength !== 64 || a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

function parseOctal(header: Buffer, offset: number, length: number, field: string): number {
  const raw = header.subarray(offset, offset + length)
  let end = raw.length
  while (end > 0 && (raw[end - 1] === 0 || raw[end - 1] === 0x20)) end -= 1
  let start = 0
  while (start < end && raw[start] === 0x20) start += 1
  if (start === end) return 0
  const text = raw.subarray(start, end).toString('ascii')
  if (!/^[0-7]+$/.test(text)) throw new Error(`invalid octal ${field} in tar header`)
  const val = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(val)) throw new Error(`unsafe ${field} in tar header`)
  return val
}

function readTarText(header: Buffer, offset: number, length: number, field: string): string {
  const raw = header.subarray(offset, offset + length)
  const nul = raw.indexOf(0)
  const end = nul === -1 ? raw.length : nul
  if (nul !== -1) {
    for (let i = nul + 1; i < raw.length; i += 1) {
      if (raw[i] !== 0 && raw[i] !== 0x20) throw new Error(`embedded NUL in tar ${field}`)
    }
  }
  return utf8Decoder.decode(raw.subarray(0, end))
}

function canonicalTarPath(rawPath: string, kind: 'file' | 'dir'): string {
  if (
    rawPath === '' ||
    rawPath.includes('\\') ||
    rawPath.includes('\0') ||
    rawPath.startsWith('/') ||
    /^[A-Za-z]:/.test(rawPath)
  ) {
    throw new Error(`unsafe tar entry path: ${rawPath}`)
  }
  let value = rawPath
  if (value.endsWith('/')) {
    if (kind === 'file') throw new Error(`file entry ends with slash: ${rawPath}`)
    value = value.slice(0, -1)
  }
  const segments: string[] = []
  for (const seg of value.split('/')) {
    if (seg === '' || seg === '..') throw new Error(`unsafe tar path segment: ${rawPath}`)
    if (seg === '.') continue
    segments.push(seg)
  }
  if (segments.length === 0) throw new Error(`empty tar path: ${rawPath}`)
  return segments.join('/')
}

async function ensureDirChain(root: string, segments: readonly string[]): Promise<void> {
  let cur = root
  for (const seg of segments) {
    cur = join(cur, seg)
    try {
      await mkdir(cur, { mode: 0o755 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const st = await lstat(cur)
      if (!st.isDirectory()) throw new Error(`path conflict (not a directory): ${cur}`)
    }
  }
}

/**
 * 严格解包可复现 ustar `.tgz` 到 `destDir`：
 * - 拒绝 symlink/hardlink/PAX/设备文件、路径穿越、重复条目与大小超限；
 * - 先解包到同级 `.staging-<random>`，全部通过后原子 rename，失败自动清理。
 */
export async function extractBundleTarGzStrict(
  tgzPath: string,
  destDir: string,
): Promise<{ files: number; dirs: number; totalBytes: number }> {
  const compressed = await readFile(tgzPath)
  const maxGunzipBytes = MAX_TOTAL_BYTES + MAX_ENTRIES * BLOCK_BYTES * 2 + BLOCK_BYTES * 8
  const tar = gunzipSync(compressed, { maxOutputLength: maxGunzipBytes })
  if (tar.length === 0 || tar.length % BLOCK_BYTES !== 0) {
    throw new Error('corrupt tar archive length')
  }

  const parentDir = dirname(destDir)
  await mkdir(parentDir, { recursive: true, mode: 0o755 })
  const stagingDir = join(parentDir, `.staging-${randomBytes(8).toString('hex')}`)
  await mkdir(stagingDir, { mode: 0o755 })

  const seen = new Set<string>()
  let offset = 0
  let entries = 0
  let files = 0
  let dirs = 0
  let totalBytes = 0
  let sawEnd = false

  try {
    while (offset < tar.length) {
      const header = tar.subarray(offset, offset + BLOCK_BYTES)
      if (header.equals(ZERO_BLOCK)) {
        let rest = offset + BLOCK_BYTES
        while (rest < tar.length) {
          if (!tar.subarray(rest, rest + BLOCK_BYTES).equals(ZERO_BLOCK)) {
            throw new Error('non-zero trailing data after tar EOF')
          }
          rest += BLOCK_BYTES
        }
        sawEnd = true
        break
      }

      if (header.subarray(257, 262).toString('ascii') !== 'ustar') {
        throw new Error('tar header is not POSIX ustar')
      }
      const storedSum = parseOctal(header, HEADER_CHECKSUM_OFFSET, 8, 'checksum')
      let computedSum = 0
      for (let i = 0; i < BLOCK_BYTES; i += 1) {
        computedSum += i >= HEADER_CHECKSUM_OFFSET && i < HEADER_CHECKSUM_END ? 0x20 : (header[i] ?? 0)
      }
      if (computedSum !== storedSum) throw new Error('tar header checksum mismatch')

      const typeflag = header[156]
      const isFile = typeflag === 0 || typeflag === 0x30
      const isDir = typeflag === 0x35
      if (!isFile && !isDir) {
        throw new Error(`unsupported tar entry typeflag: ${String(typeflag)}`)
      }

      const name = readTarText(header, 0, 100, 'name')
      const prefix = readTarText(header, 345, 155, 'prefix')
      const rawPath = prefix.length > 0 ? `${prefix}/${name}` : name
      const canonical = canonicalTarPath(rawPath, isDir ? 'dir' : 'file')
      if (seen.has(canonical)) throw new Error(`duplicate tar entry: ${canonical}`)
      seen.add(canonical)

      entries += 1
      if (entries > MAX_ENTRIES) throw new Error('tar entry count exceeds limit')

      const size = parseOctal(header, 124, 12, 'size')
      const mode = (parseOctal(header, 100, 8, 'mode') & 0o111) !== 0 ? 0o755 : 0o644
      const dataStart = offset + BLOCK_BYTES
      const dataEnd = dataStart + size
      const paddedBlocks = Math.ceil(size / BLOCK_BYTES)
      const nextOffset = dataStart + paddedBlocks * BLOCK_BYTES
      if (nextOffset > tar.length) throw new Error('truncated tar entry payload')

      if (isDir) {
        if (size !== 0) throw new Error('tar directory entry must have zero size')
        await ensureDirChain(stagingDir, canonical.split('/'))
        dirs += 1
      } else {
        if (size > MAX_FILE_BYTES) throw new Error(`tar file exceeds limit: ${canonical}`)
        totalBytes += size
        if (totalBytes > MAX_TOTAL_BYTES) throw new Error('tar total extracted size exceeds limit')
        const segments = canonical.split('/')
        await ensureDirChain(stagingDir, segments.slice(0, -1))
        const target = join(stagingDir, ...segments)
        if (target !== stagingDir && !target.startsWith(`${stagingDir}${sep}`)) {
          throw new Error(`tar entry escapes staging directory: ${canonical}`)
        }
        const handle = await open(target, 'wx', mode)
        try {
          await handle.writeFile(tar.subarray(dataStart, dataEnd))
        } finally {
          await handle.close()
        }
        await chmod(target, mode)
        files += 1
      }
      offset = nextOffset
    }

    if (!sawEnd) throw new Error('tar archive missing EOF zero blocks')
    await rm(destDir, { recursive: true, force: true })
    await rename(stagingDir, destDir)
    return { files, dirs, totalBytes }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

export interface DesktopBundleTrustConfig {
  shellApiVersion: number
  trustedPublicKeys: string[]
}

function readTrustFile(filePath: string): { shellApiVersion?: number; keys: string[] } {
  if (!existsSync(filePath)) return { keys: [] }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      shellApiVersion?: unknown
      trustedPublicKeys?: unknown
    }
    const keys: string[] = []
    if (Array.isArray(parsed.trustedPublicKeys)) {
      for (const item of parsed.trustedPublicKeys) {
        if (typeof item === 'string' && parseEd25519PublicKey(item) !== null) {
          keys.push(item.trim())
        }
      }
    }
    const shellApiVersion =
      typeof parsed.shellApiVersion === 'number' &&
      Number.isInteger(parsed.shellApiVersion) &&
      parsed.shellApiVersion >= 1
        ? parsed.shellApiVersion
        : undefined
    return { ...(shellApiVersion !== undefined ? { shellApiVersion } : {}), keys }
  } catch {
    return { keys: [] }
  }
}

/**
 * 加载桌面热更新受信 Ed25519 公钥：
 * - 优先从只读打包目录 `resources/bundle-trust.json` 读取内置公钥；
 * - 可选合并 `userData/bundle-trust.json` 中用户显式追加的受信公钥（仅接受合法 Ed25519 公钥）。
 */
export function loadDesktopBundleTrust(
  resourcesDir: string,
  userDataDir: string,
): DesktopBundleTrustConfig {
  const builtin = readTrustFile(join(resourcesDir, 'bundle-trust.json'))
  const user = readTrustFile(join(userDataDir, 'bundle-trust.json'))
  const seen = new Set<string>()
  const trustedPublicKeys: string[] = []
  for (const key of [...builtin.keys, ...user.keys]) {
    if (seen.has(key)) continue
    seen.add(key)
    trustedPublicKeys.push(key)
  }
  return {
    shellApiVersion: builtin.shellApiVersion ?? DESKTOP_SHELL_API_VERSION,
    trustedPublicKeys,
  }
}
