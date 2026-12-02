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
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { syncAndroidWebAssets } from '../apps/android/scripts/sync-web.mjs'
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
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return opts
}

export function computeVersionCode(semver) {
  const core = semver.split(/[-+]/)[0] ?? '0.1.0'
  const [maj = 0, min = 0, pat = 0] = core.split('.').map(n => Number.parseInt(n, 10) || 0)
  return Math.max(1, maj * 10000 + min * 100 + pat)
}

export function resolveAndroidArtifactNames(version) {
  const apkName = `Starhive-${version}-android-arm64.apk`
  return {
    apkName,
    sha256Name: `${apkName}.sha256`,
  }
}

export async function runAndroidBuild(options) {
  const pkgJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  const version = options.version ?? String(pkgJson.version ?? '0.1.0').replace(/^v/i, '')
  const versionCode = computeVersionCode(version)
  const outDir = resolve(repoRoot, options.out)

  if (!options.unsigned) {
    const ksPath = process.env['ANDROID_KEYSTORE_PATH'] ?? ''
    if (!ksPath || !existsSync(ksPath)) {
      throw new Error(
        'Missing ANDROID_KEYSTORE_PATH for signed release APK (pass --unsigned for unsigned/debug build)',
      )
    }
  }

  if (!options.skipWebBuild) {
    runPnpm(['--filter', '@starhive/web', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }
  await syncAndroidWebAssets()

  const gradleCmd = existsSync(join(androidProjectDir, 'gradlew'))
    ? join(androidProjectDir, 'gradlew')
    : 'gradle'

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
      env: {
        ...process.env,
        STARHIVE_VERSION: version,
        STARHIVE_VERSION_CODE: String(versionCode),
      },
    },
  )

  const signedApk = join(androidProjectDir, 'app/build/outputs/apk/release/app-release.apk')
  const unsignedApk = join(
    androidProjectDir,
    'app/build/outputs/apk/release/app-release-unsigned.apk',
  )
  const builtApk = options.unsigned
    ? existsSync(unsignedApk)
      ? unsignedApk
      : signedApk
    : signedApk

  if (!existsSync(builtApk)) {
    throw new Error(`Expected Gradle APK output not found: ${builtApk}`)
  }

  await mkdir(outDir, { recursive: true })
  const { apkName, sha256Name } = resolveAndroidArtifactNames(version)
  const destApk = join(outDir, apkName)
  await copyFile(builtApk, destApk)
  const sha = createHash('sha256').update(await readFile(destApk)).digest('hex')
  await writeFile(join(outDir, sha256Name), `${sha}  ${apkName}\n`, 'utf8')
  return { version, versionCode, destApk, sha256: sha }
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  const parsed = parseAndroidBuildArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(
      'Usage: node scripts/build-android.mjs --version <semver> [--out dist/android] [--unsigned] [--skip-web-build]\n',
    )
    process.exit(0)
  }
  const result = await runAndroidBuild(parsed)
  process.stdout.write(`[build-android] built ${result.destApk} (sha256 ${result.sha256})\n`)
}
