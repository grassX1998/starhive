#!/usr/bin/env node
/**
 * 构建 Starhive Android 内嵌纯用户态 tsnet Go AAR（arm64-v8a，API 26+）。
 *
 * 用法：
 *   node apps/android/scripts/build-tsnet-aar.mjs [--out apps/android/android/app/libs/tsnet-go.aar] [--force]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const androidDir = resolve(scriptDir, '..')
const repoRoot = resolve(androidDir, '../..')

export const TSNET_GO_DIR = join(androidDir, 'tsnet-go')
export const DEFAULT_AAR_PATH = join(androidDir, 'android/app/libs/tsnet-go.aar')
export const TSNET_ANDROID_TARGET = 'android/arm64'
export const TSNET_ANDROID_API = '26'
export const TSNET_JAVA_PKG = 'dev.starhive.app.tsnet'
export const TSNET_LDFLAGS = '-s -w'

/**
 * 裁剪掉纯用户态 Android Client 不需要的 Tailscale 模块以显著缩小单 ABI AAR 体积，
 * 同时完整保留 netstack、WireGuard、DERP、STUN/disco、bakedroots 与 localapi。
 */
export const TSNET_OMIT_TAGS = [
  'ts_omit_aws',
  'ts_omit_bird',
  'ts_omit_c2n',
  'ts_omit_captiveportal',
  'ts_omit_capture',
  'ts_omit_cli',
  'ts_omit_completion',
  'ts_omit_desktop_sessions',
  'ts_omit_drive',
  'ts_omit_kube',
  'ts_omit_logtail',
  'ts_omit_outboundproxy',
  'ts_omit_portlist',
  'ts_omit_posture',
  'ts_omit_qrcodes',
  'ts_omit_relayserver',
  'ts_omit_sdnotify',
  'ts_omit_ssh',
  'ts_omit_syspolicy',
  'ts_omit_taildrop',
  'ts_omit_tailnetlock',
  'ts_omit_tap',
  'ts_omit_tpm',
  'ts_omit_wakeonlan',
  'ts_omit_webclient',
]

export function parseBuildTsnetArgs(argv) {
  const opts = {
    out: DEFAULT_AAR_PATH,
    force: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
    if (arg === '--force') {
      opts.force = true
      continue
    }
    const eq = arg.indexOf('=')
    const flag = eq >= 0 ? arg.slice(0, eq) : arg
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`missing value for ${flag}`)
    }
    if (flag === '--out') {
      opts.out = resolve(repoRoot, val)
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return opts
}

function collectSourceFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name === 'vendor') continue
      files.push(...collectSourceFiles(full))
      continue
    }
    if (!entry.isFile()) continue
    if (
      entry.name === 'go.mod' ||
      entry.name === 'go.sum' ||
      (entry.name.endsWith('.go') && !entry.name.endsWith('_test.go'))
    ) {
      files.push(full)
    }
  }
  return files.sort()
}

export function computeTsnetSourceHash(goDir = TSNET_GO_DIR) {
  const hash = createHash('sha256')
  hash.update(`target=${TSNET_ANDROID_TARGET}\n`)
  hash.update(`androidapi=${TSNET_ANDROID_API}\n`)
  hash.update(`javapkg=${TSNET_JAVA_PKG}\n`)
  hash.update(`ldflags=${TSNET_LDFLAGS}\n`)
  hash.update(`tags=${TSNET_OMIT_TAGS.join(',')}\n`)

  for (const file of collectSourceFiles(goDir)) {
    const rel = relative(goDir, file).replace(/\\/g, '/')
    hash.update(`FILE:${rel}\n`)
    hash.update(readFileSync(file))
    hash.update('\n')
  }
  return hash.digest('hex')
}

export function buildGomobileBindArgs(outPath) {
  return [
    'bind',
    `-target=${TSNET_ANDROID_TARGET}`,
    `-androidapi=${TSNET_ANDROID_API}`,
    `-javapkg=${TSNET_JAVA_PKG}`,
    `-tags=${TSNET_OMIT_TAGS.join(',')}`,
    `-ldflags=${TSNET_LDFLAGS}`,
    '-trimpath',
    '-o',
    outPath,
    '.',
  ]
}

export async function buildTsnetAar(options = {}) {
  const outPath = resolve(options.out ?? DEFAULT_AAR_PATH)
  const goDir = resolve(options.goDir ?? TSNET_GO_DIR)
  const force = Boolean(options.force)
  const stampPath = `${outPath}.input-sha256`
  const inputHash = computeTsnetSourceHash(goDir)

  if (!force && existsSync(outPath) && existsSync(stampPath)) {
    const existingStamp = readFileSync(stampPath, 'utf8').trim()
    if (existingStamp === inputHash) {
      const sizeBytes = statSync(outPath).size
      return { outPath, sizeBytes, inputHash, cached: true }
    }
  }

  await mkdir(dirname(outPath), { recursive: true })
  const args = buildGomobileBindArgs(outPath)
  const gomobileBin = process.env.GOMOBILE_BIN?.trim() || 'gomobile'

  execFileSync(gomobileBin, args, {
    cwd: goDir,
    stdio: 'inherit',
    env: process.env,
  })

  if (!existsSync(outPath)) {
    throw new Error(`Expected gomobile AAR output not found: ${outPath}`)
  }

  // gomobile emits a companion *-sources.jar alongside the AAR; remove it so libs/ stays clean.
  const sourcesJar = outPath.replace(/\.aar$/i, '-sources.jar')
  if (sourcesJar !== outPath && existsSync(sourcesJar)) {
    await rm(sourcesJar, { force: true })
  }

  await writeFile(stampPath, `${inputHash}\n`, 'utf8')
  const sizeBytes = statSync(outPath).size
  return { outPath, sizeBytes, inputHash, cached: false }
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  const parsed = parseBuildTsnetArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(
      'Usage: node apps/android/scripts/build-tsnet-aar.mjs [--out <path>] [--force]\n',
    )
    process.exit(0)
  }
  const result = await buildTsnetAar(parsed)
  const mb = (result.sizeBytes / (1024 * 1024)).toFixed(2)
  process.stdout.write(
    `[build-tsnet-aar] ${result.cached ? 'cached' : 'built'} ${result.outPath} (${mb} MB, hash ${result.inputHash.slice(0, 12)})\n`,
  )
}
