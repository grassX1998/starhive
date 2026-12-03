import { execFile, spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  accessSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { DesktopUpdateState } from './types.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_DESKTOP_RELEASE_OWNER = 'grassX1998'
export const DEFAULT_DESKTOP_RELEASE_REPO = 'starhive'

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
  onStateChange: (state: DesktopUpdateState) => void
  onBeforeInstall?: () => Promise<void> | void
  exitApp: () => void
  /** 测试可注入自定义 fetch / 命令执行器。 */
  fetchImpl?: typeof fetch
  runCommand?: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>
  spawnDetached?: (scriptPath: string) => void
  isWritableDir?: (dirPath: string) => boolean
}

export interface MacSelfUpdaterController {
  getState(): DesktopUpdateState
  checkForUpdates(): Promise<DesktopUpdateState>
  installAndRestart(): Promise<void>
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const [core = '', pre = ''] = cleaned.split('-', 2)
  const parts = core.split('.')
  if (parts.length !== 3) return null
  const major = Number(parts[0])
  const minor = Number(parts[1])
  const patch = Number(parts[2])
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null
  }
  return {
    major,
    minor,
    patch,
    prerelease: pre.length > 0 ? pre.split('.') : [],
  }
}

/** 比较两个 SemVer 版本：`a > b` 返回正数，`a === b` 返回 0，`a < b` 返回负数。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === null || pb === null) return 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ai = pa.prerelease[i]
    const bi = pb.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    const an = /^\d+$/.test(ai) ? Number(ai) : null
    const bn = /^\d+$/.test(bi) ? Number(bi) : null
    if (an !== null && bn !== null) return an - bn
    if (an !== null) return -1
    if (bn !== null) return 1
    return ai < bi ? -1 : 1
  }
  return 0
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

  if (version.length === 0 || parseSemver(version) === null) return null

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

    const res = await fetchFn(asset.downloadUrl, {
      redirect: 'follow',
      headers: { 'user-agent': `Starhive-Desktop/${options.currentVersion}` },
    })
    if (!res.ok || res.body === null) {
      throw new Error(`下载更新包失败（HTTP ${String(res.status)}）`)
    }

    const totalBytes = Number(res.headers.get('content-length') ?? asset.size ?? 0)
    const partPath = `${zipPath}.part.${process.pid}.${Date.now()}`
    const writer = createWriteStream(partPath, { mode: 0o600 })
    const reader = res.body.getReader()
    let downloadedBytes = 0
    let lastPercent = -1

    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        const buf = Buffer.from(chunk.value)
        downloadedBytes += buf.byteLength
        if (!writer.write(buf)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            writer.once('drain', resolveDrain)
            writer.once('error', rejectDrain)
          })
        }
        if (totalBytes > 0) {
          const percent = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
          if (percent !== lastPercent) {
            lastPercent = percent
            updateState({ status: 'downloading', version: asset.version, progress: percent })
          }
        }
      }
      await new Promise<void>((resolveEnd, rejectEnd) => {
        writer.once('error', rejectEnd)
        writer.end(() => resolveEnd())
      })
    } catch (error) {
      writer.destroy()
      rmSync(partPath, { force: true })
      throw error
    }

    const actualSha512 = await computeFileSha512Base64(partPath)
    if (!sha512Matches(actualSha512, asset.sha512)) {
      rmSync(partPath, { force: true })
      throw new Error('更新包 SHA-512 校验失败，已中止安装')
    }
    renameSync(partPath, zipPath)
    return zipPath
  }

  const runCheck = async (): Promise<DesktopUpdateState> => {
    try {
      updateState({ status: 'checking' })
      const manifestUrl = `https://github.com/${owner}/${repo}/releases/latest/download/latest-mac.yml`
      const res = await fetchFn(manifestUrl, {
        redirect: 'follow',
        headers: { 'user-agent': `Starhive-Desktop/${options.currentVersion}` },
      })
      if (!res.ok) {
        return updateState({
          status: 'error',
          error: `获取更新清单失败（HTTP ${String(res.status)}）`,
        })
      }
      const yamlText = await res.text()
      const asset = parseLatestMacYml(yamlText, options.arch, owner, repo)
      if (asset === null) {
        return updateState({ status: 'error', error: '解析 latest-mac.yml 失败，未找到当前架构安装包' })
      }
      if (compareSemver(asset.version, options.currentVersion) <= 0) {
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
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    getState: () => state,
    async checkForUpdates(): Promise<DesktopUpdateState> {
      if (inFlightCheck !== null) return inFlightCheck
      if (state.status === 'downloaded' && pending !== null && existsSync(pending.zipPath)) {
        return state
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

        mkdirSync(stageDir, { recursive: true, mode: 0o700 })
        await runCmd('ditto', ['-xk', currentPending.zipPath, stageDir])
        const stagedAppPath = findStagedAppBundle(stageDir)
        if (stagedAppPath === null) {
          throw new Error('更新压缩包中未找到有效的 Starhive.app')
        }

        await runCmd('xattr', ['-dr', 'com.apple.quarantine', stagedAppPath]).catch(() => undefined)
        await runCmd('codesign', ['--force', '--deep', '--sign', '-', stagedAppPath])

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
