import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { ReleaseError } from './errors.js'

/**
 * 可复现的 ustar 打包。
 *
 * - 只收普通文件和目录；symlink、FIFO、设备、socket 一律拒绝（构建侧应先拷贝实体）。
 * - 条目按路径的 UTF-8 字节序排序，mtime/uid/gid 固定为 0，mode 归一化为目录 0755、
 *   文件含任一执行位 0755 否则 0644，因此同输入两次打包的 sha256 相同。
 * - 超过 100 字节的路径使用 ustar `prefix` 字段拆分（不用 PAX）；装不下时抛
 *   `LIMIT_EXCEEDED`。详见 README。
 */

const BLOCK_BYTES = 512
const NAME_MAX_BYTES = 100
const PREFIX_MAX_BYTES = 155

export interface PackTarGzOptions {
  /** 源目录；其内容（而非目录名本身）进入归档。 */
  srcDir: string
  /** 可选顶层前缀目录，如 `starhive-gateway-0.1.0`；必须是安全的相对路径。 */
  prefix?: string
}

interface PackEntry {
  /** 相对路径，不带尾部斜杠，使用 `/` 分隔。 */
  name: string
  absolute: string
  kind: 'file' | 'dir'
  /** 已归一化：目录 0755，文件 0755/0644。 */
  mode: number
  size: number
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function unsafe(message: string): ReleaseError {
  return new ReleaseError('UNSAFE_ENTRY', message)
}

/** 校验并规范化前缀：安全相对路径，去掉尾部斜杠；空串视为无前缀。 */
function normalizePrefix(prefix: string | undefined): string | undefined {
  if (prefix === undefined) return undefined
  let value = prefix
  while (value.endsWith('/')) value = value.slice(0, -1)
  if (value === '') return undefined
  if (value.includes('\\')) throw unsafe(`prefix must use forward slashes: ${prefix}`)
  if (value.includes('\0')) throw unsafe('prefix must not contain NUL')
  if (value.startsWith('/')) throw unsafe(`prefix must be relative: ${prefix}`)
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '') throw unsafe(`prefix has an empty segment: ${prefix}`)
    if (segment === '.' || segment === '..') throw unsafe(`prefix must not contain . or ..: ${prefix}`)
  }
  return value
}

async function collectEntries(srcDir: string, prefix: string | undefined): Promise<PackEntry[]> {
  let rootStat
  try {
    rootStat = await lstat(srcDir)
  } catch (error) {
    throw new ReleaseError('IO_ERROR', `cannot stat srcDir ${srcDir}: ${(error as Error).message}`)
  }
  if (!rootStat.isDirectory()) {
    throw unsafe(`srcDir is not a directory: ${srcDir}`)
  }

  const entries: PackEntry[] = []
  if (prefix !== undefined) {
    entries.push({ name: prefix, absolute: srcDir, kind: 'dir', mode: 0o755, size: 0 })
  }

  const walk = async (dirAbs: string, relParts: readonly string[]): Promise<void> => {
    let dirents
    try {
      dirents = await readdir(dirAbs, { withFileTypes: true })
    } catch (error) {
      throw new ReleaseError('IO_ERROR', `cannot read directory ${dirAbs}: ${(error as Error).message}`)
    }
    // readdir 顺序依赖文件系统；排序交给最终 entries 排序，这里只保证结果不依赖遍历顺序。
    for (const dirent of dirents) {
      const absolute = join(dirAbs, dirent.name)
      const relPartsChild = [...relParts, dirent.name]
      const name = relPartsChild.join('/')
      let stat
      try {
        stat = await lstat(absolute)
      } catch (error) {
        throw new ReleaseError('IO_ERROR', `cannot stat ${name}: ${(error as Error).message}`)
      }
      if (stat.isSymbolicLink()) {
        throw unsafe(`symlink is not allowed in release: ${name}`)
      }
      if (stat.isDirectory()) {
        entries.push({ name, absolute, kind: 'dir', mode: 0o755, size: 0 })
        await walk(absolute, relPartsChild)
        continue
      }
      if (stat.isFile()) {
        const mode = (stat.mode & 0o111) !== 0 ? 0o755 : 0o644
        entries.push({ name, absolute, kind: 'file', mode, size: stat.size })
        continue
      }
      throw unsafe(`unsupported file type in release: ${name}`)
    }
  }

  await walk(srcDir, prefix === undefined ? [] : [prefix])

  entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
  for (let i = 1; i < entries.length; i += 1) {
    if (entries[i - 1]?.name === entries[i]?.name) {
      throw unsafe(`duplicate entry after applying prefix: ${entries[i]?.name ?? ''}`)
    }
  }
  return entries
}

/**
 * 把路径拆成 ustar 的 name/prefix 字段。目录条目可带一个尾部斜杠。
 * 无法用 ustar 表示时抛 LIMIT_EXCEEDED（不写 PAX 头）。
 */
export function splitUstarPath(path: string): { name: string; prefix: string } {
  if (utf8Length(path) <= NAME_MAX_BYTES) return { name: path, prefix: '' }

  const trailingSlash = path.endsWith('/')
  const core = trailingSlash ? path.slice(0, -1) : path
  const suffix = trailingSlash ? '/' : ''
  for (let index = 0; index < core.length; index += 1) {
    if (core[index] !== '/') continue
    const prefix = core.slice(0, index)
    const name = core.slice(index + 1) + suffix
    if (name === '') continue
    if (utf8Length(prefix) <= PREFIX_MAX_BYTES && utf8Length(name) <= NAME_MAX_BYTES) {
      return { name, prefix }
    }
  }
  throw new ReleaseError(
    'LIMIT_EXCEEDED',
    `path cannot be represented with ustar name/prefix fields: ${path}`,
  )
}

function writeOctal(header: Buffer, offset: number, width: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ReleaseError('LIMIT_EXCEEDED', `negative or unsafe tar numeric value: ${value}`)
  }
  const text = value.toString(8)
  if (text.length > width - 1) {
    throw new ReleaseError('LIMIT_EXCEEDED', `tar field of ${width} bytes cannot hold ${value}`)
  }
  header.write(`${text.padStart(width - 1, '0')}\0`, offset, width, 'ascii')
}

function makeHeader(args: {
  name: string
  prefix: string
  mode: number
  size: number
  typeflag: '0' | '5'
}): Buffer {
  const header = Buffer.alloc(BLOCK_BYTES)
  header.write(args.name, 0, NAME_MAX_BYTES, 'utf8')
  writeOctal(header, 100, 8, args.mode)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, args.size)
  writeOctal(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write(args.typeflag, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'binary')
  header.write('00', 263, 2, 'ascii')
  if (args.prefix !== '') header.write(args.prefix, 345, PREFIX_MAX_BYTES, 'utf8')

  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  return header
}

function padToBlock(data: Buffer): Buffer {
  const remainder = data.length % BLOCK_BYTES
  if (remainder === 0) return data
  return Buffer.concat([data, Buffer.alloc(BLOCK_BYTES - remainder)])
}

async function readFileExactly(entry: PackEntry): Promise<Buffer> {
  let handle
  try {
    // O_NOFOLLOW：即使 lstat 与读取之间被换成 symlink，也不会跟随。
    handle = await open(entry.absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    throw new ReleaseError('IO_ERROR', `cannot open ${entry.name}: ${(error as Error).message}`)
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw unsafe(`entry is no longer a regular file: ${entry.name}`)
    const data = await handle.readFile()
    if (data.length !== entry.size) {
      throw unsafe(`file changed while packing: ${entry.name}`)
    }
    return data
  } finally {
    await handle.close()
  }
}

/**
 * 打包为 `.tar.gz`，返回完整 Buffer。同输入（内容相同，与文件 mtime 无关）产出同字节。
 */
export async function packTarGz(options: PackTarGzOptions): Promise<Buffer> {
  const prefix = normalizePrefix(options.prefix)
  const entries = await collectEntries(options.srcDir, prefix)

  const chunks: Buffer[] = []
  for (const entry of entries) {
    const isDir = entry.kind === 'dir'
    const rawName = isDir ? `${entry.name}/` : entry.name
    const { name, prefix: headerPrefix } = splitUstarPath(rawName)
    const data = isDir ? undefined : await readFileExactly(entry)
    chunks.push(
      makeHeader({
        name,
        prefix: headerPrefix,
        mode: entry.mode,
        size: isDir ? 0 : entry.size,
        typeflag: isDir ? '5' : '0',
      }),
    )
    if (data !== undefined) chunks.push(padToBlock(data))
  }
  chunks.push(Buffer.alloc(BLOCK_BYTES * 2))

  const tar = Buffer.concat(chunks)
  return gzipSync(tar, { level: 9 })
}
