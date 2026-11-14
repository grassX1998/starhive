import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it } from 'vitest'

import { extractTarGzStrict, packTarGz, ReleaseError, sha256Hex } from './index.js'

const temps: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-release-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function writeOctal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(`${value.toString(8).padStart(width - 1, '0')}\0`, offset, width, 'ascii')
}

interface RawEntry {
  name: string
  type?: string
  data?: Buffer | string
  mode?: number
  /** 覆盖头部 size（用于构造截断/超限归档）。 */
  size?: number
  linkname?: string
  prefix?: string
}

function rawHeader(entry: RawEntry, size: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(entry.name, 0, 100, 'utf8')
  writeOctal(header, 100, 8, entry.mode ?? 0o644)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write(entry.type ?? '0', 156, 1, 'ascii')
  if (entry.linkname !== undefined) header.write(entry.linkname, 157, 100, 'utf8')
  header.write('ustar\0', 257, 6, 'binary')
  header.write('00', 263, 2, 'ascii')
  if (entry.prefix !== undefined) header.write(entry.prefix, 345, 155, 'utf8')

  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  return header
}

function buildTar(entries: readonly RawEntry[]): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data ?? '')
    const size = entry.size ?? data.length
    chunks.push(rawHeader(entry, size))
    chunks.push(data)
    const remainder = data.length % 512
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder))
  }
  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

function tgz(entries: readonly RawEntry[]): Buffer {
  return gzipSync(buildTar(entries))
}

async function expectRejected(
  archive: Buffer,
  expectedCode: string,
  limits?: { maxEntries?: number; maxTotalBytes?: number; maxFileBytes?: number },
): Promise<void> {
  const parent = await tempDir()
  const archivePath = join(parent, 'artifact.tgz')
  await writeFile(archivePath, archive)
  const destDir = join(parent, 'out')

  let caught: unknown
  try {
    await extractTarGzStrict({ archive: archivePath, destDir, ...(limits ? { limits } : {}) })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ReleaseError)
  expect((caught as ReleaseError).code).toBe(expectedCode)

  await expect(lstat(destDir)).rejects.toMatchObject({ code: 'ENOENT' })
  const leftovers = (await readdir(parent)).filter(name => name.startsWith('.staging-'))
  expect(leftovers).toEqual([])
}

async function listFiles(root: string, relParts: readonly string[] = []): Promise<string[]> {
  const out: string[] = []
  for (const dirent of await readdir(join(root, ...relParts), { withFileTypes: true })) {
    const parts = [...relParts, dirent.name]
    if (dirent.isDirectory()) {
      out.push(`${parts.join('/')}/`)
      out.push(...(await listFiles(root, parts)))
    } else {
      out.push(parts.join('/'))
    }
  }
  return out.sort()
}

describe('packTarGz', () => {
  it('打包 → 解包往返：内容、目录结构与 0755/0644 权限一致', async () => {
    const root = await tempDir()
    const srcDir = join(root, 'src')
    await mkdir(join(srcDir, 'nested', 'deep'), { recursive: true })
    await mkdir(join(srcDir, 'empty'), { recursive: true })
    await writeFile(join(srcDir, 'plain.txt'), 'hello release\n')
    await chmod(join(srcDir, 'plain.txt'), 0o600)
    await writeFile(join(srcDir, 'run.sh'), '#!/bin/sh\necho hi\n')
    await chmod(join(srcDir, 'run.sh'), 0o755)
    await writeFile(join(srcDir, 'nested', 'deep', 'x.bin'), Buffer.from([0, 1, 2, 250]))

    const archive = await packTarGz({ srcDir })
    const fromPath = join(root, 'from-path')
    await writeFile(join(root, 'a.tgz'), archive)
    const result = await extractTarGzStrict({ archive: join(root, 'a.tgz'), destDir: fromPath })
    expect(result).toMatchObject({ entries: 6, files: 3, dirs: 3 })
    expect(result.totalBytes).toBe(
      Buffer.byteLength('hello release\n') + Buffer.byteLength('#!/bin/sh\necho hi\n') + 4,
    )

    const fromBuffer = join(root, 'from-buffer')
    await extractTarGzStrict({ archive, destDir: fromBuffer })
    expect(await listFiles(fromBuffer)).toEqual(await listFiles(fromPath))

    for (const dest of [fromPath, fromBuffer]) {
      expect(await readFile(join(dest, 'plain.txt'), 'utf8')).toBe('hello release\n')
      expect(await readFile(join(dest, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho hi\n')
      expect(Array.from(await readFile(join(dest, 'nested', 'deep', 'x.bin')))).toEqual([0, 1, 2, 250])
      expect((await stat(join(dest, 'plain.txt'))).mode & 0o777).toBe(0o644)
      expect((await stat(join(dest, 'run.sh'))).mode & 0o777).toBe(0o755)
      expect((await stat(join(dest, 'nested'))).mode & 0o777).toBe(0o755)
      expect((await stat(join(dest, 'empty'))).mode & 0o777).toBe(0o755)
    }
  })

  it('同输入两次打包 sha256 相同（源文件 mtime 不同也不影响）', async () => {
    const root = await tempDir()
    const srcDir = join(root, 'src')
    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'a.txt'), 'same content')
    await writeFile(join(srcDir, 'b.txt'), 'other content')

    const first = await packTarGz({ srcDir })
    await utimes(join(srcDir, 'a.txt'), new Date('2030-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'))
    const second = await packTarGz({ srcDir })
    expect(sha256Hex(second)).toBe(sha256Hex(first))
    expect(second.equals(first)).toBe(true)
  })

  it('支持 >100 字节路径（ustar prefix 字段）并保留 prefix 选项', async () => {
    const root = await tempDir()
    const srcDir = join(root, 'src')
    const longDir = join('a'.repeat(60), 'b'.repeat(60))
    await mkdir(join(srcDir, longDir), { recursive: true })
    await writeFile(join(srcDir, longDir, 'deep.txt'), 'long path')
    await mkdir(join(srcDir, 'top'), { recursive: true })
    await writeFile(join(srcDir, 'top', 'file.txt'), 'top')

    const prefix = `starhive-${'p'.repeat(20)}-0.1.0`
    const archive = await packTarGz({ srcDir, prefix })
    const destDir = join(root, 'out')
    await extractTarGzStrict({ archive, destDir })

    expect(await readFile(join(destDir, prefix, longDir, 'deep.txt'), 'utf8')).toBe('long path')
    expect(await readFile(join(destDir, prefix, 'top', 'file.txt'), 'utf8')).toBe('top')
  })

  it('拒绝 symlink 源条目', async () => {
    const root = await tempDir()
    const srcDir = join(root, 'src')
    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'target.txt'), 'x')
    await symlink(join(srcDir, 'target.txt'), join(srcDir, 'link.txt'))

    await expect(packTarGz({ srcDir })).rejects.toMatchObject({
      code: 'UNSAFE_ENTRY',
    })
  })
})

describe('extractTarGzStrict', () => {
  it('destDir 已存在时拒绝，且不创建 staging', async () => {
    const parent = await tempDir()
    const destDir = join(parent, 'out')
    await mkdir(destDir)
    await writeFile(join(parent, 'a.tgz'), tgz([{ name: 'a.txt', data: 'a' }]))

    await expect(extractTarGzStrict({ archive: join(parent, 'a.tgz'), destDir })).rejects.toMatchObject(
      { code: 'DEST_EXISTS' },
    )
    expect((await readdir(parent)).filter(name => name.startsWith('.staging-'))).toEqual([])
  })

  it('只按 0755/0644 设置权限，丢弃 setuid/setgid/sticky 与其他 mode 位', async () => {
    const parent = await tempDir()
    const destDir = join(parent, 'out')
    const archive = tgz([
      { name: 'bin/', type: '5', mode: 0o777 },
      { name: 'bin/setuid', data: 'x', mode: 0o4755 },
      { name: 'bin/private', data: 'y', mode: 0o600 },
      // 没有显式目录条目时，隐式父目录也必须归一化为 0755。
      { name: 'implicit/deep/file', data: 'z', mode: 0o666 },
    ])
    await extractTarGzStrict({ archive, destDir })

    expect((await stat(join(destDir, 'bin'))).mode & 0o777).toBe(0o755)
    expect((await stat(join(destDir, 'bin', 'setuid'))).mode & 0o777).toBe(0o755)
    expect((await stat(join(destDir, 'bin', 'private'))).mode & 0o777).toBe(0o644)
    expect((await stat(join(destDir, 'implicit'))).mode & 0o777).toBe(0o755)
    expect((await stat(join(destDir, 'implicit', 'deep'))).mode & 0o777).toBe(0o755)
    expect((await stat(join(destDir, 'implicit', 'deep', 'file'))).mode & 0o777).toBe(0o644)
  })

  it('拒绝不安全路径：绝对路径、..、空段、反斜杠、NUL', async () => {
    for (const name of ['/etc/passwd', '../x', 'a/../../x', 'a//b', 'a\\b', 'C:/x']) {
      await expectRejected(tgz([{ name, data: 'x' }]), 'UNSAFE_ENTRY')
    }
    // 头部 name 字段内嵌 NUL 属于畸形归档，按损坏处理。
    await expectRejected(tgz([{ name: 'a\0b', data: 'x' }]), 'ARCHIVE_CORRUPT')
  })

  it('拒绝 symlink/hardlink/FIFO/字符设备/块设备/未知类型', async () => {
    for (const type of ['2', '1', '6']) {
      await expectRejected(tgz([{ name: 'entry', type, linkname: 'target' }]), 'UNSAFE_ENTRY')
    }
    for (const type of ['3', '4']) {
      await expectRejected(tgz([{ name: 'dev', type }]), 'UNSAFE_ENTRY')
    }
    await expectRejected(tgz([{ name: 'weird', type: 'Z' }]), 'UNSAFE_ENTRY')
    await expectRejected(
      tgz([{ name: 'PaxHeader', type: 'x', data: '30 path=../../etc/passwd\n' }]),
      'UNSAFE_ENTRY',
    )
  })

  it('拒绝重复路径', async () => {
    await expectRejected(
      tgz([
        { name: 'dup.txt', data: 'one' },
        { name: 'dup.txt', data: 'two' },
      ]),
      'UNSAFE_ENTRY',
    )
  })

  it('拒绝超出条目数/单文件/总字节限额', async () => {
    await expectRejected(
      tgz([
        { name: 'a', data: '1' },
        { name: 'b', data: '2' },
        { name: 'c', data: '3' },
      ]),
      'LIMIT_EXCEEDED',
      { maxEntries: 2 },
    )
    await expectRejected(tgz([{ name: 'big', data: '0123456789' }]), 'LIMIT_EXCEEDED', {
      maxFileBytes: 4,
    })
    await expectRejected(
      tgz([
        { name: 'x', data: '0123456789' },
        { name: 'y', data: '0123456789' },
      ]),
      'LIMIT_EXCEEDED',
      { maxTotalBytes: 15 },
    )
  })

  it('拒绝截断的 tar 数据、损坏的 gzip、错误的头部校验和', async () => {
    const full = buildTar([{ name: 'file.txt', data: '0123456789' }])
    await expectRejected(gzipSync(full.subarray(0, 700)), 'ARCHIVE_CORRUPT')

    const valid = tgz([{ name: 'file.txt', data: '0123456789' }])
    await expectRejected(valid.subarray(0, valid.length - 8), 'ARCHIVE_CORRUPT')

    const corrupt = buildTar([{ name: 'file.txt', data: '0123456789' }])
    corrupt[0] = corrupt[0] === 0x66 ? 0x67 : 0x66
    await expectRejected(gzipSync(corrupt), 'ARCHIVE_CORRUPT')
  })
})
