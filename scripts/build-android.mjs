#!/usr/bin/env node
/**
 * 构建 Starhive Android 纯 Client APK（arm64-v8a）。
 *
 * 用法：
 *   node scripts/build-android.mjs --version <semver> [--out dist/android] [--unsigned] [--skip-web-build]
 *
 * 产出：
 *   <out>/Starhive-<version>-android-arm64.apk
 *   <out>/Starhive-<version>-android-arm64.apk.sha256
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildTsnetAar } from '../apps/android/scripts/build-tsnet-aar.mjs'
import { syncAndroidWebAssets } from '../apps/android/scripts/sync-web.mjs'
import { normalizeEd25519PublicKeyPem } from './build-desktop-bundle.mjs'
import { runPnpm } from './lib/common.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const androidProjectDir = join(repoRoot, 'apps/android/android')

const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/

export function parseAndroidBuildArgs(argv) {
  const opts = {
    version: undefined,
    out: 'dist/android',
    unsigned: false,
    skipWebBuild: false,
    skipTsnetBuild: false,
    signingPubKey: undefined,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
    if (arg === '--unsigned') {
      opts.unsigned = true
      continue
    }
    if (arg === '--skip-web-build') {
      opts.skipWebBuild = true
      continue
    }
    if (arg === '--skip-tsnet-build') {
      opts.skipTsnetBuild = true
      continue
    }
    const eq = arg.indexOf('=')
    const flag = eq >= 0 ? arg.slice(0, eq) : arg
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`missing value for ${flag}`)
    }
    if (flag === '--version') {
      const cleaned = val.trim().replace(/^v/i, '')
      if (!SEMVER_PATTERN.test(cleaned)) {
        throw new Error(`invalid --version value: ${val}`)
      }
      opts.version = cleaned
    } else if (flag === '--out') {
      opts.out = val
    } else if (flag === '--signing-pub-key') {
      opts.signingPubKey = val
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return opts
}

export function computeVersionCode(semver) {
  const withoutBuild = String(semver ?? '0.1.0').split('+')[0] ?? '0.1.0'
  const dashIdx = withoutBuild.indexOf('-')
  const core = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild
  const pre = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : ''
  const [maj = 0, min = 0, pat = 0] = core.split('.').map(n => Number.parseInt(n, 10) || 0)
  const base = Math.max(0, maj * 1_000_000 + min * 1_000 + pat) * 100
  let offset = 99
  if (pre.length > 0) {
    const num = Number.parseInt(pre.match(/(\d+)/)?.[1] ?? '0', 10)
    if (/^rc\b/i.test(pre)) {
      offset = 60 + Math.min(38, Math.max(0, num))
    } else if (/^beta\b/i.test(pre)) {
      offset = 30 + Math.min(29, Math.max(0, num))
    } else if (/^alpha\b/i.test(pre)) {
      offset = 1 + Math.min(28, Math.max(0, num))
    } else {
      offset = Math.min(29, Math.max(1, num || 1))
    }
  }
  return Math.max(1, base + offset)
}

export function resolveAndroidArtifactNames(version, unsigned = false) {
  const apkName = unsigned
    ? `Starhive-${version}-android-arm64-unsigned.apk`
    : `Starhive-${version}-android-arm64.apk`
  return {
    apkName,
    sha256Name: `${apkName}.sha256`,
  }
}

export const ANDROID_SIGNING_ENV_KEYS = [
  'ANDROID_KEYSTORE_PATH',
  'ANDROID_KEYSTORE_PASSWORD',
  'ANDROID_KEY_ALIAS',
  'ANDROID_KEY_PASSWORD',
]

export function validateAndroidSigningEnv(env, unsigned = false) {
  if (unsigned) return
  const missing = ANDROID_SIGNING_ENV_KEYS.filter(
    key => typeof env[key] !== 'string' || env[key].trim().length === 0,
  )
  if (missing.length > 0) {
    throw new Error(
      `Missing required Android signing environment variable(s): ${missing.join(', ')} (pass --unsigned for unsigned/debug build)`,
    )
  }
  const ksPath = env.ANDROID_KEYSTORE_PATH.trim()
  if (!existsSync(ksPath)) {
    throw new Error(`ANDROID_KEYSTORE_PATH does not exist: ${ksPath}`)
  }
}

export async function resolveAndroidSigningPubKeyPem({ signingPubKeyPath, env = process.env } = {}) {
  if (typeof signingPubKeyPath === 'string' && signingPubKeyPath.trim().length > 0) {
    const resolvedPath = resolve(signingPubKeyPath.trim())
    if (!existsSync(resolvedPath)) {
      throw new Error(`--signing-pub-key file does not exist: ${resolvedPath}`)
    }
    const rawPem = await readFile(resolvedPath, 'utf8')
    return normalizeEd25519PublicKeyPem(rawPem)
  }
  const fromEnv = typeof env.STARHIVE_RELEASE_SIGNING_PUBKEY_PEM === 'string'
    ? env.STARHIVE_RELEASE_SIGNING_PUBKEY_PEM.trim()
    : ''
  if (fromEnv.length > 0) {
    return normalizeEd25519PublicKeyPem(fromEnv)
  }
  return ''
}

export function buildAndroidGradleEnv(
  baseEnv,
  { version, versionCode, unsigned = false, releaseSigningPubKeyPem = '' },
) {
  const gradleEnv = {
    ...baseEnv,
    STARHIVE_VERSION: version,
    STARHIVE_VERSION_CODE: String(versionCode),
  }
  delete gradleEnv.STARHIVE_RELEASE_SIGNING_KEY
  if (releaseSigningPubKeyPem.trim().length > 0) {
    gradleEnv.STARHIVE_RELEASE_SIGNING_PUBKEY_PEM = normalizeEd25519PublicKeyPem(
      releaseSigningPubKeyPem,
    )
  } else {
    delete gradleEnv.STARHIVE_RELEASE_SIGNING_PUBKEY_PEM
  }
  if (unsigned) {
    for (const key of [...ANDROID_SIGNING_ENV_KEYS, 'ANDROID_KEYSTORE_BASE64']) {
      delete gradleEnv[key]
    }
  }
  return gradleEnv
}

export async function runAndroidBuild(options) {
  const pkgJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  const version = options.version ?? String(pkgJson.version ?? '0.1.0').replace(/^v/i, '')
  const versionCode = computeVersionCode(version)
  const outDir = resolve(repoRoot, options.out)

  validateAndroidSigningEnv(process.env, options.unsigned)
  const releaseSigningPubKeyPem = await resolveAndroidSigningPubKeyPem({
    signingPubKeyPath: options.signingPubKey,
    env: process.env,
  })

  if (!options.skipWebBuild) {
    runPnpm(['--filter', '@starhive/web', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }
  await syncAndroidWebAssets()

  if (!options.skipTsnetBuild) {
    const aar = await buildTsnetAar()
    const aarMb = (aar.sizeBytes / (1024 * 1024)).toFixed(2)
    process.stdout.write(
      `[build-android] tsnet AAR ${aar.cached ? 'cached' : 'built'}: ${aar.outPath} (${aarMb} MB)\n`,
    )
  }

  const gradleCmd = existsSync(join(androidProjectDir, 'gradlew'))
    ? join(androidProjectDir, 'gradlew')
    : 'gradle'

  const gradleEnv = buildAndroidGradleEnv(process.env, {
    version,
    versionCode,
    unsigned: options.unsigned,
    releaseSigningPubKeyPem,
  })

  // Always build release variant so applicationId stays `dev.starhive.app` (never `.debug`)
  execFileSync(
    gradleCmd,
    [
      'assembleRelease',
      `-PSTARHIVE_VERSION=${version}`,
      `-PSTARHIVE_VERSION_CODE=${versionCode}`,
      '--no-daemon',
    ],
    {
      cwd: androidProjectDir,
      stdio: 'inherit',
      env: gradleEnv,
    },
  )

  const signedApk = join(androidProjectDir, 'app/build/outputs/apk/release/app-release.apk')
  const unsignedApk = join(
    androidProjectDir,
    'app/build/outputs/apk/release/app-release-unsigned.apk',
  )
  const builtApk = options.unsigned ? unsignedApk : signedApk

  if (!existsSync(builtApk)) {
    throw new Error(`Expected Gradle APK output not found: ${builtApk}`)
  }

  await mkdir(outDir, { recursive: true })
  const { apkName, sha256Name } = resolveAndroidArtifactNames(version, options.unsigned)
  const destApk = join(outDir, apkName)
  await copyFile(builtApk, destApk)
  const apkSizeBytes = statSync(destApk).size
  const sha = createHash('sha256').update(await readFile(destApk)).digest('hex')
  await writeFile(join(outDir, sha256Name), `${sha}  ${apkName}\n`, 'utf8')
  return { version, versionCode, destApk, apkSizeBytes, sha256: sha, unsigned: options.unsigned }
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  const parsed = parseAndroidBuildArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(
      'Usage: node scripts/build-android.mjs --version <semver> [--out dist/android] [--signing-pub-key <pub.pem>] [--unsigned] [--skip-web-build] [--skip-tsnet-build]\n',
    )
    process.exit(0)
  }
  const result = await runAndroidBuild(parsed)
  const apkMb = (result.apkSizeBytes / (1024 * 1024)).toFixed(2)
  process.stdout.write(
    `[build-android] built ${result.destApk} (${apkMb} MB / ${result.apkSizeBytes} bytes, sha256 ${result.sha256})\n`,
  )
}
