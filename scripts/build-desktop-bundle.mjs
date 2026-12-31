#!/usr/bin/env node
/**
 * 构建跨平台（macOS + Windows 通用）桌面客户端纯 JS 热更新包（OTA Bundle）：
 *
 * 产出（写入 --out 目录，上传至同一 GitHub Release）：
 *   - starhive-desktop-bundle-<version>-any.tgz   （仅含 web/** 与 host/desktop-host.mjs，零 .node 原生模块）
 *   - latest-desktop-bundle.json                  （热更新清单，签名对象：原始字节）
 *   - latest-desktop-bundle.json.sig              （Ed25519 base64 签名，固定 64 字节）
 *   - release-signing.pub.pem                     （对应公钥，供发布汇编一致性校验）
 *
 * 用法：
 *   node scripts/build-desktop-bundle.mjs --version <semver> [--out dist/desktop-bundle] \
 *     [--key <private.pem>] [--shell-api-version 1] [--min-shell-version 0.0.0] [--skip-web-build]
 */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { buildDesktopHostBundle } from '../apps/desktop/scripts/build-host.mjs'
import { stageDesktopWeb } from '../apps/desktop/scripts/stage-web.mjs'
import { expandHome, runPnpm } from './lib/common.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')

export const DESKTOP_BUNDLE_SCHEMA_VERSION = 1
export const DESKTOP_SHELL_API_VERSION = 1
/**
 * 热更新包要求的最低桌面壳版本：
 * - v0.35.0 修复主进程剪贴板权限白名单；
 * - v0.35.3 修复 protocolHandler 自定义协议同源写请求误拦（cross-origin API request rejected）；
 * - v0.40.1 修复更新代理共享与慢接口 60s 转发超时。
 * 低于此版本的旧壳检查更新时会自动触发 requires-shell-update 并平滑回退整包壳升级。
 */
export const DEFAULT_MIN_SHELL_VERSION = '0.40.1'
/**
 * 热更新包要求的最低 Android 原生壳版本：
 * - v0.170.0 具备 Ed25519 验签、Web OTA 槽位加载与双轨降级能力；
 * - v0.185.0 引入无 FCM 防休眠兜底、`starhive_urgent_v2` 高优横幅渠道、通知链路诊断与测试通知桥接；
 * - v0.189.2 修复同版本 Web OTA 锁死 APK 换壳问题并补齐后台轻量 WS `chat.v2` 订阅；
 * - v0.192.0 补齐 `VIBRATE` 权限、迁移 `starhive_urgent_v3` 显式震动/声音高优渠道并清理旧渠道；
 * - v0.198.3 修复后台 `turn_end.replyPreview` / `lastAssistantReply` 回复补发、移除 `DEFAULT_ALL` 冲突、
 *   补齐声音/静音诊断、可重入状态键撤回清理、`chat.list` 重连时序与 `onResume` 权限复检；
 * - v0.206.4 内置 Firebase/GMS FCM 推送配置、修复后台 `/ws/ui` 特性协商、打破 Android 12+ FGS/Watchdog 死锁、
 *   对齐 5s 退后台冻结与 fg WS 优雅断开、补齐配对/网络就绪 FCM 自动注册与 24h 续期及唤醒失败补偿。
 * 低于此版本的旧 Android 壳检查更新时会自动平滑降级走 APK 整包升级。
 */
export const DEFAULT_MIN_ANDROID_SHELL_VERSION = '0.206.4'
export const DESKTOP_BUNDLE_MANIFEST_FILE = 'latest-desktop-bundle.json'
export const DESKTOP_BUNDLE_SIG_FILE = 'latest-desktop-bundle.json.sig'

const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/

export function desktopBundleFileName(version) {
  return `starhive-desktop-bundle-${version}-any.tgz`
}

/** 解析环境变量中的签名私钥（支持 PEM 原文或 base64 编码的 PEM）。 */
export function decodeSigningKeyPem(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '') return undefined
  if (trimmed.includes('-----BEGIN')) return `${trimmed}\n`
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim()
  if (decoded.includes('-----BEGIN')) return `${decoded}\n`
  throw new Error('STARHIVE_RELEASE_SIGNING_KEY must be a PEM private key or base64-encoded PEM')
}

/** 校验并从 Ed25519 私钥 PEM 派生 SPKI 公钥 PEM（绝不回显或写盘私钥）。 */
export function derivePublicKeyPemFromPrivate(privateKeyPem) {
  const priv = createPrivateKey(privateKeyPem)
  if (priv.asymmetricKeyType !== 'ed25519') {
    throw new Error(`signing key must be ed25519, got ${String(priv.asymmetricKeyType)}`)
  }
  return createPublicKey(priv).export({ type: 'spki', format: 'pem' }).toString()
}

/** 校验并规范化 Ed25519 公钥 PEM。 */
export function normalizeEd25519PublicKeyPem(publicKeyPem) {
  const pub = createPublicKey(publicKeyPem)
  if (pub.asymmetricKeyType !== 'ed25519') {
    throw new Error(`public key must be ed25519, got ${String(pub.asymmetricKeyType)}`)
  }
  return pub.export({ type: 'spki', format: 'pem' }).toString()
}

export function parseDesktopBundleArgs(argv) {
  const opts = {
    version: undefined,
    out: 'dist/desktop-bundle',
    key: join(homedir(), '.config', 'starhive-hub', 'release-signing.key'),
    keyExplicit: false,
    shellApiVersion: DESKTOP_SHELL_API_VERSION,
    minShellVersion: DEFAULT_MIN_SHELL_VERSION,
    minAndroidShellVersion: DEFAULT_MIN_ANDROID_SHELL_VERSION,
    skipWebBuild: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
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
    } else if (flag === '--key') {
      opts.key = val
      opts.keyExplicit = true
    } else if (flag === '--shell-api-version') {
      const parsed = Number(val)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`invalid --shell-api-version value: ${val}`)
      }
      opts.shellApiVersion = parsed
    } else if (flag === '--min-shell-version') {
      const cleaned = val.trim().replace(/^v/i, '')
      if (!SEMVER_PATTERN.test(cleaned)) {
        throw new Error(`invalid --min-shell-version value: ${val}`)
      }
      opts.minShellVersion = cleaned
    } else if (flag === '--min-android-shell-version') {
      const cleaned = val.trim().replace(/^v/i, '')
      if (!SEMVER_PATTERN.test(cleaned)) {
        throw new Error(`invalid --min-android-shell-version value: ${val}`)
      }
      opts.minAndroidShellVersion = cleaned
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return opts
}

async function loadReleasePackTarGz() {
  const releaseLib = join(repoRoot, 'packages', 'release', 'lib', 'index.js')
  if (!existsSync(releaseLib)) {
    runPnpm(['--filter', '@starhive/protocol', 'build'], { cwd: repoRoot, stdio: 'inherit' })
    runPnpm(['--filter', '@starhive/release', 'build'], { cwd: repoRoot, stdio: 'inherit' })
  }
  const mod = await import(pathToFileURL(releaseLib).href)
  if (typeof mod.packTarGz !== 'function') {
    throw new Error('@starhive/release missing packTarGz export')
  }
  return mod.packTarGz
}

/**
 * 将已构建好的 `webDir` 与 `hostScriptPath` 打包为 Ed25519 签名的桌面热更新三件套。
 */
export async function buildDesktopBundleFromDirs({
  version,
  webDir,
  hostScriptPath,
  outDir,
  privateKeyPem,
  shellApiVersion = DESKTOP_SHELL_API_VERSION,
  minShellVersion = DEFAULT_MIN_SHELL_VERSION,
  minAndroidShellVersion = DEFAULT_MIN_ANDROID_SHELL_VERSION,
  builtAt = new Date().toISOString(),
  packTarGzImpl,
}) {
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(`invalid bundle version: ${version}`)
  }
  if (!SEMVER_PATTERN.test(minShellVersion)) {
    throw new Error(`invalid minShellVersion: ${minShellVersion}`)
  }
  if (!SEMVER_PATTERN.test(minAndroidShellVersion)) {
    throw new Error(`invalid minAndroidShellVersion: ${minAndroidShellVersion}`)
  }
  if (!existsSync(join(webDir, 'index.html'))) {
    throw new Error(`missing web/index.html under ${webDir}`)
  }
  if (!existsSync(hostScriptPath)) {
    throw new Error(`missing desktop-host.mjs at ${hostScriptPath}`)
  }

  const privateKey = createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`signing key must be ed25519, got ${String(privateKey.asymmetricKeyType)}`)
  }
  const publicKeyPem = createPublicKey(privateKey)
    .export({ type: 'spki', format: 'pem' })
    .toString()

  const packTarGz = packTarGzImpl ?? (await loadReleasePackTarGz())
  const destRoot = resolve(outDir)
  await mkdir(destRoot, { recursive: true })

  const stagingRoot = await mkdtemp(join(tmpdir(), 'starhive-desktop-bundle-'))
  try {
    const bundleSrcDir = join(stagingRoot, 'bundle')
    await mkdir(join(bundleSrcDir, 'host'), { recursive: true })
    await cp(webDir, join(bundleSrcDir, 'web'), { recursive: true })
    await cp(hostScriptPath, join(bundleSrcDir, 'host', 'desktop-host.mjs'))

    const tgzBuffer = await packTarGz({ srcDir: bundleSrcDir })
    const artifactFile = desktopBundleFileName(version)
    const tgzPath = join(destRoot, artifactFile)
    await writeFile(tgzPath, tgzBuffer)

    const sha256 = createHash('sha256').update(tgzBuffer).digest('hex')
    const sizeBytes = (await stat(tgzPath)).size

    const manifest = {
      schemaVersion: DESKTOP_BUNDLE_SCHEMA_VERSION,
      name: 'starhive-desktop-bundle',
      version,
      shellApiVersion,
      minShellVersion,
      minAndroidShellVersion,
      artifactFile,
      sha256,
      sizeBytes,
      builtAt,
    }
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    const signature = cryptoSign(null, manifestBytes, privateKey).toString('base64')

    const manifestPath = join(destRoot, DESKTOP_BUNDLE_MANIFEST_FILE)
    const sigPath = join(destRoot, DESKTOP_BUNDLE_SIG_FILE)
    const pubKeyPath = join(destRoot, 'release-signing.pub.pem')

    await writeFile(manifestPath, manifestBytes)
    await writeFile(sigPath, `${signature}\n`, 'utf8')
    await writeFile(pubKeyPath, publicKeyPem, 'utf8')

    return {
      version,
      outDir: destRoot,
      artifactFile,
      tgzPath,
      manifestPath,
      sigPath,
      pubKeyPath,
      manifest,
      signature,
      publicKeyPem,
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
}

export async function runDesktopBundleBuild(options) {
  const pkgJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  const version = options.version ?? String(pkgJson.version ?? '0.1.0').replace(/^v/i, '')

  if (!options.skipWebBuild) {
    runPnpm(['--filter', '@starhive/web', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }

  const hostRes = await buildDesktopHostBundle()
  const webRes = stageDesktopWeb()

  let privateKeyPem = options.keyExplicit
    ? undefined
    : decodeSigningKeyPem(process.env.STARHIVE_RELEASE_SIGNING_KEY)
  if (privateKeyPem === undefined) {
    const keyPath = resolve(expandHome(options.key))
    if (!existsSync(keyPath)) {
      throw new Error(
        `Missing Ed25519 signing key: set STARHIVE_RELEASE_SIGNING_KEY or pass --key <path> (checked ${keyPath})`,
      )
    }
    privateKeyPem = await readFile(keyPath, 'utf8')
  }

  return buildDesktopBundleFromDirs({
    version,
    webDir: webRes.destDir,
    hostScriptPath: hostRes.outFile,
    outDir: resolve(repoRoot, options.out),
    privateKeyPem,
    shellApiVersion: options.shellApiVersion,
    minShellVersion: options.minShellVersion,
    minAndroidShellVersion: options.minAndroidShellVersion,
  })
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  Promise.resolve()
    .then(async () => {
      const parsed = parseDesktopBundleArgs(process.argv.slice(2))
      if (parsed === undefined) {
        process.stdout.write(
          `Usage: node scripts/build-desktop-bundle.mjs [--version <semver>] [--out dist/desktop-bundle] [--key <private.pem>] [--shell-api-version 1] [--min-shell-version ${DEFAULT_MIN_SHELL_VERSION}] [--min-android-shell-version ${DEFAULT_MIN_ANDROID_SHELL_VERSION}] [--skip-web-build]\n`,
        )
        return
      }
      const res = await runDesktopBundleBuild(parsed)
      process.stdout.write(
        `[build-desktop-bundle] built signed OTA bundle v${res.version} (${res.manifest.sizeBytes} bytes) -> ${res.outDir}\n`,
      )
    })
    .catch(err => {
      process.stderr.write(
        `build-desktop-bundle failed: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      process.exitCode = 1
    })
}
