#!/usr/bin/env node
/**
 * 汇编多平台构建产物为单一 GitHub Release 上传目录，防止同名静默覆盖与缺包发布：
 * 1. 按子目录递归扫描下载的构建产物；
 * 2. 合并所有节点构建产出的 `release-index.json`（校验 `releaseVersion` 与 `signerFingerprint` 一致）；
 * 3. 对字节完全一致的 `release-signing.pub.pem` 去重（若内容不同直接报错）；
 * 4. 其余任意同名文件碰撞立即报错中止（彻底杜绝 `latest-mac.yml` 等静默覆盖）；
 * 5. 开启 `--require-full-matrix` 时强校验四端核心资产齐全。
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function parseAssembleArgs(argv) {
  const opts = {
    inDir: undefined,
    outDir: undefined,
    version: undefined,
    requireFullMatrix: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
    if (arg === '--require-full-matrix') {
      opts.requireFullMatrix = true
      continue
    }
    const eq = arg.indexOf('=')
    const flag = eq >= 0 ? arg.slice(0, eq) : arg
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`missing value for ${flag}`)
    }
    if (flag === '--in') opts.inDir = val
    else if (flag === '--out') opts.outDir = val
    else if (flag === '--version') opts.version = val.trim().replace(/^v/i, '')
    else throw new Error(`unknown option: ${arg}`)
  }
  if (!opts.inDir || !opts.outDir) {
    throw new Error('--in <dir> and --out <dir> are required')
  }
  return opts
}

async function listFilesRecursive(dir) {
  const out = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)))
    } else if (entry.isFile()) {
      out.push({ name: entry.name, full })
    }
  }
  return out
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SIGNED_DESKTOP_METADATA_FILES = [
  'latest-mac.yml',
  'latest.yml',
  'latest-desktop-bundle.json',
]

function decodeEd25519SigBase64(rawText, sigFile) {
  const trimmed = rawText.trim()
  if (trimmed.length === 0 || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new Error(`Invalid Ed25519 base64 signature format in ${sigFile}`)
  }
  const sigBytes = Buffer.from(trimmed, 'base64')
  if (sigBytes.byteLength !== 64 || sigBytes.toString('base64') !== trimmed) {
    throw new Error(`Invalid Ed25519 signature length in ${sigFile} (expected 64 bytes)`)
  }
  return sigBytes
}

async function verifyDetachedDesktopSignatures(destRoot, copiedNames, pubKeyContent) {
  const pairsToVerify = []
  for (const dataFile of SIGNED_DESKTOP_METADATA_FILES) {
    const sigFile = `${dataFile}.sig`
    const hasData = copiedNames.has(dataFile)
    const hasSig = copiedNames.has(sigFile)
    if (hasSig && !hasData) {
      throw new Error(`Detached signature ${sigFile} is present without target file ${dataFile}`)
    }
    if (hasData && !hasSig && pubKeyContent !== null) {
      throw new Error(`Missing detached signature ${sigFile} for ${dataFile} while release-signing.pub.pem is present`)
    }
    if (hasData && hasSig) {
      pairsToVerify.push({ dataFile, sigFile })
    }
  }
  if (pairsToVerify.length === 0) return

  if (pubKeyContent === null) {
    throw new Error(
      `Cannot verify detached signatures (${pairsToVerify.map(p => p.sigFile).join(', ')}): missing release-signing.pub.pem`,
    )
  }

  let publicKey
  try {
    publicKey = createPublicKey(pubKeyContent)
  } catch (err) {
    throw new Error(
      `Invalid release-signing.pub.pem: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `release-signing.pub.pem must be an ed25519 key, got ${String(publicKey.asymmetricKeyType)}`,
    )
  }

  for (const { dataFile, sigFile } of pairsToVerify) {
    const payloadBytes = await readFile(join(destRoot, dataFile))
    const sigText = await readFile(join(destRoot, sigFile), 'utf8')
    const sigBytes = decodeEd25519SigBase64(sigText, sigFile)
    if (!cryptoVerify(null, payloadBytes, publicKey, sigBytes)) {
      throw new Error(
        `Ed25519 signature verification failed for ${dataFile} against ${sigFile} and release-signing.pub.pem`,
      )
    }
  }
}

export async function assembleReleaseBundle({
  inDir,
  outDir,
  version,
  requireFullMatrix = false,
}) {
  const srcRoot = resolve(inDir)
  const destRoot = resolve(outDir)
  const allFiles = await listFilesRecursive(srcRoot)
  if (allFiles.length === 0) {
    throw new Error(`No artifact files found under ${srcRoot}`)
  }

  await rm(destRoot, { recursive: true, force: true })
  await mkdir(destRoot, { recursive: true })

  const releaseIndexes = []
  let pubKeyContent = null
  const copiedNames = new Map()

  for (const { name, full } of allFiles) {
    if (name === 'release-index.json') {
      const parsed = JSON.parse(await readFile(full, 'utf8'))
      releaseIndexes.push({ full, parsed })
      continue
    }
    if (name === 'release-signing.pub.pem') {
      const content = await readFile(full, 'utf8')
      if (pubKeyContent !== null && pubKeyContent.trim() !== content.trim()) {
        throw new Error(`Conflicting release-signing.pub.pem detected at ${full}`)
      }
      pubKeyContent = content
      continue
    }
    if (copiedNames.has(name)) {
      throw new Error(
        `Duplicate release asset filename collision: ${name} (${copiedNames.get(name)} vs ${full})`,
      )
    }
    copiedNames.set(name, full)
    await copyFile(full, join(destRoot, name))
  }

  if (pubKeyContent !== null) {
    await writeFile(join(destRoot, 'release-signing.pub.pem'), pubKeyContent, 'utf8')
    copiedNames.set('release-signing.pub.pem', 'deduped')
  }

  if (releaseIndexes.length > 0) {
    const base = releaseIndexes[0].parsed
    const mergedArtifacts = []
    const seenKeys = new Set()
    for (const { full, parsed } of releaseIndexes) {
      if (parsed.schemaVersion !== 1) {
        throw new Error(`Unsupported release-index.json schemaVersion in ${full}`)
      }
      if (version && parsed.releaseVersion !== version) {
        throw new Error(
          `release-index.json version mismatch in ${full}: expected ${version}, got ${parsed.releaseVersion}`,
        )
      }
      if (parsed.releaseVersion !== base.releaseVersion) {
        throw new Error(
          `release-index.json releaseVersion mismatch: ${base.releaseVersion} vs ${parsed.releaseVersion}`,
        )
      }
      if (parsed.signerFingerprint !== base.signerFingerprint) {
        throw new Error(
          `release-index.json signerFingerprint mismatch: ${base.signerFingerprint} vs ${parsed.signerFingerprint}`,
        )
      }
      for (const art of parsed.artifacts ?? []) {
        const key = `${art.kind}:${art.platform}:${art.version}`
        if (seenKeys.has(key)) {
          throw new Error(`Duplicate artifact entry in release-index.json: ${key}`)
        }
        seenKeys.add(key)
        mergedArtifacts.push(art)
      }
    }

    // 交叉校验 release-index.json 中每个条目引用的全部文件均真实存在且版本一致
    const expectedVersion = version ?? base.releaseVersion
    for (const art of mergedArtifacts) {
      for (const field of ['filename', 'manifestFilename', 'signatureFilename']) {
        const refFile = art[field]
        if (typeof refFile !== 'string' || refFile.trim().length === 0) {
          throw new Error(
            `release-index.json entry ${art.kind}:${art.platform} missing required field "${field}"`,
          )
        }
        if (!copiedNames.has(refFile)) {
          throw new Error(
            `release-index.json entry ${art.kind}:${art.platform} references missing file: ${refFile}`,
          )
        }
      }
      if ((art.kind === 'broker' || art.kind === 'launcher') && expectedVersion) {
        if (art.version !== expectedVersion) {
          throw new Error(
            `release-index.json entry ${art.kind}:${art.platform} version mismatch: expected ${expectedVersion}, got ${art.version}`,
          )
        }
        if (!art.filename.includes(`-${expectedVersion}-`)) {
          throw new Error(
            `release-index.json entry ${art.kind}:${art.platform} filename "${art.filename}" does not match version ${expectedVersion}`,
          )
        }
      }
      const manifestRaw = await readFile(join(destRoot, art.manifestFilename), 'utf8')
      let manifestJson
      try {
        manifestJson = JSON.parse(manifestRaw)
      } catch {
        throw new Error(`Invalid JSON in manifest file: ${art.manifestFilename}`)
      }
      if (manifestJson.version !== art.version) {
        throw new Error(
          `Manifest version mismatch in ${art.manifestFilename}: expected ${art.version}, got ${manifestJson.version}`,
        )
      }
      if (manifestJson.platform !== art.platform) {
        throw new Error(
          `Manifest platform mismatch in ${art.manifestFilename}: expected ${art.platform}, got ${manifestJson.platform}`,
        )
      }
    }

    const merged = {
      schemaVersion: 1,
      releaseVersion: base.releaseVersion,
      generatedAt: new Date().toISOString(),
      signerFingerprint: base.signerFingerprint,
      artifacts: mergedArtifacts,
    }
    await writeFile(
      join(destRoot, 'release-index.json'),
      `${JSON.stringify(merged, null, 2)}\n`,
      'utf8',
    )
    copiedNames.set('release-index.json', 'merged')
  }

  const names = [...copiedNames.keys()]
  if (requireFullMatrix) {
    const ver = version ?? releaseIndexes[0]?.parsed.releaseVersion
    const verPat = ver ? escapeRegex(ver) : '.+'
    const nodePlatforms = ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64']
    const checks = []
    for (const platform of nodePlatforms) {
      const p = escapeRegex(platform)
      for (const ext of ['tgz', 'manifest.json', 'manifest.sig']) {
        const e = escapeRegex(ext)
        checks.push({
          label: `${platform} broker .${ext}`,
          match: n => new RegExp(`^starhive-broker-${verPat}-${p}\\.${e}$`).test(n),
        })
        checks.push({
          label: `${platform} runtime .${ext}`,
          match: n => new RegExp(`^starhive-runtime-.+-${p}\\.${e}$`).test(n),
        })
      }
    }
    for (const ext of ['tgz', 'manifest.json', 'manifest.sig']) {
      const e = escapeRegex(ext)
      checks.push({
        label: `launcher .${ext}`,
        match: n => new RegExp(`^starhive-launcher-${verPat}-any\\.${e}$`).test(n),
      })
    }
    checks.push(
      { label: 'mac arm64 dmg', match: n => new RegExp(`^Starhive-${verPat}-mac-arm64\\.dmg$`).test(n) },
      { label: 'mac x64 dmg', match: n => new RegExp(`^Starhive-${verPat}-mac-x64\\.dmg$`).test(n) },
      { label: 'latest-mac.yml', match: n => n === 'latest-mac.yml' },
      { label: 'latest-mac.yml.sig', match: n => n === 'latest-mac.yml.sig' },
      { label: 'install-desktop-mac.sh', match: n => n === 'install-desktop-mac.sh' },
      {
        label: 'win x64 setup exe',
        match: n => new RegExp(`^Starhive-Setup-${verPat}-win-x64\\.exe$`).test(n),
      },
      { label: 'latest.yml', match: n => n === 'latest.yml' },
      { label: 'latest.yml.sig', match: n => n === 'latest.yml.sig' },
      {
        label: 'desktop OTA bundle tgz',
        match: n => new RegExp(`^starhive-desktop-bundle-${verPat}-any\\.tgz$`).test(n),
      },
      { label: 'latest-desktop-bundle.json', match: n => n === 'latest-desktop-bundle.json' },
      { label: 'latest-desktop-bundle.json.sig', match: n => n === 'latest-desktop-bundle.json.sig' },
      {
        label: 'android arm64 apk',
        match: n => new RegExp(`^Starhive-${verPat}-android-arm64(?:-unsigned)?\\.apk$`).test(n),
      },
      { label: 'release-signing.pub.pem', match: n => n === 'release-signing.pub.pem' },
      { label: 'release-index.json', match: n => n === 'release-index.json' },
    )
    const missing = checks.filter(c => !names.some(c.match)).map(c => c.label)
    const androidApks = names.filter(n =>
      new RegExp(`^Starhive-${verPat}-android-arm64(?:-unsigned)?\\.apk$`).test(n),
    )
    for (const apk of androidApks) {
      if (!copiedNames.has(`${apk}.sha256`)) {
        missing.push(`${apk}.sha256`)
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Incomplete multi-platform release bundle${ver ? ` (v${ver})` : ''}; missing: ${missing.join(', ')}`,
      )
    }
  }

  await verifyDetachedDesktopSignatures(destRoot, copiedNames, pubKeyContent)

  let totalBytes = 0
  for (const name of names) {
    totalBytes += (await stat(join(destRoot, name))).size
  }
  return { outDir: destRoot, fileCount: names.length, totalBytes, files: names.sort() }
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  Promise.resolve()
    .then(async () => {
      const opts = parseAssembleArgs(process.argv.slice(2))
      if (opts === undefined) {
        process.stdout.write(
          'Usage: node scripts/assemble-release-bundle.mjs --in <artifactsDir> --out <bundleDir> [--version <semver>] [--require-full-matrix]\n',
        )
        return
      }
      const res = await assembleReleaseBundle(opts)
      process.stdout.write(
        `[assemble-release] assembled ${res.fileCount} files (${res.totalBytes} bytes) into ${res.outDir}\n`,
      )
    })
    .catch(err => {
      process.stderr.write(
        `assemble-release failed: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      process.exitCode = 1
    })
}
