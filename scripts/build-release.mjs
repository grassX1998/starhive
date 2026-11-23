#!/usr/bin/env node
/**
 * 构建 starhive 发布制品（architecture.md §3「制品与信任链」）。
 *
 *   node scripts/build-release.mjs [--out dist] [--key <private.pem>]
 *                                  [--version-suffix <s>] [--only gateway|broker]
 *                                  [--platform linux-x64|darwin-arm64|darwin-x64]
 *
 * 产出（每个目标 × 平台）：
 *   dist/starhive-<kind>-<version>-<platform>.tgz
 *   dist/starhive-<kind>-<version>-<platform>.manifest.json   （签名对象：原始字节）
 *   dist/starhive-<kind>-<version>-<platform>.manifest.sig
 * launcher 是纯 JS，平台记为 any；gateway 只产出 linux-x64。
 * 另写 dist/release-signing.pub.pem；私钥永不打印。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { build } from 'tsup'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// 根 package.json 不依赖 workspace 包；从各自 lib/ 产物动态导入，缺产物时先构建。
let protocolApi
let releaseApi

function ensureBuilt(filter, libFile) {
  if (!existsSync(libFile)) {
    execFileSync('pnpm', ['--filter', filter, 'build'], { cwd: repoRoot, stdio: 'inherit' })
  }
}

async function loadWorkspaceApis() {
  ensureBuilt('@starhive/protocol', join(repoRoot, 'packages/protocol/lib/index.js'))
  ensureBuilt('@starhive/release', join(repoRoot, 'packages/release/lib/index.js'))
  protocolApi = await import(pathToFileURL(join(repoRoot, 'packages/protocol/lib/index.js')).href)
  releaseApi = await import(pathToFileURL(join(repoRoot, 'packages/release/lib/index.js')).href)
}

const USAGE = `Usage: node scripts/build-release.mjs [options]

  --out <dir>             输出目录（默认 dist）
  --key <file>            签名私钥（默认 ~/.config/starhive-hub/release-signing.key；不存在则生成）
  --version-suffix <s>    追加版本后缀（测试造 v1/v2）
  --only <kind>           只构建指定目标，可重复：gateway|broker|runtime|launcher
  --platform <p>          目标平台，可重复：linux-x64|darwin-arm64|darwin-x64
                          （缺省三个平台都构建；gateway 只构建 linux-x64，launcher 记为 any）
  --cache-dir <dir>       下载缓存目录（默认 ~/.cache/starhive-release，可用 STARHIVE_RELEASE_CACHE 覆盖）
  --help                  显示帮助
`

const ARTIFACT_KINDS = ['gateway', 'broker', 'runtime', 'launcher']

/** 可构建的设备平台；launcher 单独记为 any，gateway 只产出 linux-x64。 */
const TARGET_PLATFORMS = ['linux-x64', 'darwin-arm64', 'darwin-x64']
const GATEWAY_PLATFORM = 'linux-x64'
const ANY_PLATFORM = 'any'

const DEFAULT_CACHE_DIR = join(homedir(), '.cache', 'starhive-release')

/** node-pty 1.1.0 的 npm tarball；integrity 运行时从 pnpm-lock.yaml 读取。 */
const NODE_PTY_VERSION = '1.1.0'
const NODE_PTY_TARBALL_URL = `https://registry.npmjs.org/node-pty/-/node-pty-${NODE_PTY_VERSION}.tgz`

/**
 * darwin runtime 的目标 Node 版本与官方 tarball sha256。
 * 取自 https://nodejs.org/dist/v22.22.0/SHASUMS256.txt（2026-11-20 核对）。
 */
const DARWIN_NODE_VERSION = 'v22.22.0'
const DARWIN_NODE_SHA256 = {
  'darwin-arm64': '5ed4db0fcf1eaf84d91ad12462631d73bf4576c1377e192d222e48026a902640',
  'darwin-x64': '5ea50c9d6dea3dfa3abb66b2656f7a4e1c8cef23432b558d45fb538c7b5dedce',
}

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


export function parseArgs(argv) {
  const options = {
    out: 'dist',
    key: join(homedir(), '.config', 'starhive-hub', 'release-signing.key'),
    suffix: undefined,
    only: [],
    platforms: [],
    cacheDir: process.env.STARHIVE_RELEASE_CACHE ?? DEFAULT_CACHE_DIR,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return undefined
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    let value = equals === -1 ? undefined : arg.slice(equals + 1)
    if (value === undefined) {
      index += 1
      value = argv[index]
      if (value === undefined) throw new Error(`missing value for ${name}`)
    }
    switch (name) {
      case '--out':
        options.out = value
        break
      case '--key':
        options.key = value
        break
      case '--version-suffix':
        options.suffix = value
        break
      case '--only':
        if (!ARTIFACT_KINDS.includes(value)) {
          throw new Error(`--only must be one of ${ARTIFACT_KINDS.join(', ')}, got ${value}`)
        }
        options.only.push(value)
        break
      case '--platform':
        if (!TARGET_PLATFORMS.includes(value)) {
          throw new Error(`--platform must be one of ${TARGET_PLATFORMS.join(', ')}, got ${value}`)
        }
        options.platforms.push(value)
        break
      case '--cache-dir':
        options.cacheDir = value
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
  }
  return options
}

function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

function gitBuffer(args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: null,
    maxBuffer: 256 * 1024 * 1024,
  })
}

/**
 * 脏工作区内容指纹：`git diff HEAD --binary` + 未跟踪且未忽略文件的路径与内容。
 * 同一份脏代码重复构建得到同一指纹；任一源码/未跟踪文件变化都会改变指纹。
 */
function dirtyFingerprint() {
  const hash = createHash('sha256')
  const diff = gitBuffer(['diff', 'HEAD', '--binary'])
  hash.update('diff\0')
  hash.update(String(diff.byteLength))
  hash.update('\0')
  hash.update(diff)
  hash.update('\0')

  const untracked = gitBuffer(['ls-files', '--others', '--exclude-standard', '-z'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort()
  for (const relative of untracked) {
    const absolute = resolve(repoRoot, relative)
    let info
    try {
      info = lstatSync(absolute)
    } catch {
      hash.update(`missing\0${relative}\0`)
      continue
    }
    if (info.isSymbolicLink()) {
      hash.update(`link\0${relative}\0`)
      hash.update(readlinkSync(absolute))
      hash.update('\0')
      continue
    }
    if (info.isFile()) {
      const data = readFileSync(absolute)
      hash.update(`file\0${relative}\0${data.byteLength}\0`)
      hash.update(data)
      hash.update('\0')
      continue
    }
    hash.update(`other\0${relative}\0${info.mode}\0`)
  }
  return hash.digest('hex').slice(0, 8)
}

function dirtySuffix() {
  let status
  try {
    status = git(['status', '--porcelain'])
  } catch {
    // 非 git 环境：沿用无后缀行为。
    return ''
  }
  return status === '' ? '' : `.dirty.${dirtyFingerprint()}`
}

function sanitizeSuffix(value) {
  return value.replace(/[^A-Za-z0-9._+-]/g, '-')
}

function makeVersion(pkgVersion, suffix) {
  const shortSha = git(['rev-parse', '--short=8', 'HEAD'])
  const base = `${pkgVersion}-${shortSha}${dirtySuffix()}`
  return suffix === undefined ? base : `${base}-${sanitizeSuffix(suffix)}`
}

async function readPackageVersion(packageDir) {
  const parsed = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
  if (typeof parsed.version !== 'string' || parsed.version === '') {
    throw new Error(`package ${packageDir} has no version`)
  }
  return parsed.version
}

/** esbuild 条件解析：workspace 包经 `source` 条件直接打包 TS 源码。 */
function sourceConditions(options) {
  options.conditions = ['source', ...(options.conditions ?? [])]
  options.mainFields = ['module', 'main']
}

async function bundleEntry({ entry, outDir, outName, define, external }) {
  await mkdir(outDir, { recursive: true })
  await build({
    entry: { [outName]: entry },
    outDir,
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    bundle: true,
    splitting: false,
    clean: false,
    dts: false,
    sourcemap: false,
    outExtension: () => ({ js: '.mjs' }),
    // ws 等 CJS 依赖在单文件 ESM 里仍需 require(node:*)；注入真实 require。
    banner: {
      js: "import { createRequire as __starhiveCreateRequire } from 'node:module'; const require = __starhiveCreateRequire(import.meta.url);",
    },
    // tsup 默认剥掉 node: 前缀，而 node:sqlite 只能以 node: 形式加载。
    removeNodeProtocol: false,
    // 只打业务与 workspace 依赖；node-pty 以实体 node_modules 随 broker 制品发布。
    noExternal: [/^@starhive\//, /^ws$/, /^zod$/],
    external: ['bufferutil', 'utf-8-validate', ...(external ?? [])],
    ...(define !== undefined ? { define } : {}),
    esbuildOptions: sourceConditions,
    silent: true,
  })
  return join(outDir, `${outName}.mjs`)
}

/** 断言目录树中没有符号链接（制品只允许普通文件/目录）。 */
async function assertNoSymlinks(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const path = join(dir, entry.name)
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
      throw new Error(`release payload contains a symlink: ${relative(dir, path)}`)
    }
    if (info.isDirectory()) await assertNoSymlinks(path)
  }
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
async function readMachOHeader(path) {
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
  const match = lockText.match(
    /^\s{2}node-pty@1\.1\.0:\s*\n\s+resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)\}/m,
  )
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
async function ensureCachedFile({ cacheDir, fileName, url, verify, label }) {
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

function extractTgz(tgzPath, destDir) {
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

async function copyNodePtyLinux(payloadDir) {
  const link = join(repoRoot, 'packages/broker/node_modules/node-pty')
  if (!existsSync(link)) {
    throw new Error(`node-pty is not installed at ${link}; run pnpm install first`)
  }
  const source = await realpath(link)
  const target = join(payloadDir, 'node_modules/node-pty')
  await mkdir(target, { recursive: true })
  // pnpm 的 node_modules 是符号链接：解析真实路径后拷贝实体（dereference）。
  const selected = [
    'package.json',
    'lib',
    'build/Release',
    'prebuilds',
    'typings',
  ]
  for (const item of selected) {
    const from = join(source, item)
    if (!existsSync(from)) continue
    await cp(from, join(target, item), { recursive: true, dereference: true })
  }
  if (!existsSync(join(target, 'build/Release/pty.node'))) {
    throw new Error(`node-pty native module missing after copy: ${target}/build/Release/pty.node`)
  }
  return target
}

/** 制品基础文件名：同一版本不同平台的三件套互不覆盖。 */
export function artifactBaseName(kind, version, platform) {
  return `starhive-${kind}-${version}-${platform}`
}

/**
 * 发布前从当前源码重新构建 protocol 与 Web，绝不复用旧的 packages/web/dist：
 * 旧前端的严格 schema 会丢弃新字段，曾把在线设备显示成离线（2026-11-19）。
 * 测试（vitest 子进程）或显式设置 STARHIVE_SKIP_WEB_BUILD=1 时跳过，避免并发写 dist。
 */
function rebuildWeb() {
  if (process.env.VITEST !== undefined || process.env.STARHIVE_SKIP_WEB_BUILD === '1') return false
  execFileSync('pnpm', ['--filter', '@starhive/protocol', 'build'], { cwd: repoRoot, stdio: 'inherit' })
  execFileSync('pnpm', ['--filter', '@starhive/web', 'build'], { cwd: repoRoot, stdio: 'inherit' })
  return true
}

async function writeWeb(payloadDir) {
  const rebuilt = rebuildWeb()
  const webDist = join(repoRoot, 'packages/web/dist')
  const target = join(payloadDir, 'web')
  if (existsSync(webDist)) {
    const entries = await readdir(webDist)
    if (entries.length > 0) {
      await cp(webDist, target, { recursive: true, dereference: true })
      return rebuilt ? 'rebuilt and copied packages/web/dist' : 'copied packages/web/dist'
    }
  }
  await mkdir(target, { recursive: true })
  await writeFile(
    join(target, 'index.html'),
    '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>starhive</title></head>' +
      '<body><h1>starhive gateway</h1><p>Web UI 未随本制品发布。</p></body></html>\n',
  )
  return 'placeholder index.html'
}

async function readManifestPayload(kind, version, platform) {
  const names = {
    gateway: '@starhive/gateway',
    broker: '@starhive/broker',
    runtime: '@starhive/runtime',
    launcher: '@starhive/launcher',
  }
  // launcher 是纯 JS，标记 any；gateway 只构建 linux-x64；其余按目标平台。
  const effectivePlatform = kind === 'launcher' ? ANY_PLATFORM : platform
  if (effectivePlatform === undefined) throw new Error(`${kind} artifact requires a platform`)
  // linux-x64 broker 的 node-pty 来自构建机 build/Release，runtime 直接用构建机 Node，
  // 因此只能在 linux-x64 构建机上产出；darwin 制品可在 linux 上交叉构建。
  if (
    effectivePlatform === GATEWAY_PLATFORM &&
    (process.platform !== 'linux' || process.arch !== 'x64')
  ) {
    throw new Error(
      `linux-x64 ${kind} artifacts require a linux-x64 build host; got ${process.platform}-${process.arch}`,
    )
  }
  const manifest = {
    name: names[kind],
    version,
    protocol: { min: protocolApi.PROTOCOL_MIN_SUPPORTED, max: protocolApi.PROTOCOL_VERSION },
    sha256: '0'.repeat(64),
    // runtime 制品记录随包 Node 版本；其余制品声明最低运行时。
    node:
      kind === 'runtime'
        ? effectivePlatform === GATEWAY_PLATFORM
          ? process.version
          : DARWIN_NODE_VERSION
        : '>=22.22.0',
    platform: effectivePlatform,
  }
  const parsed = protocolApi.artifactManifestSchema.safeParse(manifest)
  if (!parsed.success) {
    throw new Error(`generated manifest is invalid: ${JSON.stringify(parsed.error.issues)}`)
  }
  return manifest
}

async function buildGateway({ version, platform, stagingRoot, outDir, privateKeyPem }) {
  const payload = join(stagingRoot, `gateway-${platform}`)
  await mkdir(payload, { recursive: true })
  const bundle = await bundleEntry({
    entry: join(repoRoot, 'packages/gateway/src/main.ts'),
    outDir: join(stagingRoot, `gateway-bundle-${platform}`),
    outName: 'main',
  })
  await cp(bundle, join(payload, 'main.mjs'))
  await cp(join(repoRoot, 'packages/gateway/rollback-hook.mjs'), join(payload, 'rollback-hook.mjs'))
  const webInfo = await writeWeb(payload)
  await assertNoSymlinks(payload)
  const tgz = await releaseApi.packTarGz({ srcDir: payload })
  const manifest = await finalizeArtifact({
    kind: 'gateway',
    version,
    platform,
    tgz,
    payload,
    outDir,
    privateKeyPem,
  })
  return { kind: 'gateway', platform, manifest, tgz, webInfo }
}

async function buildBroker({
  version,
  platform,
  stagingRoot,
  outDir,
  privateKeyPem,
  cacheDir,
  bundle,
}) {
  const payload = join(stagingRoot, `broker-${platform}`)
  await mkdir(payload, { recursive: true })
  await cp(bundle, join(payload, 'main.mjs'))
  let nodePty
  if (platform === GATEWAY_PLATFORM) {
    nodePty = await copyNodePtyLinux(payload)
  } else {
    const arch = machoArchOfPlatform(platform)
    const integrity = readNodePtyIntegrity(readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8'))
    const tarball = await ensureCachedFile({
      cacheDir,
      fileName: `node-pty-${NODE_PTY_VERSION}.tgz`,
      url: NODE_PTY_TARBALL_URL,
      label: `node-pty-${NODE_PTY_VERSION}`,
      verify: (buffer) => verifyIntegrity(buffer, integrity),
    })
    const extractRoot = await mkdtemp(join(stagingRoot, `node-pty-${platform}-`))
    extractTgz(tarball, extractRoot)
    nodePty = await prepareNodePtyDarwin({ extractedDir: extractRoot, targetDir: payload, arch })
    const prebuild = join(nodePty, 'prebuilds', `darwin-${arch}`)
    if (existsSync(join(nodePty, 'build'))) {
      throw new Error(`darwin node-pty payload must not contain build/: ${nodePty}/build`)
    }
    assertMachOArch(await readFile(join(prebuild, 'pty.node')), arch, `node-pty ${arch} pty.node`)
    assertMachOArch(
      await readFile(join(prebuild, 'spawn-helper')),
      arch,
      `node-pty ${arch} spawn-helper`,
    )
    const helperMode = (await stat(join(prebuild, 'spawn-helper'))).mode & 0o777
    if (helperMode !== 0o755) {
      throw new Error(`spawn-helper mode is ${helperMode.toString(8)}, expected 755`)
    }
  }
  await assertNoSymlinks(payload)
  const tgz = await releaseApi.packTarGz({ srcDir: payload })
  const manifest = await finalizeArtifact({
    kind: 'broker',
    version,
    platform,
    tgz,
    payload,
    outDir,
    privateKeyPem,
  })
  return { kind: 'broker', platform, manifest, tgz, nodePty }
}

/**
 * runtime 制品：单文件 `node`（与 Linux 制品内部布局一致）。
 * - linux-x64：构建机 Node 的 realpath 实体拷贝，随包版本用 process.version。
 * - darwin：从 nodejs.org 下载固定版本 tarball（sha256 写死），只取 bin/node。
 * 不随 broker 热更新，只在安装脚本重跑时更新。
 */
async function buildRuntime({ version, platform, stagingRoot, outDir, privateKeyPem, cacheDir }) {
  const payload = join(stagingRoot, `runtime-${platform}`)
  await mkdir(payload, { recursive: true })
  let nodeSource
  if (platform === GATEWAY_PLATFORM) {
    nodeSource = await realpath(process.execPath)
  } else {
    const arch = machoArchOfPlatform(platform)
    const fileName = `node-${DARWIN_NODE_VERSION}-${platform}.tar.gz`
    const expected = DARWIN_NODE_SHA256[platform]
    if (expected === undefined) throw new Error(`no pinned Node sha256 for ${platform}`)
    const tarball = await ensureCachedFile({
      cacheDir,
      fileName,
      url: `https://nodejs.org/dist/${DARWIN_NODE_VERSION}/${fileName}`,
      label: `Node ${DARWIN_NODE_VERSION} ${platform}`,
      verify: (buffer) => createHash('sha256').update(buffer).digest('hex') === expected,
    })
    const extractRoot = await mkdtemp(join(stagingRoot, `node-runtime-${platform}-`))
    extractTgz(tarball, extractRoot)
    nodeSource = join(extractRoot, fileName.slice(0, -'.tar.gz'.length), 'bin', 'node')
    if (!existsSync(nodeSource)) throw new Error(`Node tarball is missing bin/node: ${nodeSource}`)
    assertMachOArch(await readMachOHeader(nodeSource), arch, `Node ${platform} bin/node`)
  }
  await cp(nodeSource, join(payload, 'node'))
  await chmod(join(payload, 'node'), 0o755)
  await assertNoSymlinks(payload)
  const tgz = await releaseApi.packTarGz({ srcDir: payload })
  const manifest = await finalizeArtifact({
    kind: 'runtime',
    version,
    platform,
    tgz,
    payload,
    outDir,
    privateKeyPem,
  })
  return { kind: 'runtime', platform, manifest, tgz, nodeSource }
}

/** launcher 制品：单文件 lib/launcher.mjs（不随业务版本更新，安装脚本重跑时更新）。 */
async function buildLauncher({ version, stagingRoot, outDir, privateKeyPem }) {
  const libFile = join(repoRoot, 'packages/launcher/lib/launcher.mjs')
  if (!existsSync(libFile)) {
    execFileSync('pnpm', ['--filter', '@starhive/launcher', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }
  const payload = join(stagingRoot, 'launcher')
  await mkdir(payload, { recursive: true })
  await cp(libFile, join(payload, 'launcher.mjs'))
  await assertNoSymlinks(payload)
  const tgz = await releaseApi.packTarGz({ srcDir: payload })
  const manifest = await finalizeArtifact({
    kind: 'launcher',
    version,
    platform: ANY_PLATFORM,
    tgz,
    payload,
    outDir,
    privateKeyPem,
  })
  return { kind: 'launcher', platform: ANY_PLATFORM, manifest, tgz }
}

async function finalizeArtifact({ kind, version, platform, tgz, outDir, privateKeyPem }) {
  const manifest = await readManifestPayload(kind, version, platform)
  manifest.sha256 = releaseApi.sha256Hex(tgz)
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
  const signature = releaseApi.signManifest(manifestBytes, privateKeyPem)
  const base = artifactBaseName(kind, version, manifest.platform)
  await writeFile(join(outDir, `${base}.tgz`), tgz)
  await writeFile(join(outDir, `${base}.manifest.json`), manifestBytes)
  await writeFile(join(outDir, `${base}.manifest.sig`), `${signature}\n`)
  return manifest
}

/** runtime 版本号带上目标 Node 版本与平台；linux-x64 沿用构建机 Node。 */
function runtimeVersion(platform, suffix) {
  const base =
    platform === GATEWAY_PLATFORM
      ? `node-${process.version}-${platform}`
      : `node-${DARWIN_NODE_VERSION}-${platform}`
  return suffix === undefined ? base : `${base}-${sanitizeSuffix(suffix)}`
}

async function reportBuilt(result, outDir) {
  const name = `${artifactBaseName(result.kind, result.manifest.version, result.platform)}.tgz`
  const size = (await stat(join(outDir, name))).size
  process.stdout.write(
    `built ${name} (${size} bytes, platform ${result.platform}, sha256 ${result.manifest.sha256})\n`,
  )
  if (result.webInfo !== undefined) process.stdout.write(`  web: ${result.webInfo}\n`)
  if (result.nodePty !== undefined) {
    process.stdout.write(`  node-pty: node_modules/node-pty (${result.platform})\n`)
  }
  if (result.nodeSource !== undefined) {
    process.stdout.write(`  node: ${result.nodeSource} (${result.manifest.node})\n`)
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(USAGE)
    return
  }
  const outDir = resolve(repoRoot, parsed.out)
  await mkdir(outDir, { recursive: true })
  const platforms =
    parsed.platforms.length === 0 ? [...TARGET_PLATFORMS] : [...new Set(parsed.platforms)]
  const cacheDir = resolve(expandHome(parsed.cacheDir))
  const keyPath = resolve(expandHome(parsed.key))
  await loadWorkspaceApis()

  const key = await releaseApi.generateSigningKey(keyPath)
  const publicKeyPath = join(outDir, 'release-signing.pub.pem')
  await writeFile(publicKeyPath, key.publicKeyPem, { mode: 0o644 })
  process.stdout.write(
    `${key.created ? 'generated' : 'reusing'} signing key ${key.keyPath}\n` +
      `public key: ${publicKeyPath}\n` +
      `fingerprint: ${key.fingerprint}\n` +
      `platforms: ${platforms.join(', ')}\n` +
      `cache: ${cacheDir}\n`,
  )
  const privateKeyPem = await readFile(key.keyPath, 'utf8')

  const stagingRoot = await mkdtemp(join(tmpdir(), 'starhive-release-'))
  try {
    const kinds =
      parsed.only.length === 0 ? [...ARTIFACT_KINDS] : [...new Set(parsed.only)]

    // broker 的 JS bundle 三个平台共用同一份，只打一次。
    let brokerVersion
    let brokerBundle
    if (kinds.includes('broker')) {
      brokerVersion = makeVersion(
        await readPackageVersion(join(repoRoot, 'packages/broker')),
        parsed.suffix,
      )
      brokerBundle = await bundleEntry({
        entry: join(repoRoot, 'packages/broker/src/main.ts'),
        outDir: join(stagingRoot, 'broker-bundle'),
        outName: 'main',
        define: { 'process.env.STARHIVE_BROKER_VERSION': JSON.stringify(brokerVersion) },
        external: ['node-pty'],
      })
    }

    for (const kind of kinds) {
      if (kind === 'gateway') {
        if (!platforms.includes(GATEWAY_PLATFORM)) {
          process.stdout.write(`skipped gateway: only ${GATEWAY_PLATFORM} is supported\n`)
          continue
        }
        const version = makeVersion(
          await readPackageVersion(join(repoRoot, 'packages/gateway')),
          parsed.suffix,
        )
        await reportBuilt(
          await buildGateway({
            version,
            platform: GATEWAY_PLATFORM,
            stagingRoot,
            outDir,
            privateKeyPem,
          }),
          outDir,
        )
        continue
      }
      if (kind === 'launcher') {
        const version = makeVersion(
          await readPackageVersion(join(repoRoot, 'packages/launcher')),
          parsed.suffix,
        )
        await reportBuilt(
          await buildLauncher({ version, stagingRoot, outDir, privateKeyPem }),
          outDir,
        )
        continue
      }
      for (const platform of platforms) {
        const version = kind === 'runtime' ? runtimeVersion(platform, parsed.suffix) : brokerVersion
        const result =
          kind === 'broker'
            ? await buildBroker({
                version,
                platform,
                stagingRoot,
                outDir,
                privateKeyPem,
                cacheDir,
                bundle: brokerBundle,
              })
            : await buildRuntime({
                version,
                platform,
                stagingRoot,
                outDir,
                privateKeyPem,
                cacheDir,
              })
        await reportBuilt(result, outDir)
      }
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 被测试 import 时不执行主流程。 */
const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  main().catch(error => {
    console.error(`build-release failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
