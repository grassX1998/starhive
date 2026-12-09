import { execFile, spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  accessSync,
  constants,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  type WriteStream,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { verifyEd25519DetachedSignature } from './bundleCrypto.js'
import type { DesktopUpdateState } from './types.js'
import {
  DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_MAC_UPDATE_MAX_BYTES,
  DEFAULT_MANIFEST_MAX_BYTES,
  DEFAULT_MANIFEST_MAX_RETRIES,
  DEFAULT_MANIFEST_RETRY_DELAY_MS,
  DEFAULT_MANIFEST_TIMEOUT_MS,
  compareSemver,
  compareSemverStrict,
  fetchWithTimeout,
  fetchWithTimeoutAndRetry,
  formatDesktopNetworkError,
  inspectZipArchiveSecurity,
  parseSemverStrict,
  readBoundedResponseBytes,
  streamResponseToFile,
  validateZipEntryListing,
  verifyExtractedAppSymlinks,
} from './updateUtils.js'

export { compareSemver }

const execFileAsync = promisify(execFile)

export const DEFAULT_DESKTOP_RELEASE_OWNER = 'grassX1998'
export const DEFAULT_DESKTOP_RELEASE_REPO = 'starhive'
export const EXPECTED_MAC_BUNDLE_ID = 'dev.starhive.desktop'

export interface MacReleaseAsset {
  version: string
  fileName: string
  sha512: string
  size?: number
  downloadUrl: string
}

export interface MacSelfUpdaterOptions {
  currentVersion: string
  arch: string
  userDataDir: string
  execPath: string
  owner?: string
  repo?: string
  /** 若配置非空受信 Ed25519 公钥，强制要求 `latest-mac.yml.sig` 验签通过，拒绝未签名整包更新。 */
  trustedPublicKeys?: readonly string[]
  onStateChange: (state: DesktopUpdateState) => void
  onBeforeInstall?: () => Promise<void> | void
  exitApp: () => void
  /** 测试可注入自定义 fetch / 命令执行器 / 超时与流上限。 */
  fetchImpl?: typeof fetch
  describeRoute?: () => string
  runCommand?: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>
  spawnDetached?: (scriptPath: string) => void
  isWritableDir?: (dirPath: string) => boolean
  manifestTimeoutMs?: number
  manifestMaxRetries?: number
  manifestRetryDelayMs?: number
  downloadIdleTimeoutMs?: number
  manifestMaxBytes?: number
  maxDownloadBytes?: number
  createWriter?: (filePath: string) => WriteStream
}

export interface MacSelfUpdaterController {
  getState(): DesktopUpdateState
  checkForUpdates(): Promise<DesktopUpdateState>
  installAndRestart(): Promise<void>
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function isSafeReleaseFileName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    /^[A-Za-z0-9._-]+$/.test(name)
  )
}

/**
 * 解析 `electron-builder` 生成的 `latest-mac.yml`，提取当前架构对应的 `.zip` 更新包与 `sha512`。
 */
export function parseLatestMacYml(
  yamlText: string,
  arch: string,
  owner = DEFAULT_DESKTOP_RELEASE_OWNER,
  repo = DEFAULT_DESKTOP_RELEASE_REPO,
): MacReleaseAsset | null {
  let version = ''
  const files: Array<{ url?: string; sha512?: string; size?: number }> = []
  let inFiles = false
  let currentFile: { url?: string; sha512?: string; size?: number } | null = null

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '')
    if (line.trim().length === 0 || line.trim().startsWith('#')) continue

    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      inFiles = false
      currentFile = null
      const topMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
      if (topMatch === null) continue
      const key = topMatch[1]
      const val = topMatch[2] ?? ''
      if (key === 'version') {
        version = unquoteYamlValue(val).replace(/^v/i, '')
      } else if (key === 'files') {
        inFiles = true
      }
      continue
    }

    if (!inFiles) continue
    const itemMatch = /^\s*-\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (itemMatch !== null) {
      currentFile = {}
      files.push(currentFile)
      const key = itemMatch[1]
      const val = unquoteYamlValue(itemMatch[2] ?? '')
      if (key === 'url') currentFile.url = val
      else if (key === 'sha512') currentFile.sha512 = val
      else if (key === 'size' && Number.isFinite(Number(val))) currentFile.size = Number(val)
      continue
    }

    if (currentFile !== null) {
      const propMatch = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
      if (propMatch === null) continue
      const key = propMatch[1]
      const val = unquoteYamlValue(propMatch[2] ?? '')
      if (key === 'url') currentFile.url = val
      else if (key === 'sha512') currentFile.sha512 = val
      else if (key === 'size' && Number.isFinite(Number(val))) currentFile.size = Number(val)
    }
  }

  if (version.length === 0 || parseSemverStrict(version) === null) return null

  const normalizedArch = arch === 'arm64' ? 'arm64' : 'x64'
  const zipCandidates = files.filter(
    f =>
      typeof f.url === 'string' &&
      f.url.toLowerCase().endsWith('.zip') &&
      typeof f.sha512 === 'string' &&
      f.sha512.length > 0 &&
      isSafeReleaseFileName(f.url),
  )

  const selected =
    zipCandidates.find(f => f.url!.toLowerCase().includes(normalizedArch)) ??
    (normalizedArch === 'x64'
      ? zipCandidates.find(f => !f.url!.toLowerCase().includes('arm64'))
      : undefined)

  if (selected?.url === undefined || selected.sha512 === undefined) return null

  return {
    version,
    fileName: selected.url,
    sha512: selected.sha512,
    ...(selected.size !== undefined ? { size: selected.size } : {}),
    downloadUrl: `https://github.com/${owner}/${repo}/releases/download/v${encodeURIComponent(version)}/${encodeURIComponent(selected.url)}`,
  }
}

/** 从 Electron `process.execPath` 向上定位宿主 `.app` 根目录（如 `/Applications/Starhive.app`）。 */
export function resolveMacAppBundlePath(execPath: string): string | null {
  const normalized = resolve(execPath)
  const marker = '/Contents/MacOS/'
  const idx = normalized.indexOf(marker)
  if (idx === -1) return null
  const appPath = normalized.slice(0, idx)
  if (!appPath.endsWith('.app')) return null
  return appPath
}

/** 检测 macOS `.app` 是否具有有效的 Apple Developer ID 签名（决定是否可走 Squirrel.Mac）。 */
export async function isDeveloperIdSignedMacApp(
  appBundlePath: string,
  runCmd?: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>,
): Promise<boolean> {
  const runner =
    runCmd ??
    ((file: string, args: string[]) =>
      execFileAsync(file, args, { encoding: 'utf8', timeout: 5_000 }))
  try {
    const res = await runner('codesign', ['-dv', '--verbose=4', appBundlePath])
    const combined = `${res.stdout}\n${res.stderr}`
    return combined.includes('Authority=Developer ID Application:')
  } catch {
    return false
  }
}

export async function computeFileSha512Base64(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha512')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('base64')))
    stream.on('error', rejectHash)
  })
}

function sha512Matches(actualBase64: string, expectedBase64: string): boolean {
  const a = Buffer.from(actualBase64.trim(), 'base64')
  const b = Buffer.from(expectedBase64.trim(), 'base64')
  if (a.byteLength === 0 || a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** 生成脱离父进程运行的原子替换并重启脚本（失败自动回滚备份）。 */
export function buildMacApplyUpdateScript(params: {
  oldPid: number
  stagedAppPath: string
  targetAppPath: string
  stageDir: string
  zipPath: string
  scriptPath: string
}): string {
  return [
    '#!/bin/sh',
    'set -u',
    `OLD_PID=${String(params.oldPid)}`,
    `STAGED_APP=${shellQuote(params.stagedAppPath)}`,
    `TARGET_APP=${shellQuote(params.targetAppPath)}`,
    `STAGE_DIR=${shellQuote(params.stageDir)}`,
    `ZIP_PATH=${shellQuote(params.zipPath)}`,
    `SELF_SCRIPT=${shellQuote(params.scriptPath)}`,
    'BACKUP_APP="${TARGET_APP}.backup.$$"',
    'i=0',
    'while [ "$i" -lt 40 ]; do',
    '  if ! kill -0 "$OLD_PID" 2>/dev/null; then',
    '    break',
    '  fi',
    '  sleep 0.5',
    '  i=$((i + 1))',
    'done',
    'if [ ! -d "$STAGED_APP" ]; then',
    '  rm -f "$SELF_SCRIPT"',
    '  exit 1',
    'fi',
    'if [ -e "$TARGET_APP" ]; then',
    '  if ! mv "$TARGET_APP" "$BACKUP_APP"; then',
    '    rm -f "$SELF_SCRIPT"',
    '    exit 1',
    '  fi',
    'fi',
    'if ! mv "$STAGED_APP" "$TARGET_APP"; then',
    '  if [ -e "$BACKUP_APP" ]; then',
    '    rm -rf "$TARGET_APP" 2>/dev/null || true',
    '    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true',
    '  fi',
    '  rm -f "$SELF_SCRIPT"',
    '  exit 1',
    'fi',
    'xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true',
    'rm -rf "$BACKUP_APP" "$STAGE_DIR" "$ZIP_PATH" "$SELF_SCRIPT" 2>/dev/null || true',
    'open -n "$TARGET_APP" >/dev/null 2>&1 || true',
    '',
  ].join('\n')
}

function findStagedAppBundle(stageDir: string): string | null {
  const preferred = join(stageDir, 'Starhive.app')
  if (existsSync(join(preferred, 'Contents', 'Info.plist'))) return preferred
  for (const name of readdirSync(stageDir)) {
    if (!name.endsWith('.app')) continue
    const candidate = join(stageDir, name)
    if (existsSync(join(candidate, 'Contents', 'Info.plist'))) return candidate
  }
  return null
}

function defaultIsWritableDir(dirPath: string): boolean {
  try {
    accessSync(dirPath, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * macOS 无证书 / ad-hoc 签名包专用自更新引擎：
 * - 拉取 GitHub Releases `latest-mac.yml` 并校验当前架构的 `.zip` + `sha512`；
 * - Node 直接下载到本地（不经浏览器，不产生 `com.apple.quarantine`）；
 * - 安装时用 `ditto` 解压、清理隔离属性、补做干净的 ad-hoc 签名，并由脱离进程脚本原子替换重拉。
 */
export function createMacSelfUpdater(options: MacSelfUpdaterOptions): MacSelfUpdaterController {
  const owner = options.owner ?? DEFAULT_DESKTOP_RELEASE_OWNER
  const repo = options.repo ?? DEFAULT_DESKTOP_RELEASE_REPO
  const fetchFn = options.fetchImpl ?? fetch
  const manifestTimeoutMs = options.manifestTimeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS
  const manifestMaxRetries =
    options.manifestMaxRetries ?? (options.fetchImpl !== undefined && options.describeRoute === undefined ? 0 : DEFAULT_MANIFEST_MAX_RETRIES)
  const manifestRetryDelayMs = options.manifestRetryDelayMs ?? DEFAULT_MANIFEST_RETRY_DELAY_MS
  const downloadIdleTimeoutMs = options.downloadIdleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS
  const manifestMaxBytes = options.manifestMaxBytes ?? DEFAULT_MANIFEST_MAX_BYTES
  const maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAC_UPDATE_MAX_BYTES
  const trustedPublicKeys = options.trustedPublicKeys ?? []
  const runCmd =
    options.runCommand ??
    ((file: string, args: string[]) =>
      execFileAsync(file, args, { encoding: 'utf8', timeout: 120_000 }))
  const isWritableDir = options.isWritableDir ?? defaultIsWritableDir
  const updatesDir = join(options.userDataDir, 'pending-updates')

  let state: DesktopUpdateState = { status: 'idle' }
  let pending: { asset: MacReleaseAsset; zipPath: string } | null = null
  let inFlightCheck: Promise<DesktopUpdateState> | null = null
  let installing = false

  const updateState = (next: DesktopUpdateState): DesktopUpdateState => {
    state = next
    options.onStateChange(next)
    return next
  }

  const downloadAndVerify = async (asset: MacReleaseAsset): Promise<string> => {
    if (asset.size !== undefined && (asset.size <= 0 || asset.size > maxDownloadBytes)) {
      throw new Error(`更新包声明大小非法或超出上限（${String(asset.size)} bytes）`)
    }
    const versionDir = join(updatesDir, asset.version)
    mkdirSync(versionDir, { recursive: true, mode: 0o700 })
    const zipPath = join(versionDir, asset.fileName)

    // 已下载且校验通过时直接复用缓存。
    if (existsSync(zipPath)) {
      const cachedHash = await computeFileSha512Base64(zipPath).catch(() => '')
      if (sha512Matches(cachedHash, asset.sha512)) {
        return zipPath
      }
      rmSync(zipPath, { force: true })
    }

    const res = await fetchWithTimeout(
      fetchFn,
      asset.downloadUrl,
      {
        redirect: 'follow',
        headers: { 'user-agent': `Starhive-Desktop/${options.currentVersion}` },
      },
      downloadIdleTimeoutMs,
      '下载更新包',
    )
    if (!res.ok || res.body === null) {
      throw new Error(`下载更新包失败（HTTP ${String(res.status)}）`)
    }

    const effectiveMaxBytes =
      asset.size !== undefined && asset.size > 0
        ? Math.min(asset.size, maxDownloadBytes)
        : maxDownloadBytes
    const partPath = `${zipPath}.part.${process.pid}.${Date.now()}`
    let lastPercent = -1
    const downloadedBytes = await streamResponseToFile({
      res,
      partPath,
      maxBytes: effectiveMaxBytes,
      idleTimeoutMs: downloadIdleTimeoutMs,
      ...(asset.size !== undefined ? { progressTotalBytes: asset.size } : {}),
      ...(options.createWriter !== undefined ? { createWriter: options.createWriter } : {}),
      onProgress: (downloaded, total) => {
        if (total > 0) {
          const percent = Math.min(99, Math.round((downloaded / total) * 100))
          if (percent !== lastPercent) {
            lastPercent = percent
            updateState({ status: 'downloading', version: asset.version, progress: percent })
          }
        }
      },
    })

    const actualSha512 = await computeFileSha512Base64(partPath)
    if (!sha512Matches(actualSha512, asset.sha512)) {
      rmSync(partPath, { force: true })
      throw new Error('更新包 SHA-512 校验失败，已中止安装')
    }
    if (asset.size !== undefined && downloadedBytes !== asset.size) {
      rmSync(partPath, { force: true })
      throw new Error(
        `更新包下载字节数不匹配（期望 ${String(asset.size)}，实际 ${String(downloadedBytes)}），已中止安装`,
      )
    }
    renameSync(partPath, zipPath)
    return zipPath
  }

  const runCheck = async (): Promise<DesktopUpdateState> => {
    try {
      updateState({ status: 'checking' })
      const base = `https://github.com/${owner}/${repo}/releases/latest/download`
      const headers = { 'user-agent': `Starhive-Desktop/${options.currentVersion}` }
      const manifestUrl = `${base}/latest-mac.yml`
      const requireSig = trustedPublicKeys.length > 0

      const retryOpts = {
        maxRetries: manifestMaxRetries,
        retryDelayMs: manifestRetryDelayMs,
        ...(options.describeRoute !== undefined ? { describeRoute: options.describeRoute } : {}),
      }
      const manifestPromise = fetchWithTimeoutAndRetry(
        fetchFn,
        manifestUrl,
        { redirect: 'follow', headers },
        manifestTimeoutMs,
        '获取整包更新清单',
        retryOpts,
      )
      const sigPromise = requireSig
        ? fetchWithTimeoutAndRetry(
            fetchFn,
            `${base}/latest-mac.yml.sig`,
            { redirect: 'follow', headers },
            manifestTimeoutMs,
            '获取整包更新签名',
            retryOpts,
          )
        : null

      const [res, sigRes] = await Promise.all([manifestPromise, sigPromise])
      if (!res.ok) {
        return updateState({
          status: 'error',
          error: `获取更新清单失败（HTTP ${String(res.status)}）`,
        })
      }
      if (requireSig && (sigRes === null || !sigRes.ok)) {
        return updateState({
          status: 'error',
          error: `整包更新清单 Ed25519 签名缺失或获取失败（HTTP ${String(sigRes?.status ?? 0)}），已拒绝未验签更新`,
        })
      }

      const yamlBytes = await readBoundedResponseBytes(
        res,
        manifestMaxBytes,
        manifestTimeoutMs,
        '整包更新清单',
      )
      if (requireSig && sigRes !== null) {
        const sigBytes = await readBoundedResponseBytes(
          sigRes,
          manifestMaxBytes,
          manifestTimeoutMs,
          '整包更新签名',
        )
        const sigText = Buffer.from(sigBytes).toString('utf8').trim()
        const verified = verifyEd25519DetachedSignature(
          yamlBytes,
          sigText,
          trustedPublicKeys,
          '整包更新清单',
        )
        if (!verified.ok) {
          return updateState({ status: 'error', error: verified.error })
        }
      }

      const yamlText = Buffer.from(yamlBytes).toString('utf8')
      const asset = parseLatestMacYml(yamlText, options.arch, owner, repo)
      if (asset === null) {
        return updateState({ status: 'error', error: '解析 latest-mac.yml 失败，未找到当前架构安装包' })
      }
      const versionCmp = compareSemverStrict(asset.version, options.currentVersion)
      if (versionCmp === null) {
        return updateState({
          status: 'error',
          error: `整包更新版本号非法（remote=${asset.version}, current=${options.currentVersion}）`,
        })
      }
      if (versionCmp <= 0) {
        pending = null
        return updateState({ status: 'idle' })
      }

      updateState({ status: 'available', version: asset.version })
      updateState({ status: 'downloading', version: asset.version, progress: 0 })
      const zipPath = await downloadAndVerify(asset)
      pending = { asset, zipPath }
      return updateState({ status: 'downloaded', version: asset.version, progress: 100 })
    } catch (error) {
      return updateState({
        status: 'error',
        error: formatDesktopNetworkError(error, '检查整包更新', options.describeRoute?.()),
      })
    }
  }

  return {
    getState: () => state,
    async checkForUpdates(): Promise<DesktopUpdateState> {
      if (inFlightCheck !== null) return inFlightCheck
      if (state.status === 'downloaded' && pending !== null && existsSync(pending.zipPath)) {
        return updateState(state)
      }
      inFlightCheck = runCheck().finally(() => {
        inFlightCheck = null
      })
      return inFlightCheck
    },
    async installAndRestart(): Promise<void> {
      if (installing || state.status !== 'downloaded' || pending === null) return
      const targetAppPath = resolveMacAppBundlePath(options.execPath)
      if (targetAppPath === null) {
        updateState({ status: 'error', error: '无法定位当前 Starhive.app 安装目录' })
        return
      }
      if (
        targetAppPath.startsWith('/Volumes/') ||
        targetAppPath.includes('/AppTranslocation/')
      ) {
        updateState({
          status: 'error',
          error: '请先将 Starhive 拖入“应用程序（/Applications）”文件夹后再执行自动更新',
        })
        return
      }
      if (!isWritableDir(dirname(targetAppPath))) {
        updateState({
          status: 'error',
          error: `当前用户对 ${dirname(targetAppPath)} 没有写入权限，无法自动替换应用`,
        })
        return
      }

      installing = true
      const currentPending = pending
      const stageDir = join(updatesDir, `stage-${currentPending.asset.version}-${Date.now()}`)
      try {
        const verifiedHash = await computeFileSha512Base64(currentPending.zipPath)
        if (!sha512Matches(verifiedHash, currentPending.asset.sha512)) {
          rmSync(currentPending.zipPath, { force: true })
          pending = null
          throw new Error('已缓存更新包校验失效，请重新检查更新')
        }

        // 解压前双层预检：Node 中央目录符号链接/穿越检查 + unzip -Z1 条目路径检查。
        inspectZipArchiveSecurity(currentPending.zipPath)
        const listing = await runCmd('unzip', ['-Z1', currentPending.zipPath])
        validateZipEntryListing(listing.stdout)

        mkdirSync(stageDir, { recursive: true, mode: 0o700 })
        await runCmd('ditto', ['-xk', currentPending.zipPath, stageDir])
        const stagedAppPath = findStagedAppBundle(stageDir)
        if (stagedAppPath === null) {
          throw new Error('更新压缩包中未找到有效的 Starhive.app')
        }

        verifyExtractedAppSymlinks(stagedAppPath)
        const infoPlistPath = join(stagedAppPath, 'Contents', 'Info.plist')
        const bundleIdRes = await runCmd('plutil', [
          '-extract',
          'CFBundleIdentifier',
          'raw',
          '-o',
          '-',
          infoPlistPath,
        ])
        if (bundleIdRes.stdout.trim() !== EXPECTED_MAC_BUNDLE_ID) {
          throw new Error(
            `更新包 CFBundleIdentifier 不匹配（期望 ${EXPECTED_MAC_BUNDLE_ID}，实际 ${bundleIdRes.stdout.trim() || '空'}）`,
          )
        }

        await runCmd('xattr', ['-dr', 'com.apple.quarantine', stagedAppPath]).catch(() => undefined)
        const hasValidDevId =
          (await isDeveloperIdSignedMacApp(stagedAppPath, runCmd)) &&
          (await runCmd('codesign', ['--verify', '--deep', '--strict', stagedAppPath])
            .then(() => true)
            .catch(() => false))
        if (!hasValidDevId) {
          await runCmd('codesign', ['--force', '--deep', '--sign', '-', stagedAppPath])
        }

        const scriptPath = join(updatesDir, `apply-update-${process.pid}-${Date.now()}.sh`)
        const scriptContent = buildMacApplyUpdateScript({
          oldPid: process.pid,
          stagedAppPath,
          targetAppPath,
          stageDir,
          zipPath: currentPending.zipPath,
          scriptPath,
        })
        writeFileSync(scriptPath, scriptContent, { mode: 0o700 })

        await options.onBeforeInstall?.()

        if (options.spawnDetached !== undefined) {
          options.spawnDetached(scriptPath)
        } else {
          const child = spawn('/bin/sh', [scriptPath], {
            detached: true,
            stdio: 'ignore',
          })
          child.unref()
        }
        options.exitApp()
      } catch (error) {
        installing = false
        rmSync(stageDir, { recursive: true, force: true })
        updateState({
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
  }
}
