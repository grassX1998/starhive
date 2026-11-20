#!/usr/bin/env node
/**
 * 构建 starhive 发布制品（architecture.md §3「制品与信任链」）。
 *
 *   node scripts/build-release.mjs [--out dist] [--key <private.pem>]
 *                                  [--version-suffix <s>] [--only gateway|broker]
 *
 * 产出（每个目标）：
 *   dist/starhive-<kind>-<version>.tgz
 *   dist/starhive-<kind>-<version>.manifest.json   （签名对象：原始字节）
 *   dist/starhive-<kind>-<version>.manifest.sig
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
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
  --help                  显示帮助
`

const ARTIFACT_KINDS = ['gateway', 'broker', 'runtime', 'launcher']

function parseArgs(argv) {
  const options = {
    out: 'dist',
    key: join(homedir(), '.config', 'starhive-hub', 'release-signing.key'),
    suffix: undefined,
    only: [],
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

async function copyNodePty(payloadDir) {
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

async function readManifestPayload(kind, version) {
  const names = {
    gateway: '@starhive/gateway',
    broker: '@starhive/broker',
    runtime: '@starhive/runtime',
    launcher: '@starhive/launcher',
  }
  // M1 只产出 linux-x64；launcher 是纯 JS，标记 any。
  // 非 Linux 构建机上的 broker/runtime/gateway 内容仍是 Linux 的，不能误标成 darwin（M2 再支持）。
  let platform
  if (kind === 'launcher') {
    platform = 'any'
  } else {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
      throw new Error(
        `M1 only builds linux-x64 artifacts for ${kind}; got ${process.platform}-${process.arch}`,
      )
    }
    platform = 'linux-x64'
  }
  const manifest = {
    name: names[kind],
    version,
    protocol: { min: protocolApi.PROTOCOL_MIN_SUPPORTED, max: protocolApi.PROTOCOL_VERSION },
    sha256: '0'.repeat(64),
    // runtime 制品记录随包 Node 版本；其余制品声明最低运行时。
    node: kind === 'runtime' ? process.version : '>=22.22.0',
    platform,
  }
  const parsed = protocolApi.artifactManifestSchema.safeParse(manifest)
  if (!parsed.success) {
    throw new Error(`generated manifest is invalid: ${JSON.stringify(parsed.error.issues)}`)
  }
  return manifest
}

async function buildGateway({ version, stagingRoot, privateKeyPem }) {
  const payload = join(stagingRoot, 'gateway')
  await mkdir(payload, { recursive: true })
  const bundle = await bundleEntry({
    entry: join(repoRoot, 'packages/gateway/src/main.ts'),
    outDir: join(stagingRoot, 'gateway-bundle'),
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
    tgz,
    payload,
    privateKeyPem,
  })
  return { kind: 'gateway', manifest, tgz, webInfo }
}

async function buildBroker({ version, stagingRoot, privateKeyPem }) {
  const payload = join(stagingRoot, 'broker')
  await mkdir(payload, { recursive: true })
  const bundle = await bundleEntry({
    entry: join(repoRoot, 'packages/broker/src/main.ts'),
    outDir: join(stagingRoot, 'broker-bundle'),
    outName: 'main',
    define: { 'process.env.STARHIVE_BROKER_VERSION': JSON.stringify(version) },
    external: ['node-pty'],
  })
  await cp(bundle, join(payload, 'main.mjs'))
  const nodePty = await copyNodePty(payload)
  await assertNoSymlinks(payload)
  const tgz = await releaseApi.packTarGz({ srcDir: payload })
  const manifest = await finalizeArtifact({
    kind: 'broker',
    version,
    tgz,
    payload,
    privateKeyPem,
  })
  return { kind: 'broker', manifest, tgz, nodePty }
}

/**
 * runtime 制品：构建机 Node 单文件实体拷贝（node bin 的 realpath，dereference）。
 * 只依赖系统 libc/libstdc++；不随 broker 热更新，只在安装脚本重跑时更新。
 */
async function buildRuntime({ version, stagingRoot, privateKeyPem }) {
  const payload = join(stagingRoot, 'runtime')
  await mkdir(payload, { recursive: true })
  const nodeSource = await realpath(process.execPath)
  await cp(nodeSource, join(payload, 'node'))
  await chmod(join(payload, 'node'), 0o755)
  await assertNoSymlinks(payload)
  const tgz = await releaseApi.packTarGz({ srcDir: payload })
  const manifest = await finalizeArtifact({
    kind: 'runtime',
    version,
    tgz,
    payload,
    privateKeyPem,
  })
  return { kind: 'runtime', manifest, tgz, nodeSource }
}

/** launcher 制品：单文件 lib/launcher.mjs（不随业务版本更新，安装脚本重跑时更新）。 */
async function buildLauncher({ version, stagingRoot, privateKeyPem }) {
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
    tgz,
    payload,
    privateKeyPem,
  })
  return { kind: 'launcher', manifest, tgz }
}

async function finalizeArtifact({ kind, version, tgz, payload, privateKeyPem }) {
  const manifest = await readManifestPayload(kind, version)
  manifest.sha256 = releaseApi.sha256Hex(tgz)
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
  const signature = releaseApi.signManifest(manifestBytes, privateKeyPem)
  const base = `starhive-${kind}-${version}`
  const out = options.outDir
  await writeFile(join(out, `${base}.tgz`), tgz)
  await writeFile(join(out, `${base}.manifest.json`), manifestBytes)
  await writeFile(join(out, `${base}.manifest.sig`), `${signature}\n`)
  return manifest
}

let options

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(USAGE)
    return
  }
  const outDir = resolve(repoRoot, parsed.out)
  await mkdir(outDir, { recursive: true })
  options = { ...parsed, outDir }
  const keyPath = resolve(expandHome(parsed.key))
  await loadWorkspaceApis()

  const key = await releaseApi.generateSigningKey(keyPath)
  const publicKeyPath = join(outDir, 'release-signing.pub.pem')
  await writeFile(publicKeyPath, key.publicKeyPem, { mode: 0o644 })
  process.stdout.write(
    `${key.created ? 'generated' : 'reusing'} signing key ${key.keyPath}\n` +
      `public key: ${publicKeyPath}\n` +
      `fingerprint: ${key.fingerprint}\n`,
  )
  const privateKeyPem = await readFile(key.keyPath, 'utf8')

  const stagingRoot = await mkdtemp(join(tmpdir(), 'starhive-release-'))
  try {
    const kinds =
      parsed.only.length === 0 ? [...ARTIFACT_KINDS] : [...new Set(parsed.only)]
    for (const kind of kinds) {
      let version
      if (kind === 'runtime') {
        const platform = `${process.platform}-${process.arch}`
        version = `node-${process.version}-${platform}`
        if (parsed.suffix !== undefined) version += `-${sanitizeSuffix(parsed.suffix)}`
      } else {
        const packageDir = kind === 'launcher' ? 'launcher' : kind
        version = makeVersion(
          await readPackageVersion(join(repoRoot, 'packages', packageDir)),
          parsed.suffix,
        )
      }
      const result =
        kind === 'gateway'
          ? await buildGateway({ version, stagingRoot, privateKeyPem })
          : kind === 'broker'
            ? await buildBroker({ version, stagingRoot, privateKeyPem })
            : kind === 'runtime'
              ? await buildRuntime({ version, stagingRoot, privateKeyPem })
              : await buildLauncher({ version, stagingRoot, privateKeyPem })
      const tgzName = `starhive-${kind}-${version}.tgz`
      const tgzSize = (await stat(join(outDir, tgzName))).size
      process.stdout.write(
        `built ${tgzName} (${tgzSize} bytes, sha256 ${result.manifest.sha256})\n`,
      )
      if (result.webInfo !== undefined) process.stdout.write(`  web: ${result.webInfo}\n`)
      if (result.nodePty !== undefined) {
        process.stdout.write('  node-pty: node_modules/node-pty (dereferenced copy)\n')
      }
      if (result.nodeSource !== undefined) {
        process.stdout.write(`  node: ${result.nodeSource} (${process.version})\n`)
      }
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch(error => {
  console.error(`build-release failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
