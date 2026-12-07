#!/usr/bin/env node
/**
 * 构建 Starhive 桌面客户端安装包（Electron 薄壳：`apps/desktop`）。
 *
 * 严格支持矩阵：
 *   - mac       (macOS arm64 + x64 双架构 DMG + ZIP + 统一 latest-mac.yml，CI 发版推荐)
 *   - mac-arm64 (macOS Apple Silicon 单架构 DMG + ZIP)
 *   - mac-x64   (macOS Intel 单架构 DMG + ZIP)
 *   - win-x64   (Windows NSIS Setup EXE + latest.yml)
 * Linux 仅运行 Hub / 计算节点，严禁构建 Linux 桌面端安装包。
 *
 * 用法：
 *   node scripts/build-desktop.mjs --target mac|mac-arm64|mac-x64|win-x64 \
 *     [--version <semver>] [--out dist/desktop] [--unsigned] [--skip-web-build]
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildDesktopHostBundle } from '../apps/desktop/scripts/build-host.mjs'
import { stageDesktopWeb } from '../apps/desktop/scripts/stage-web.mjs'
import {
  DESKTOP_SHELL_API_VERSION,
  decodeSigningKeyPem,
  derivePublicKeyPemFromPrivate,
  normalizeEd25519PublicKeyPem,
} from './build-desktop-bundle.mjs'
import { runPnpm } from './lib/common.mjs'
import { signDesktopMetadataFile } from './sign-desktop-metadata.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const desktopDir = join(repoRoot, 'apps/desktop')

export const SUPPORTED_DESKTOP_TARGETS = ['mac', 'mac-arm64', 'mac-x64', 'win-x64']
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/
const ALLOWED_INSTALLER_PATTERN = /\.(?:dmg|zip|exe|blockmap)$/i
const ALLOWED_METADATA_YML_PATTERN = /^(?:latest|latest-mac)\.yml$/i

export function isAllowedDesktopReleaseFile(fileName) {
  return ALLOWED_INSTALLER_PATTERN.test(fileName) || ALLOWED_METADATA_YML_PATTERN.test(fileName)
}

export function parseDesktopBuildArgs(argv) {
  const opts = {
    target: undefined,
    version: undefined,
    out: 'dist/desktop',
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
    if (arg === '--skip-main-build') {
      opts.skipMainBuild = true
      continue
    }
    if (arg === '--skip-build') {
      opts.skipWebBuild = true
      opts.skipMainBuild = true
      continue
    }
    const eq = arg.indexOf('=')
    const flag = eq >= 0 ? arg.slice(0, eq) : arg
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`missing value for ${flag}`)
    }
    if (flag === '--target') {
      const normalized = val.trim().toLowerCase()
      if (normalized.startsWith('linux')) {
        throw new Error(
          `Linux desktop app is unsupported (${val}): Linux hosts run Hub/broker nodes only.`,
        )
      }
      if (!SUPPORTED_DESKTOP_TARGETS.includes(normalized)) {
        throw new Error(
          `unsupported --target ${val}; expected one of: ${SUPPORTED_DESKTOP_TARGETS.join(', ')}`,
        )
      }
      opts.target = normalized
    } else if (flag === '--version') {
      const cleaned = val.trim().replace(/^v/i, '')
      if (!SEMVER_PATTERN.test(cleaned)) {
        throw new Error(`invalid --version value: ${val}`)
      }
      opts.version = cleaned
    } else if (flag === '--out') {
      opts.out = val
    } else if (flag === '--signing-pub-key') {
      opts.signingPubKey = val
    } else if (flag === '--signing-key') {
      opts.signingKey = val
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  if (!opts.target) {
    throw new Error(`--target is required (${SUPPORTED_DESKTOP_TARGETS.join('|')})`)
  }
  return opts
}

export const DESKTOP_SIGNING_ENV_KEYS = [
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'WIN_CSC_LINK',
  'WIN_CSC_KEY_PASSWORD',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
]

/**
 * 构造传给 electron-builder 的环境变量：
 * - 删除空字符串/纯空白签名变量（避免 GitHub Actions 未配置 Secret 时 `CSC_LINK=""` 被解析成项目目录并报 `not a file`）；
 * - `--unsigned` 时强制清空所有签名/公证环境变量并禁用自动证书发现。
 */
export function buildElectronBuilderEnv(baseEnv, unsigned = false) {
  const env = { ...baseEnv }
  // Never pass the Ed25519 release signing private key into electron-builder or third-party build hooks
  delete env.STARHIVE_RELEASE_SIGNING_KEY
  for (const key of DESKTOP_SIGNING_ENV_KEYS) {
    if (unsigned || typeof env[key] !== 'string' || env[key].trim().length === 0) {
      delete env[key]
    }
  }
  if (unsigned) {
    env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  }
  return env
}

export function resolveElectronBuilderArgs(target, version) {
  const base = [
    'exec',
    'electron-builder',
    '--config',
    'electron-builder.config.mjs',
    `--config.extraMetadata.version=${version}`,
    '--publish',
    'never',
  ]
  if (target === 'mac') return [...base, '--mac', '--arm64', '--x64']
  if (target === 'mac-arm64') return [...base, '--mac', '--arm64']
  if (target === 'mac-x64') return [...base, '--mac', '--x64']
  if (target === 'win-x64') return [...base, '--win', '--x64']
  throw new Error(`unsupported desktop target: ${target}`)
}

/**
 * 为桌面客户端生成只读热更新信任清单 `resources/bundle-trust.json`：
 * - 优先读取 `--signing-pub-key <file>` 指定的 Ed25519 公钥 PEM；
 * - 其次在内存中从 `STARHIVE_RELEASE_SIGNING_KEY` 仅派生公钥 PEM；
 * - 严禁将任何私钥内容写入产物，若未提供密钥则写入空列表（客户端自动禁用 OTA 并回退整包更新）。
 */
export async function stageDesktopBundleTrust({
  targetDir = join(desktopDir, 'resources'),
  signingPubKeyPath,
  signingKeyPath,
  signingKeyEnv = process.env.STARHIVE_RELEASE_SIGNING_KEY,
  shellApiVersion = DESKTOP_SHELL_API_VERSION,
} = {}) {
  const trustedPublicKeys = []
  if (typeof signingPubKeyPath === 'string' && signingPubKeyPath.trim().length > 0) {
    const rawPub = await readFile(resolve(repoRoot, signingPubKeyPath), 'utf8')
    trustedPublicKeys.push(normalizeEd25519PublicKeyPem(rawPub))
  } else if (typeof signingKeyPath === 'string' && signingKeyPath.trim().length > 0) {
    const rawPriv = await readFile(resolve(repoRoot, signingKeyPath), 'utf8')
    trustedPublicKeys.push(derivePublicKeyPemFromPrivate(rawPriv))
  } else {
    const privPem = decodeSigningKeyPem(signingKeyEnv)
    if (privPem !== undefined) {
      trustedPublicKeys.push(derivePublicKeyPemFromPrivate(privPem))
    }
  }

  const payload = `${JSON.stringify(
    {
      schemaVersion: 1,
      shellApiVersion,
      trustedPublicKeys,
    },
    null,
    2,
  )}\n`
  if (payload.includes('PRIVATE KEY')) {
    throw new Error('Refusing to write private key material into bundle-trust.json')
  }
  await mkdir(targetDir, { recursive: true })
  const outPath = join(targetDir, 'bundle-trust.json')
  await writeFile(outPath, payload, 'utf8')
  return { outPath, keyCount: trustedPublicKeys.length, shellApiVersion }
}

export async function runDesktopBuild(options) {
  const pkgJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  const version = options.version ?? String(pkgJson.version ?? '0.1.0').replace(/^v/i, '')
  const outDir = resolve(repoRoot, options.out)
  const builderOutDir = join(desktopDir, 'out')

  if (!options.skipWebBuild) {
    runPnpm(['--filter', '@starhive/web', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }

  // 1. 打包纯 JS Client-Only DesktopHost（强校验零 .node 原生模块）
  await buildDesktopHostBundle()
  // 2. 拷贝 @starhive/web 静态产物
  stageDesktopWeb()
  // 2.5 写入热更新受信 Ed25519 公钥清单（绝不写入私钥）
  await stageDesktopBundleTrust({
    signingPubKeyPath: options.signingPubKey,
    signingKeyPath: options.signingKey,
  })
  // 3. 编译 Electron main (ESM) 与 preload (CJS)
  if (!options.skipMainBuild) {
    runPnpm(['--filter', '@starhive/desktop', 'build:main'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }

  await rm(builderOutDir, { recursive: true, force: true })
  const builderArgs = resolveElectronBuilderArgs(options.target, version)
  const env = buildElectronBuilderEnv(process.env, options.unsigned)

  runPnpm(builderArgs, {
    cwd: desktopDir,
    stdio: 'inherit',
    env,
  })

  if (!existsSync(builderOutDir)) {
    throw new Error(`electron-builder output directory missing: ${builderOutDir}`)
  }

  await mkdir(outDir, { recursive: true })
  const entries = await readdir(builderOutDir)
  const produced = []
  const metadataFiles = []
  for (const name of entries) {
    if (!isAllowedDesktopReleaseFile(name)) continue
    const src = join(builderOutDir, name)
    const st = await stat(src)
    if (!st.isFile()) continue
    const dest = join(outDir, name)
    await copyFile(src, dest)
    produced.push(dest)
    if (ALLOWED_METADATA_YML_PATTERN.test(name)) {
      metadataFiles.push(dest)
    }
    if (/\.(dmg|zip|exe)$/i.test(name)) {
      const sha = createHash('sha256').update(await readFile(dest)).digest('hex')
      await writeFile(join(outDir, `${name}.sha256`), `${sha}  ${name}\n`, 'utf8')
    }
  }

  // 在 electron-builder 完全退出后，若本地显式提供签名私钥则同步生成 latest-mac.yml.sig / latest.yml.sig
  // （CI 流水线在 build-desktop 步骤不传入私钥，改为在紧随其后的独立 step 中执行 sign-desktop-metadata.mjs）
  if (metadataFiles.length > 0) {
    let privateKeyPem
    if (typeof options.signingKey === 'string' && options.signingKey.trim().length > 0) {
      privateKeyPem = await readFile(resolve(repoRoot, options.signingKey), 'utf8')
    } else {
      privateKeyPem = decodeSigningKeyPem(process.env.STARHIVE_RELEASE_SIGNING_KEY)
    }
    if (privateKeyPem !== undefined) {
      for (const metadataPath of metadataFiles) {
        const signed = await signDesktopMetadataFile({ filePath: metadataPath, privateKeyPem })
        produced.push(signed.sigPath)
      }
    }
  }

  if (produced.length === 0) {
    throw new Error(`No desktop installer artifacts found in ${builderOutDir}`)
  }
  return { target: options.target, version, outDir, produced }
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  Promise.resolve()
    .then(async () => {
      const parsed = parseDesktopBuildArgs(process.argv.slice(2))
      if (parsed === undefined) {
        process.stdout.write(
          'Usage: node scripts/build-desktop.mjs --target mac|mac-arm64|mac-x64|win-x64 [--version <semver>] [--out dist/desktop] [--unsigned] [--skip-web-build]\n',
        )
        return
      }
      const res = await runDesktopBuild(parsed)
      process.stdout.write(
        `[build-desktop] built ${res.produced.length} artifact(s) for ${res.target} v${res.version} in ${res.outDir}\n`,
      )
    })
    .catch(err => {
      process.stderr.write(
        `build-desktop failed: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      process.exitCode = 1
    })
}
