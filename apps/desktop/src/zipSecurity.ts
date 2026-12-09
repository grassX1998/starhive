import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { posix } from 'node:path'
import { inflateRawSync } from 'node:zlib'

const EOCD_SIG = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const CD_HEADER_SIG = 0x02014b50
const LOCAL_HEADER_SIG = 0x04034b50
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024
const MAX_SYMLINK_COMPRESSED_BYTES = 64 * 1024
const MAX_SYMLINK_TARGET_BYTES = 4096

/** 校验 ZIP 条目路径合法性：拒绝绝对路径、`.`/`..` 段、反斜杠与 NUL。 */
export function isSafeZipEntryPath(rawPath: string): boolean {
  if (rawPath.length === 0) return false
  if (rawPath.includes('\0') || rawPath.includes('\\')) return false
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) return false
  const stripped = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
  if (stripped.length === 0) return false
  const segments = stripped.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return false
  }
  return true
}

/**
 * 校验 `unzip -Z1` 输出的所有 ZIP 条目路径（在调用 `ditto -xk` 之前拦截路径穿越）。
 */
export function validateZipEntryListing(listingStdout: string): void {
  const lines = listingStdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0)
  for (const entryPath of lines) {
    if (!isSafeZipEntryPath(entryPath)) {
      throw new Error(`更新压缩包包含非法路径条目：${entryPath}`)
    }
  }
}

function readExactAt(fd: number, offset: number, length: number): Buffer {
  const out = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const n = readSync(fd, out, total, length - total, offset + total)
    if (n <= 0) {
      throw new Error('更新压缩包读取意外截断')
    }
    total += n
  }
  return out
}

function toSafeNumber(val: bigint, label: string): number {
  if (val < 0n || val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`更新压缩包 ZIP64 字段超出安全范围：${label}`)
  }
  return Number(val)
}

function findZipEocdInTail(tail: Buffer, tailStartOffset: number, fileSize: number): number {
  for (let pos = tail.byteLength - 22; pos >= 0; pos -= 1) {
    if (tail.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = tail.readUInt16LE(pos + 20)
      if (tailStartOffset + pos + 22 + commentLen === fileSize) {
        return pos
      }
    }
  }
  return -1
}

function resolveCentralDirectoryBounds(
  fd: number,
  fileSize: number,
): { totalEntries: number; cdSize: number; cdOffset: number; eocdFileOffset: number } {
  if (fileSize < 22) {
    throw new Error('更新压缩包格式无效（文件过小）')
  }
  const tailLen = Math.min(fileSize, 65_557)
  const tailStart = fileSize - tailLen
  const tail = readExactAt(fd, tailStart, tailLen)
  const eocdRel = findZipEocdInTail(tail, tailStart, fileSize)
  if (eocdRel === -1) {
    throw new Error('更新压缩包格式无效（未找到 ZIP 中央目录结束记录）')
  }
  const eocdFileOffset = tailStart + eocdRel

  let totalEntries = tail.readUInt16LE(eocdRel + 10)
  let cdSize = tail.readUInt32LE(eocdRel + 12)
  let cdOffset = tail.readUInt32LE(eocdRel + 16)
  const needsZip64 =
    totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff

  if (eocdFileOffset >= 20) {
    const locatorBuf = readExactAt(fd, eocdFileOffset - 20, 20)
    if (locatorBuf.readUInt32LE(0) === ZIP64_EOCD_LOCATOR_SIG) {
      const zip64Offset = toSafeNumber(locatorBuf.readBigUInt64LE(8), 'zip64EocdOffset')
      if (zip64Offset + 56 > eocdFileOffset - 20) {
        throw new Error('更新压缩包 ZIP64 中央目录结束记录越界')
      }
      const z64 = readExactAt(fd, zip64Offset, 56)
      if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
        throw new Error('更新压缩包 ZIP64 中央目录结束记录签名非法')
      }
      totalEntries = toSafeNumber(z64.readBigUInt64LE(32), 'zip64TotalEntries')
      cdSize = toSafeNumber(z64.readBigUInt64LE(40), 'zip64CdSize')
      cdOffset = toSafeNumber(z64.readBigUInt64LE(48), 'zip64CdOffset')
    } else if (needsZip64) {
      throw new Error('更新压缩包声明了 ZIP64 但缺少 ZIP64 定位记录')
    }
  } else if (needsZip64) {
    throw new Error('更新压缩包声明了 ZIP64 但文件偏移不足')
  }

  if (cdSize > MAX_CENTRAL_DIR_BYTES) {
    throw new Error(`更新压缩包中央目录过大：${String(cdSize)} 字节`)
  }
  if (cdOffset + cdSize > eocdFileOffset || cdOffset + cdSize > fileSize) {
    throw new Error('更新压缩包中央目录越界')
  }
  return { totalEntries, cdSize, cdOffset, eocdFileOffset }
}

function parseZip64ExtraFields(
  extra: Buffer,
  uncompSize32: number,
  compSize32: number,
  localOffset32: number,
): { compSize: number; localOffset: number } {
  let compSize = compSize32
  let localOffset = localOffset32
  let pos = 0
  while (pos + 4 <= extra.byteLength) {
    const headerId = extra.readUInt16LE(pos)
    const dataSize = extra.readUInt16LE(pos + 2)
    const dataStart = pos + 4
    const dataEnd = dataStart + dataSize
    if (dataEnd > extra.byteLength) break
    if (headerId === 0x0001) {
      let fieldPos = dataStart
      if (uncompSize32 === 0xffffffff) {
        if (fieldPos + 8 > dataEnd) throw new Error('更新压缩包 ZIP64 扩展字段截断')
        fieldPos += 8
      }
      if (compSize32 === 0xffffffff) {
        if (fieldPos + 8 > dataEnd) throw new Error('更新压缩包 ZIP64 扩展字段截断')
        compSize = toSafeNumber(extra.readBigUInt64LE(fieldPos), 'zip64CompSize')
        fieldPos += 8
      }
      if (localOffset32 === 0xffffffff) {
        if (fieldPos + 8 > dataEnd) throw new Error('更新压缩包 ZIP64 扩展字段截断')
        localOffset = toSafeNumber(extra.readBigUInt64LE(fieldPos), 'zip64LocalOffset')
      }
      return { compSize, localOffset }
    }
    pos = dataEnd
  }
  if (compSize32 === 0xffffffff || localOffset32 === 0xffffffff) {
    throw new Error('更新压缩包条目声明了 ZIP64 但缺少 ZIP64 扩展字段')
  }
  return { compSize, localOffset }
}

function readZipSymlinkTargetFromFd(
  fd: number,
  fileSize: number,
  localHeaderOffset: number,
  compSize: number,
  method: number,
): string {
  if (localHeaderOffset + 30 > fileSize) {
    throw new Error('更新压缩包符号链接条目头部损坏')
  }
  const localHdr = readExactAt(fd, localHeaderOffset, 30)
  if (localHdr.readUInt32LE(0) !== LOCAL_HEADER_SIG) {
    throw new Error('更新压缩包符号链接条目头部损坏')
  }
  if (compSize > MAX_SYMLINK_COMPRESSED_BYTES) {
    throw new Error('更新压缩包符号链接条目异常过大')
  }
  const localNameLen = localHdr.readUInt16LE(26)
  const localExtraLen = localHdr.readUInt16LE(28)
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
  const dataEnd = dataStart + compSize
  if (dataEnd > fileSize) {
    throw new Error('更新压缩包符号链接条目数据截断')
  }
  const raw = compSize > 0 ? readExactAt(fd, dataStart, compSize) : Buffer.alloc(0)
  const payload =
    method === 0
      ? raw
      : method === 8
        ? inflateRawSync(raw, { maxOutputLength: MAX_SYMLINK_TARGET_BYTES })
        : null
  if (payload === null) {
    throw new Error(`更新压缩包符号链接使用了不支持的压缩方式：${String(method)}`)
  }
  return payload.toString('utf8')
}

function normalizeEntryKey(entryPath: string): string {
  return posix.normalize(entryPath.replace(/\/+$/, '')).toLowerCase()
}

function assertSafeSymlinkTarget(entryPath: string, target: string): void {
  if (target.length === 0 || target.includes('\0') || target.startsWith('/') || target.includes('\\')) {
    throw new Error(`更新压缩包包含危险绝对符号链接：${entryPath} -> ${target}`)
  }
  const normalizedEntry = posix.normalize(entryPath.replace(/\/+$/, ''))
  const entryDir = posix.dirname(normalizedEntry)
  const resolved = posix.normalize(entryDir === '.' ? target : `${entryDir}/${target}`)
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
    throw new Error(`更新压缩包符号链接越界：${entryPath} -> ${target}`)
  }
  const topSegment = normalizedEntry.split('/')[0] ?? ''
  if (!topSegment.toLowerCase().endsWith('.app') || !normalizedEntry.includes('/')) {
    throw new Error(`更新压缩包包含可疑顶层符号链接：${entryPath}`)
  }
  const resolvedTop = resolved.split('/')[0] ?? ''
  if (resolvedTop.toLowerCase() !== topSegment.toLowerCase()) {
    throw new Error(`更新压缩包符号链接逃逸 .app 目录：${entryPath} -> ${target}`)
  }
}

/**
 * Node 侧 ZIP 中央目录严格预检（fail-closed、按需分块读取、支持 ZIP64 与 APFS 大小写不敏感穿透检测）：
 * - 在 `ditto -xk` 解压之前拒绝非 ZIP/损坏归档、路径穿越、`.`/`..`、越界/绝对符号链接及经由符号链接写入的条目。
 */
export function inspectZipArchiveSecurity(zipPath: string): void {
  const fd = openSync(zipPath, 'r')
  try {
    const fileSize = fstatSync(fd).size
    const { totalEntries, cdSize, cdOffset } = resolveCentralDirectoryBounds(fd, fileSize)
    const cdBuf = cdSize > 0 ? readExactAt(fd, cdOffset, cdSize) : Buffer.alloc(0)

    const symlinkPaths = new Set<string>()
    const allEntries: string[] = []
    let cursor = 0
    for (let i = 0; i < totalEntries; i += 1) {
      if (cursor + 46 > cdBuf.byteLength || cdBuf.readUInt32LE(cursor) !== CD_HEADER_SIG) {
        throw new Error('更新压缩包中央目录签名非法')
      }
      const method = cdBuf.readUInt16LE(cursor + 10)
      const compSize32 = cdBuf.readUInt32LE(cursor + 20)
      const uncompSize32 = cdBuf.readUInt32LE(cursor + 24)
      const nameLen = cdBuf.readUInt16LE(cursor + 28)
      const extraLen = cdBuf.readUInt16LE(cursor + 30)
      const commentLen = cdBuf.readUInt16LE(cursor + 32)
      const extAttr = cdBuf.readUInt32LE(cursor + 38)
      const localOffset32 = cdBuf.readUInt32LE(cursor + 42)
      const nameStart = cursor + 46
      const nameEnd = nameStart + nameLen
      const extraEnd = nameEnd + extraLen
      const nextCursor = extraEnd + commentLen
      if (nextCursor > cdBuf.byteLength) {
        throw new Error('更新压缩包文件名越界')
      }

      const entryPath = cdBuf.subarray(nameStart, nameEnd).toString('utf8')
      if (!isSafeZipEntryPath(entryPath)) {
        throw new Error(`更新压缩包包含非法路径条目：${entryPath}`)
      }
      allEntries.push(entryPath)

      const unixMode = (extAttr >>> 16) & 0o170000
      if (unixMode === 0o120000) {
        const extra = extraLen > 0 ? cdBuf.subarray(nameEnd, extraEnd) : Buffer.alloc(0)
        const { compSize, localOffset } =
          compSize32 === 0xffffffff || localOffset32 === 0xffffffff
            ? parseZip64ExtraFields(extra, uncompSize32, compSize32, localOffset32)
            : { compSize: compSize32, localOffset: localOffset32 }
        const target = readZipSymlinkTargetFromFd(fd, fileSize, localOffset, compSize, method)
        assertSafeSymlinkTarget(entryPath, target)
        symlinkPaths.add(normalizeEntryKey(entryPath))
      }
      cursor = nextCursor
    }
    if (cursor !== cdBuf.byteLength) {
      throw new Error('更新压缩包中央目录长度与条目数不匹配')
    }

    if (symlinkPaths.size > 0) {
      for (const entry of allEntries) {
        const normalized = normalizeEntryKey(entry)
        const parts = normalized.split('/')
        let prefix = ''
        for (let i = 0; i < parts.length - 1; i += 1) {
          prefix = prefix.length === 0 ? parts[i]! : `${prefix}/${parts[i]!}`
          if (symlinkPaths.has(prefix)) {
            throw new Error(`更新压缩包存在经由符号链接写入的危险条目：${entry}`)
          }
        }
      }
    }
  } finally {
    closeSync(fd)
  }
}
