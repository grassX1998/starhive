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
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { expandHome, runPnpm } from './lib/common.mjs'
import { makeVersion as makeRepoVersion, sanitizeSuffix } from './lib/git-version.mjs'
import {
  assertIntegrity,
  assertMachOArch,
  machoArchOfPlatform,
  prepareNodePtyDarwin,
  readMachOCpuTypes,
  readNodePtyIntegrity,
  verifyIntegrity,
} from './lib/macho-and-integrity.mjs'
import {
  artifactBaseName,
  bundleEntry,
  createReleaseBuilders,
  readPackageVersion,
  reportBuilt,
  runtimeVersion,
} from './lib/release-builders.mjs'

export {
  artifactBaseName,
  assertIntegrity,
  assertMachOArch,
  machoArchOfPlatform,
  prepareNodePtyDarwin,
  readMachOCpuTypes,
  readNodePtyIntegrity,
  verifyIntegrity,
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function ensureBuilt(filter, libFile) {
  if (!existsSync(libFile)) {
    runPnpm(['--filter', filter, 'build'], { cwd: repoRoot, stdio: 'inherit' })
  }
}

async function loadWorkspaceApis() {
  ensureBuilt('@starhive/protocol', join(repoRoot, 'packages/protocol/lib/index.js'))
  ensureBuilt('@starhive/release', join(repoRoot, 'packages/release/lib/index.js'))
  const protocolApi = await import(
    pathToFileURL(join(repoRoot, 'packages/protocol/lib/index.js')).href
  )
  const releaseApi = await import(
    pathToFileURL(join(repoRoot, 'packages/release/lib/index.js')).href
  )
  return { protocolApi, releaseApi }
}

const USAGE = `Usage: node scripts/build-release.mjs [options]

  --out <dir>             输出目录（默认 dist）
  --key <file>            签名私钥（默认 ~/.config/starhive-hub/release-signing.key；
                          若未指定 --key 且设置了 STARHIVE_RELEASE_SIGNING_KEY 环境变量，则使用环境变量私钥）
  --version <ver>         显式指定发布版本号（如 0.2.0 或 v0.2.0，用于 GitHub Release tag 构建）
  --version-suffix <s>    追加版本后缀（测试造 v1/v2）
  --only <kind>           只构建指定目标，可重复：broker|runtime|launcher
  --platform <p>          目标平台，可重复：linux-x64|darwin-arm64|darwin-x64|win32-x64
                          （缺省按宿主平台构建：POSIX 默认 linux-x64/darwin-*，Windows 默认 win32-x64；launcher 记为 any）
  --cache-dir <dir>       下载缓存目录（默认 ~/.cache/starhive-release，可用 STARHIVE_RELEASE_CACHE 覆盖）
  --help                  显示帮助
`

const ARTIFACT_KINDS = ['broker', 'runtime', 'launcher']
/** 可构建的设备平台；launcher 单独记为 any。 */
const TARGET_PLATFORMS = ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64']
const DEFAULT_POSIX_PLATFORMS = ['linux-x64', 'darwin-arm64', 'darwin-x64']
const DEFAULT_CACHE_DIR = join(homedir(), '.cache', 'starhive-release')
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

/** 仅在内存中从 Ed25519 私钥派生公钥 PEM 与 16 位指纹，绝不将环境变量私钥落盘临时目录。 */
export function deriveSigningKeyInfoFromPem(privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('STARHIVE_RELEASE_SIGNING_KEY must be an Ed25519 private key')
  }
  const publicKey = createPublicKey(privateKey)
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const fingerprint = createHash('sha256').update(spkiDer).digest('hex').slice(0, 16)
  return {
    privateKeyPem,
    publicKeyPem,
    fingerprint,
    created: false,
    keyPath: 'STARHIVE_RELEASE_SIGNING_KEY',
  }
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
    skipWebBuild: false,
    cacheDir: process.env.STARHIVE_RELEASE_CACHE ?? DEFAULT_CACHE_DIR,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return undefined
    if (arg === '--skip-web-build') {
      options.skipWebBuild = true
      continue
    }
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

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(USAGE)
    return
  }
  if (parsed.skipWebBuild) {
    process.env.STARHIVE_SKIP_WEB_BUILD = '1'
  }
  const outDir = resolve(repoRoot, parsed.out)
  await mkdir(outDir, { recursive: true })
  const defaultPlatforms =
    process.platform === 'win32' ? ['win32-x64'] : DEFAULT_POSIX_PLATFORMS
  const platforms =
    parsed.platforms.length === 0 ? [...defaultPlatforms] : [...new Set(parsed.platforms)]
  const cacheDir = resolve(expandHome(parsed.cacheDir))
  const { protocolApi, releaseApi } = await loadWorkspaceApis()
  const { buildBroker, buildRuntime, buildLauncher } = createReleaseBuilders({
    repoRoot,
    protocolApi,
    releaseApi,
  })

  const stagingRoot = await mkdtemp(join(tmpdir(), 'starhive-release-'))
  try {
    const keyPath = resolve(expandHome(parsed.key))
    const envPrivateKeyPem = parsed.keyExplicit
      ? undefined
      : decodeSigningKeyEnv(process.env.STARHIVE_RELEASE_SIGNING_KEY)

    let key
    let privateKeyPem
    if (envPrivateKeyPem !== undefined) {
      key = deriveSigningKeyInfoFromPem(envPrivateKeyPem)
      privateKeyPem = key.privateKeyPem
    } else {
      key = await releaseApi.generateSigningKey(keyPath)
      privateKeyPem = await readFile(key.keyPath, 'utf8')
    }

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

    const kinds = parsed.only.length === 0 ? [...ARTIFACT_KINDS] : [...new Set(parsed.only)]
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
      if (kind === 'launcher') {
        const version = makeVersion(
          await readPackageVersion(join(repoRoot, 'packages/launcher')),
          parsed.suffix,
          parsed.version,
        )
        await recordBuilt(await buildLauncher({ version, stagingRoot, outDir, privateKeyPem }))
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
