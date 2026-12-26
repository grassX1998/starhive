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
import { inflateRawSync } from 'node:zlib'

import { TAILSCALE_VERSION } from '../../../scripts/net/constants.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const androidDir = resolve(scriptDir, '..')
const repoRoot = resolve(androidDir, '../..')

export const TSNET_GO_DIR = join(androidDir, 'tsnet-go')
export const DEFAULT_AAR_PATH = join(androidDir, 'android/app/libs/tsnet-go.aar')
export const TSNET_ANDROID_TARGET = 'android/arm64'
export const GOMOBILE_TARGET_TO_ABI = {
  'android/arm64': 'arm64-v8a',
  'android/amd64': 'x86_64',
}
export const TSNET_ANDROID_API = '26'
export const TSNET_JAVA_PKG = 'dev.starhive.app.tsnet'
export const TSNET_LDFLAGS = '-s -w -extldflags=-Wl,-z,max-page-size=16384'
export const MIN_ELF_PAGE_ALIGN = 16384

export function resolveTargetAbis(target = TSNET_ANDROID_TARGET) {
  const parts = String(target)
    .split(',')
    .map(p => p.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    throw new Error('empty --target value (supported: android/arm64, android/amd64)')
  }
  const uniqueTargets = []
  const abis = []
  for (const part of parts) {
    const abi = GOMOBILE_TARGET_TO_ABI[part]
    if (!abi) {
      throw new Error(
        `unsupported --target "${part}" (supported: ${Object.keys(GOMOBILE_TARGET_TO_ABI).join(', ')})`,
      )
    }
    if (!uniqueTargets.includes(part)) {
      uniqueTargets.push(part)
      abis.push(abi)
    }
  }
  return {
    normalizedTarget: uniqueTargets.join(','),
    abis,
  }
}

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
    target: TSNET_ANDROID_TARGET,
    force: false,
    verifyOnly: null,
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
    } else if (flag === '--target') {
      opts.target = resolveTargetAbis(val).normalizedTarget
    } else if (flag === '--verify-elf-16k') {
      opts.verifyOnly = resolve(repoRoot, val)
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return opts
}

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46])
const PT_LOAD = 1

export function parseElfLoadAlignments(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 52 || !buf.subarray(0, 4).equals(ELF_MAGIC)) {
    throw new Error('Invalid ELF header: missing \\x7fELF magic')
  }
  const eiClass = buf[4]
  const eiData = buf[5]
  if (eiData !== 1 && eiData !== 2) {
    throw new Error(`Unsupported ELF endianness: ${eiData}`)
  }
  const le = eiData === 1
  const readU16 = off => (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off))
  const readU32 = off => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off))
  const readU64 = off => Number(le ? buf.readBigUInt64LE(off) : buf.readBigUInt64BE(off))

  let elfClass
  let phoff
  let phentsize
  let phnum
  if (eiClass === 2) {
    if (buf.length < 64) throw new Error('Truncated ELF64 header')
    elfClass = 64
    phoff = readU64(32)
    phentsize = readU16(54)
    phnum = readU16(56)
  } else if (eiClass === 1) {
    elfClass = 32
    phoff = readU32(28)
    phentsize = readU16(42)
    phnum = readU16(44)
  } else {
    throw new Error(`Unsupported ELF class: ${eiClass}`)
  }

  const minPhent = elfClass === 64 ? 56 : 32
  if (phentsize < minPhent || phnum === 0 || phoff + phentsize * phnum > buf.length) {
    throw new Error(`Invalid ELF${elfClass} program header table (phoff=${phoff}, phentsize=${phentsize}, phnum=${phnum})`)
  }

  const loadAlignments = []
  for (let i = 0; i < phnum; i += 1) {
    const base = phoff + i * phentsize
    const pType = readU32(base)
    if (pType !== PT_LOAD) continue
    const pAlign = elfClass === 64 ? readU64(base + 48) : readU32(base + 28)
    loadAlignments.push(pAlign)
  }
  if (loadAlignments.length === 0) {
    throw new Error(`ELF${elfClass} contains no PT_LOAD segments`)
  }
  return { elfClass, loadAlignments }
}

export function verifyElf16kAlignment(buf, label = 'ELF') {
  const { elfClass, loadAlignments } = parseElfLoadAlignments(buf)
  const bad = loadAlignments
    .map((align, idx) => ({ idx, align }))
    .filter(seg => seg.align < MIN_ELF_PAGE_ALIGN)
  if (bad.length > 0) {
    const details = bad.map(s => `PT_LOAD[${s.idx}]=0x${s.align.toString(16)}`).join(', ')
    throw new Error(
      `${label} failed 16 KB ELF page alignment check (required >= 0x${MIN_ELF_PAGE_ALIGN.toString(16)}, found ${details})`,
    )
  }
  return { elfClass, loadAlignments }
}

function extractZipEntries(zipBuf, filterFn) {
  if (zipBuf.length < 22) {
    throw new Error('Archive is too small to be a valid ZIP/AAR/APK')
  }
  const minOffset = Math.max(0, zipBuf.length - 65557)
  let eocdOffset = -1
  for (let off = zipBuf.length - 22; off >= minOffset; off -= 1) {
    if (zipBuf.readUInt32LE(off) === 0x06054b50) {
      eocdOffset = off
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP End of Central Directory (EOCD) signature not found')
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10)
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)
  if (totalEntries === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported by built-in ELF alignment verifier')
  }

  const entries = []
  let pos = cdOffset
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${pos}`)
    }
    const method = zipBuf.readUInt16LE(pos + 10)
    const compressedSize = zipBuf.readUInt32LE(pos + 20)
    const nameLen = zipBuf.readUInt16LE(pos + 28)
    const extraLen = zipBuf.readUInt16LE(pos + 30)
    const commentLen = zipBuf.readUInt16LE(pos + 32)
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42)
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    if (!filterFn(name)) continue
    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header for ${name}`)
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const raw = zipBuf.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 0) {
      data = raw
    } else if (method === 8) {
      data = inflateRawSync(raw)
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`)
    }
    entries.push({ name, data })
  }
  return entries
}

export function verifyArchiveElf16kAlignment(archivePath, options = {}) {
  const fullPath = resolve(archivePath)
  const requiredSuffixes = []
  if (options.requiredEntrySuffix) {
    requiredSuffixes.push(options.requiredEntrySuffix)
  }
  if (Array.isArray(options.requiredEntrySuffixes)) {
    for (const s of options.requiredEntrySuffixes) {
      if (s && !requiredSuffixes.includes(s)) requiredSuffixes.push(s)
    }
  }
  const zipBuf = readFileSync(fullPath)
  const soEntries = extractZipEntries(zipBuf, name => name.toLowerCase().endsWith('.so'))
  if (soEntries.length === 0) {
    throw new Error(`No native .so libraries found in ${fullPath}`)
  }
  for (const suffix of requiredSuffixes) {
    const matched = soEntries.some(e => e.name.endsWith(suffix))
    if (!matched) {
      throw new Error(
        `Required native library ending with "${suffix}" not found in ${fullPath}`,
      )
    }
  }
  const checked = soEntries.map(entry => ({
    name: entry.name,
    ...verifyElf16kAlignment(entry.data, `${fullPath}!/${entry.name}`),
  }))
  return { archivePath: fullPath, checked }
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

export function computeTsnetSourceHash(goDir = TSNET_GO_DIR, target = TSNET_ANDROID_TARGET) {
  const { normalizedTarget } = resolveTargetAbis(target)
  const hash = createHash('sha256')
  hash.update(`target=${normalizedTarget}\n`)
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

export function buildGomobileBindArgs(outPath, target = TSNET_ANDROID_TARGET) {
  const { normalizedTarget } = resolveTargetAbis(target)
  return [
    'bind',
    `-target=${normalizedTarget}`,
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

export function verifyTsnetGoTailscaleVersion(
  goDir = TSNET_GO_DIR,
  expectedVersion = TAILSCALE_VERSION,
) {
  const goModPath = join(goDir, 'go.mod')
  if (!existsSync(goModPath)) {
    throw new Error(`Missing go.mod at ${goModPath}`)
  }
  const content = readFileSync(goModPath, 'utf8')
  const match = content.match(/^\s*(?:require\s+)?tailscale\.com\s+v([^\s]+)/m)
  const actual = match?.[1]?.trim() ?? null
  if (actual !== expectedVersion) {
    throw new Error(
      `tsnet-go go.mod tailscale.com version mismatch: expected v${expectedVersion} (TAILSCALE_VERSION in scripts/net/constants.mjs), found ${actual ? `v${actual}` : 'none'} in ${goModPath}`,
    )
  }
  return actual
}

export async function buildTsnetAar(options = {}) {
  const outPath = resolve(options.out ?? DEFAULT_AAR_PATH)
  const goDir = resolve(options.goDir ?? TSNET_GO_DIR)
  const { normalizedTarget, abis } = resolveTargetAbis(options.target ?? TSNET_ANDROID_TARGET)
  const force = Boolean(options.force)
  verifyTsnetGoTailscaleVersion(goDir)
  const stampPath = `${outPath}.input-sha256`
  const inputHash = computeTsnetSourceHash(goDir, normalizedTarget)

  if (!force && existsSync(outPath) && existsSync(stampPath)) {
    const existingStamp = readFileSync(stampPath, 'utf8').trim()
    if (existingStamp === inputHash) {
      const sizeBytes = statSync(outPath).size
      return { outPath, sizeBytes, inputHash, cached: true }
    }
  }

  await mkdir(dirname(outPath), { recursive: true })
  const args = buildGomobileBindArgs(outPath, normalizedTarget)
  const gomobileBin = process.env.GOMOBILE_BIN?.trim() || 'gomobile'

  execFileSync(gomobileBin, args, {
    cwd: goDir,
    stdio: 'inherit',
    env: process.env,
  })

  if (!existsSync(outPath)) {
    throw new Error(`Expected gomobile AAR output not found: ${outPath}`)
  }

  // Enforce Android 15+ 16 KB ELF page alignment gate on the built AAR before caching it.
  try {
    verifyArchiveElf16kAlignment(outPath, {
      requiredEntrySuffixes: abis.map(abi => `${abi}/libgojni.so`),
    })
  } catch (err) {
    await rm(outPath, { force: true })
    throw err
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
      'Usage: node apps/android/scripts/build-tsnet-aar.mjs [--out <path>] [--target android/arm64|android/amd64] [--force] [--verify-elf-16k <aar-or-apk>]\n',
    )
    process.exit(0)
  }
  if (parsed.verifyOnly) {
    const { abis } = resolveTargetAbis(parsed.target)
    const res = verifyArchiveElf16kAlignment(parsed.verifyOnly, {
      requiredEntrySuffixes: abis.map(abi => `${abi}/libgojni.so`),
    })
    const summary = res.checked
      .map(c => `${c.name}(${c.loadAlignments.map(a => `0x${a.toString(16)}`).join(',')})`)
      .join(' ')
    process.stdout.write(`[build-tsnet-aar] 16KB ELF alignment OK: ${summary}\n`)
    process.exit(0)
  }
  const result = await buildTsnetAar(parsed)
  const mb = (result.sizeBytes / (1024 * 1024)).toFixed(2)
  process.stdout.write(
    `[build-tsnet-aar] ${result.cached ? 'cached' : 'built'} ${result.outPath} (${mb} MB, hash ${result.inputHash.slice(0, 12)})\n`,
  )
}
