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
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { build } from 'tsup'

import { expandHome, makeVersion as makeRepoVersion, sanitizeSuffix } from './lib/git-version.mjs'
import {
  NODE_PTY_TARBALL_URL,
  NODE_PTY_VERSION,
  assertIntegrity,
  assertMachOArch,
  ensureCachedFile,
  extractTgz,
  machoArchOfPlatform,
  prepareNodePtyDarwin,
  readMachOCpuTypes,
  readMachOHeader,
  readNodePtyIntegrity,
  verifyIntegrity,
} from './lib/macho-and-integrity.mjs'

export {
  assertIntegrity,
  assertMachOArch,
  machoArchOfPlatform,
  prepareNodePtyDarwin,
  readMachOCpuTypes,
  readNodePtyIntegrity,
  verifyIntegrity,
}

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
  --key <file>            签名私钥（默认 ~/.config/starhive-hub/release-signing.key；
                          若未指定 --key 且设置了 STARHIVE_RELEASE_SIGNING_KEY 环境变量，则使用环境变量私钥）
  --version <ver>         显式指定发布版本号（如 0.2.0 或 v0.2.0，用于 GitHub Release tag 构建）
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

/**
 * darwin runtime 的目标 Node 版本与官方 tarball sha256。
 * 取自 https://nodejs.org/dist/v22.22.0/SHASUMS256.txt（2026-11-20 核对）。
 */
const DARWIN_NODE_VERSION = 'v22.22.0'
const DARWIN_NODE_SHA256 = {
  'darwin-arm64': '5ed4db0fcf1eaf84d91ad12462631d73bf4576c1377e192d222e48026a902640',
  'darwin-x64': '5ea50c9d6dea3dfa3abb66b2656f7a4e1c8cef23432b558d45fb538c7b5dedce',
}


const EXPLICIT_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/

export function normalizeExplicitVersion(raw) {
  const trimmed = String(raw ?? '').trim().replace(/^v/i, '')
  if (!EXPLICIT_VERSION_PATTERN.test(trimmed)) {
    throw new Error(`invalid --version value: ${JSON.stringify(raw)}`)
  }
  return trimmed
}

/** 解析环境变量中的签名私钥（支持 PEM 原文或 base64 编码的 PEM）。 */
export function decodeSigningKeyEnv(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '') return undefined
  if (trimmed.includes('-----BEGIN')) return `${trimmed}\n`
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim()
  if (decoded.includes('-----BEGIN')) return `${decoded}\n`
  throw new Error('STARHIVE_RELEASE_SIGNING_KEY must be a PEM private key or base64-encoded PEM')
}

export function parseArgs(argv) {
  const options = {
    out: 'dist',
    key: join(homedir(), '.config', 'starhive-hub', 'release-signing.key'),
    keyExplicit: false,
    version: undefined,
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
        options.keyExplicit = true
        break
      case '--version':
        options.version = normalizeExplicitVersion(value)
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

function makeVersion(pkgVersion, suffix, explicitVersion) {
  if (explicitVersion !== undefined) {
    return suffix === undefined ? explicitVersion : `${explicitVersion}-${sanitizeSuffix(suffix)}`
  }
  return makeRepoVersion(repoRoot, pkgVersion, suffix)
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
  // mesh.v1：节点制品内嵌 Web 静态资源，任意设备开启本地 Web 后开箱即用。
  await writeWeb(payload)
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
  await loadWorkspaceApis()

  const stagingRoot = await mkdtemp(join(tmpdir(), 'starhive-release-'))
  try {
    let keyPath = resolve(expandHome(parsed.key))
    const envPrivateKeyPem = parsed.keyExplicit
      ? undefined
      : decodeSigningKeyEnv(process.env.STARHIVE_RELEASE_SIGNING_KEY)
    if (envPrivateKeyPem !== undefined) {
      keyPath = join(stagingRoot, 'env-signing.key')
      await writeFile(keyPath, envPrivateKeyPem, { mode: 0o600 })
    }

    const key = await releaseApi.generateSigningKey(keyPath)
    const publicKeyPath = join(outDir, 'release-signing.pub.pem')
    await writeFile(publicKeyPath, key.publicKeyPem, { mode: 0o644 })
    process.stdout.write(
      `${envPrivateKeyPem !== undefined ? 'using env' : key.created ? 'generated' : 'reusing'} signing key ${
        envPrivateKeyPem !== undefined ? 'STARHIVE_RELEASE_SIGNING_KEY' : key.keyPath
      }\n` +
        `public key: ${publicKeyPath}\n` +
        `fingerprint: ${key.fingerprint}\n` +
        `platforms: ${platforms.join(', ')}\n` +
        `cache: ${cacheDir}\n`,
    )
    const privateKeyPem = await readFile(key.keyPath, 'utf8')

    const kinds =
      parsed.only.length === 0 ? [...ARTIFACT_KINDS] : [...new Set(parsed.only)]
    const builtArtifacts = []

    // broker 的 JS bundle 三个平台共用同一份，只打一次。
    let brokerVersion
    let brokerBundle
    if (kinds.includes('broker')) {
      brokerVersion = makeVersion(
        await readPackageVersion(join(repoRoot, 'packages/broker')),
        parsed.suffix,
        parsed.version,
      )
      brokerBundle = await bundleEntry({
        entry: join(repoRoot, 'packages/broker/src/main.ts'),
        outDir: join(stagingRoot, 'broker-bundle'),
        outName: 'main',
        define: { 'process.env.STARHIVE_BROKER_VERSION': JSON.stringify(brokerVersion) },
        external: ['node-pty'],
      })
    }

    const recordBuilt = async result => {
      await reportBuilt(result, outDir)
      const base = artifactBaseName(result.kind, result.manifest.version, result.platform)
      builtArtifacts.push({
        kind: result.kind,
        name: result.manifest.name,
        version: result.manifest.version,
        platform: result.platform,
        protocol: result.manifest.protocol,
        sha256: result.manifest.sha256,
        sizeBytes: result.tgz.byteLength,
        filename: `${base}.tgz`,
        manifestFilename: `${base}.manifest.json`,
        signatureFilename: `${base}.manifest.sig`,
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
          parsed.version,
        )
        await recordBuilt(
          await buildGateway({
            version,
            platform: GATEWAY_PLATFORM,
            stagingRoot,
            outDir,
            privateKeyPem,
          }),
        )
        continue
      }
      if (kind === 'launcher') {
        const version = makeVersion(
          await readPackageVersion(join(repoRoot, 'packages/launcher')),
          parsed.suffix,
          parsed.version,
        )
        await recordBuilt(
          await buildLauncher({ version, stagingRoot, outDir, privateKeyPem }),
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
        await recordBuilt(result)
      }
    }

    const indexPayload = {
      schemaVersion: 1,
      releaseVersion:
        parsed.version ??
        builtArtifacts.find(item => item.kind === 'gateway' || item.kind === 'broker')?.version ??
        '0.0.0',
      generatedAt: new Date().toISOString(),
      signerFingerprint: key.fingerprint,
      artifacts: builtArtifacts,
    }
    await writeFile(
      join(outDir, 'release-index.json'),
      `${JSON.stringify(indexPayload, null, 2)}\n`,
      { mode: 0o644 },
    )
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
