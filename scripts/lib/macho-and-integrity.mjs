import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** node-pty 1.1.0 的 npm tarball；integrity 运行时从 pnpm-lock.yaml 读取。 */
export const NODE_PTY_VERSION = '1.1.0'
export const NODE_PTY_TARBALL_URL = `https://registry.npmjs.org/node-pty/-/node-pty-${NODE_PTY_VERSION}.tgz`

/** Mach-O cputype 常量。 */
const MACHO_CPU_TYPE = {
  x64: 0x01000007,
  arm64: 0x0100000c,
}
const MACHO_MAGIC = {
  thin32BE: 0xfeedface,
  thin32LE: 0xcefaedfe,
  thin64BE: 0xfeedfacf,
  thin64LE: 0xcffaedfe,
  fatBE: 0xcafebabe,
  fatLE: 0xbebafeca,
  fat64BE: 0xcafebabf,
  fat64LE: 0xbfbafeca,
}

/**
 * 解析 Mach-O 头部的 CPU 类型。支持 thin（32/64 位，大小端）与 fat/universal（含 fat64）。
 * 非 Mach-O 或头部被截断时返回 undefined——调用方据此报错。
 */
export function readMachOCpuTypes(buffer) {
  if (buffer.length < 4) return undefined
  const magic = buffer.readUInt32BE(0)
  switch (magic) {
    case MACHO_MAGIC.thin64BE:
    case MACHO_MAGIC.thin32BE:
      return buffer.length >= 8 ? [buffer.readUInt32BE(4)] : undefined
    case MACHO_MAGIC.thin64LE:
    case MACHO_MAGIC.thin32LE:
      return buffer.length >= 8 ? [buffer.readUInt32LE(4)] : undefined
    case MACHO_MAGIC.fatBE:
      return readFatCpuTypes(buffer, 'be', false)
    case MACHO_MAGIC.fat64BE:
      return readFatCpuTypes(buffer, 'be', true)
    case MACHO_MAGIC.fatLE:
      return readFatCpuTypes(buffer, 'le', false)
    case MACHO_MAGIC.fat64LE:
      return readFatCpuTypes(buffer, 'le', true)
    default:
      return undefined
  }
}

function readFatCpuTypes(buffer, endian, is64) {
  if (buffer.length < 8) return undefined
  const count = endian === 'be' ? buffer.readUInt32BE(4) : buffer.readUInt32LE(4)
  const entryBytes = is64 ? 32 : 20
  const types = []
  for (let index = 0; index < count; index += 1) {
    const offset = 8 + index * entryBytes
    if (offset + 4 > buffer.length) return undefined
    types.push(endian === 'be' ? buffer.readUInt32BE(offset) : buffer.readUInt32LE(offset))
  }
  return types
}

/** darwin 平台 → 期望的 Mach-O 架构（arm64 / x64）。 */
export function machoArchOfPlatform(platform) {
  if (platform === 'darwin-arm64') return 'arm64'
  if (platform === 'darwin-x64') return 'x64'
  throw new Error(`platform has no Mach-O arch: ${platform}`)
}

/** 断言二进制包含目标架构；fat 包只要包含目标架构即可。 */
export function assertMachOArch(buffer, arch, label) {
  const expected = MACHO_CPU_TYPE[arch]
  if (expected === undefined) throw new Error(`unknown Mach-O arch: ${arch}`)
  const types = readMachOCpuTypes(buffer)
  if (types === undefined) throw new Error(`${label} is not a Mach-O binary`)
  if (!types.includes(expected)) {
    const found = types.map(type => `0x${type.toString(16)}`).join(', ')
    throw new Error(
      `${label} CPU type ${found} does not match ${arch} (expected 0x${expected.toString(16)})`,
    )
  }
  return types
}

/** 只读头部：node 二进制很大，不需要整个读入内存。fat 头最多几十项，64 KiB 足够。 */
export async function readMachOHeader(path) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(64 * 1024)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function sha512Integrity(buffer) {
  return `sha512-${createHash('sha512').update(buffer).digest('base64')}`
}

/** 校验 `sha512-<base64>` 形式的 npm integrity（pnpm-lock.yaml 的 resolution.integrity）。 */
export function verifyIntegrity(buffer, expected) {
  return sha512Integrity(buffer) === expected
}

/** integrity 不符即抛错：node-pty tarball 等下载用它做构建失败闸门。 */
export function assertIntegrity(buffer, expected, label = 'artifact') {
  if (!verifyIntegrity(buffer, expected)) {
    throw new Error(`${label} integrity mismatch (expected ${expected})`)
  }
  return buffer
}

/** 从 pnpm-lock.yaml 读 node-pty 的 integrity；锁文件与二进制必须来自同一个 tarball。 */
export function readNodePtyIntegrity(lockText) {
  const escapedVersion = NODE_PTY_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(
    `^\\s{2}node-pty@${escapedVersion}:\\s*\\n\\s+resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`,
    'm',
  )
  const match = lockText.match(re)
  if (match === null) throw new Error(`pnpm-lock.yaml has no node-pty@${NODE_PTY_VERSION} integrity`)
  return match[1]
}

async function downloadFile(url, dest) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`download failed: ${url} -> HTTP ${response.status}`)
  const data = Buffer.from(await response.arrayBuffer())
  await writeFile(dest, data)
  return data
}

/**
 * 复用缓存里已校验过的下载；缓存损坏/不符时重下一次，新下载仍不符则构建失败。
 * `verify` 接收文件内容，返回 true 表示通过。
 */
export async function ensureCachedFile({ cacheDir, fileName, url, verify, label }) {
  await mkdir(cacheDir, { recursive: true })
  const dest = join(cacheDir, fileName)
  if (existsSync(dest)) {
    if (verify(await readFile(dest))) return dest
    process.stderr.write(`[build-release] cache is invalid, redownloading ${label}: ${dest}\n`)
    await rm(dest, { force: true })
  }
  const data = await downloadFile(url, dest)
  if (!verify(data)) {
    await rm(dest, { force: true })
    throw new Error(`${label} verification failed: ${url}`)
  }
  return dest
}

export function extractTgz(tgzPath, destDir) {
  execFileSync('tar', ['-xzf', tgzPath, '-C', destDir], { stdio: 'pipe' })
}

/**
 * darwin broker 的 node-pty 布局：只放 package.json、lib/、prebuilds/darwin-<arch>/。
 * 不能带 build/Release 或 build/Debug——node-pty 会优先从这两处加载，找不到才落到 prebuilds。
 * spawn-helper 在 npm tarball 里是 0644，必须改成 0755，否则 posix_spawnp 会失败。
 */
export async function prepareNodePtyDarwin({ extractedDir, targetDir, arch }) {
  const source = join(extractedDir, 'package')
  const target = join(targetDir, 'node_modules', 'node-pty')
  await mkdir(target, { recursive: true })
  for (const item of ['package.json', 'lib']) {
    const from = join(source, item)
    if (!existsSync(from)) throw new Error(`node-pty tarball is missing ${item}`)
    await cp(from, join(target, item), { recursive: true, dereference: true })
  }
  const prebuildName = `darwin-${arch}`
  const prebuildSource = join(source, 'prebuilds', prebuildName)
  if (!existsSync(prebuildSource)) {
    throw new Error(`node-pty tarball is missing prebuilds/${prebuildName}`)
  }
  await cp(prebuildSource, join(target, 'prebuilds', prebuildName), {
    recursive: true,
    dereference: true,
  })
  for (const name of ['pty.node', 'spawn-helper']) {
    if (!existsSync(join(target, 'prebuilds', prebuildName, name))) {
      throw new Error(`node-pty prebuilds/${prebuildName}/${name} is missing`)
    }
  }
  const helper = join(target, 'prebuilds', prebuildName, 'spawn-helper')
  await chmod(helper, 0o755)
  return target
}
