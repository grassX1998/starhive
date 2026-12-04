#!/usr/bin/env node
/**
 * 为桌面客户端整包更新清单（`latest-mac.yml` / `latest.yml`）生成 Ed25519 分离签名（`.sig`）。
 *
 * 设计约束：
 * - 在 `electron-builder` 退出后的独立步骤中执行，避免将 Ed25519 发布私钥暴露给第三方打包钩子；
 * - 对目标清单原始字节做 Ed25519 签名（标准 64 字节 base64 + `\n`），与 `apps/desktop/src/macSelfUpdater.ts`
 *   及 `apps/desktop/src/bundleCrypto.ts` 中的 `verifyEd25519DetachedSignature` 严格对齐；
 * - 写入 `.sig` 后立即使用派生公钥回读自验签（fail-closed）；
 * - 可选同步写入 `release-signing.pub.pem` 供 `assemble-release-bundle.mjs` 做跨任务公钥一致性校验。
 *
 * 用法：
 *   node scripts/sign-desktop-metadata.mjs --dir <dir> [--file latest-mac.yml] \
 *     [--key <private.pem>] [--write-pub-key]
 */
import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { decodeSigningKeyPem } from './build-desktop-bundle.mjs'
import { expandHome } from './lib/common.mjs'

export const DESKTOP_METADATA_FILES = ['latest-mac.yml', 'latest.yml']

const SAFE_METADATA_FILE_PATTERN = /^(?:latest|latest-mac)\.yml$/

export function parseSignDesktopMetadataArgs(argv) {
  const opts = {
    dir: undefined,
    files: [],
    key: join(homedir(), '.config', 'starhive-hub', 'release-signing.key'),
    keyExplicit: false,
    writePubKey: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
    if (arg === '--write-pub-key') {
      opts.writePubKey = true
      continue
    }
    const eq = arg.indexOf('=')
    const flag = eq >= 0 ? arg.slice(0, eq) : arg
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`missing value for ${flag}`)
    }
    if (flag === '--dir') {
      opts.dir = val
    } else if (flag === '--file') {
      const cleaned = val.trim()
      if (!SAFE_METADATA_FILE_PATTERN.test(cleaned)) {
        throw new Error(
          `unsupported desktop metadata file "${val}"; expected one of: ${DESKTOP_METADATA_FILES.join(', ')}`,
        )
      }
      if (!opts.files.includes(cleaned)) opts.files.push(cleaned)
    } else if (flag === '--key') {
      opts.key = val
      opts.keyExplicit = true
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  if (!opts.dir) {
    throw new Error('--dir <dir> is required')
  }
  return opts
}

function loadEd25519KeyPair(privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`signing key must be ed25519, got ${String(privateKey.asymmetricKeyType)}`)
  }
  const publicKey = createPublicKey(privateKey)
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  return { privateKey, publicKey, publicKeyPem }
}

/**
 * 对单个桌面整包更新清单文件的原始字节执行 Ed25519 签名，写入 `<filePath>.sig` 并立即回读自验签。
 */
export async function signDesktopMetadataFile({ filePath, privateKeyPem }) {
  const resolvedFile = resolve(filePath)
  if (!existsSync(resolvedFile)) {
    throw new Error(`Desktop update metadata file not found: ${resolvedFile}`)
  }
  const { privateKey, publicKey, publicKeyPem } = loadEd25519KeyPair(privateKeyPem)
  const payloadBytes = await readFile(resolvedFile)
  if (payloadBytes.byteLength === 0) {
    throw new Error(`Refusing to sign empty metadata file: ${resolvedFile}`)
  }

  const signature = cryptoSign(null, payloadBytes, privateKey).toString('base64')
  const sigBytes = Buffer.from(signature, 'base64')
  if (sigBytes.byteLength !== 64) {
    throw new Error(`Unexpected Ed25519 signature length: ${sigBytes.byteLength}`)
  }

  const sigPath = `${resolvedFile}.sig`
  await writeFile(sigPath, `${signature}\n`, 'utf8')

  const writtenSig = (await readFile(sigPath, 'utf8')).trim()
  if (!cryptoVerify(null, payloadBytes, publicKey, Buffer.from(writtenSig, 'base64'))) {
    throw new Error(`Self-verification failed after writing ${sigPath}`)
  }

  return {
    filePath: resolvedFile,
    sigPath,
    signature,
    publicKeyPem,
  }
}

/**
 * 对目录下指定的（或自动发现的）桌面整包更新清单生成 Ed25519 签名。
 */
export async function signDesktopMetadataInDir({
  dir,
  files = [],
  privateKeyPem,
  writePubKey = false,
}) {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir)) {
    throw new Error(`Desktop metadata directory not found: ${targetDir}`)
  }

  const targetFiles =
    files.length > 0
      ? [...files]
      : DESKTOP_METADATA_FILES.filter(name => existsSync(join(targetDir, name)))

  if (targetFiles.length === 0) {
    throw new Error(
      `No desktop update metadata files (${DESKTOP_METADATA_FILES.join(', ')}) found in ${targetDir}`,
    )
  }

  const signed = []
  let publicKeyPem = ''
  for (const name of targetFiles) {
    if (!SAFE_METADATA_FILE_PATTERN.test(name)) {
      throw new Error(`unsupported desktop metadata file "${name}"`)
    }
    const res = await signDesktopMetadataFile({
      filePath: join(targetDir, name),
      privateKeyPem,
    })
    publicKeyPem = res.publicKeyPem
    signed.push({ name, filePath: res.filePath, sigPath: res.sigPath, signature: res.signature })
  }

  let pubKeyPath
  if (writePubKey && publicKeyPem.length > 0) {
    pubKeyPath = join(targetDir, 'release-signing.pub.pem')
    await writeFile(pubKeyPath, publicKeyPem, 'utf8')
  }

  return { dir: targetDir, signed, publicKeyPem, pubKeyPath }
}

export async function resolveSigningPrivateKeyPem({
  keyPath,
  keyExplicit = false,
  envKey = process.env.STARHIVE_RELEASE_SIGNING_KEY,
} = {}) {
  let privateKeyPem = keyExplicit ? undefined : decodeSigningKeyPem(envKey)
  if (privateKeyPem === undefined && typeof keyPath === 'string' && keyPath.trim().length > 0) {
    const resolvedPath = resolve(expandHome(keyPath))
    if (!existsSync(resolvedPath)) {
      throw new Error(
        `Missing Ed25519 signing key: set STARHIVE_RELEASE_SIGNING_KEY or pass --key <path> (checked ${resolvedPath})`,
      )
    }
    privateKeyPem = await readFile(resolvedPath, 'utf8')
  }
  if (privateKeyPem === undefined) {
    throw new Error('Missing Ed25519 signing key: set STARHIVE_RELEASE_SIGNING_KEY or pass --key <path>')
  }
  return privateKeyPem
}

export async function runSignDesktopMetadata(options) {
  const privateKeyPem = await resolveSigningPrivateKeyPem({
    keyPath: options.key,
    keyExplicit: options.keyExplicit,
  })
  return signDesktopMetadataInDir({
    dir: resolve(dirname(fileURLToPath(import.meta.url)), '..', options.dir),
    files: options.files,
    privateKeyPem,
    writePubKey: options.writePubKey,
  })
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  Promise.resolve()
    .then(async () => {
      const parsed = parseSignDesktopMetadataArgs(process.argv.slice(2))
      if (parsed === undefined) {
        process.stdout.write(
          'Usage: node scripts/sign-desktop-metadata.mjs --dir <dir> [--file latest-mac.yml|latest.yml] [--key <private.pem>] [--write-pub-key]\n',
        )
        return
      }
      const res = await signDesktopMetadataInDir({
        dir: resolve(parsed.dir),
        files: parsed.files,
        privateKeyPem: await resolveSigningPrivateKeyPem({
          keyPath: parsed.key,
          keyExplicit: parsed.keyExplicit,
        }),
        writePubKey: parsed.writePubKey,
      })
      process.stdout.write(
        `[sign-desktop-metadata] signed ${res.signed.map(s => `${s.name}.sig`).join(', ')} in ${res.dir}\n`,
      )
    })
    .catch(err => {
      process.stderr.write(
        `sign-desktop-metadata failed: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      process.exitCode = 1
    })
}
