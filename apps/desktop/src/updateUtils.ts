import {
  createWriteStream,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'

export const DEFAULT_MANIFEST_MAX_BYTES = 1 * 1024 * 1024 // 1 MiB
export const DEFAULT_MANIFEST_TIMEOUT_MS = 25_000 // 25s
export const DEFAULT_MANIFEST_MAX_RETRIES = 2
export const DEFAULT_MANIFEST_RETRY_DELAY_MS = 800
export const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 45_000 // 45s
export const DEFAULT_MAC_UPDATE_MAX_BYTES = 512 * 1024 * 1024 // 512 MiB

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

/**
 * 严格 SemVer 2.0.0 正则（允许可选前导 `v`/`V`）：
 * - 拒绝 `1..0`、`01.2.3`、`1.2`、`1.2.3-` 等非法格式；
 * - 完整保留含多个 `-` 的预发布标识（如 `1.0.0-alpha-1.beta-2`）。
 */
const STRICT_SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/i

export function parseSemverStrict(raw: string): ParsedSemver | null {
  const trimmed = raw.trim()
  const match = STRICT_SEMVER_RE.exec(trimmed)
  if (match === null) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const pre = match[4] ?? ''
  return {
    major,
    minor,
    patch,
    prerelease: pre.length > 0 ? pre.split('.') : [],
  }
}

export function isValidSemver(raw: string): boolean {
  return parseSemverStrict(raw) !== null
}

/** 严格 SemVer 比较：任一版本非法返回 `null`（避免 fail-open）。 */
export function compareSemverStrict(a: string, b: string): number | null {
  const pa = parseSemverStrict(a)
  const pb = parseSemverStrict(b)
  if (pa === null || pb === null) return null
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

/** 兼容旧签名：比较两个 SemVer 版本（非法返回 0）。 */
export function compareSemver(a: string, b: string): number {
  return compareSemverStrict(a, b) ?? 0
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        onTimeout?.()
      } catch {
        // ignore abort error
      }
      rejectPromise(new Error(timeoutMessage))
    }, timeoutMs)
    timer.unref()

    promise.then(
      value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(value)
      },
      err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectPromise(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/** 带请求超时保护的 `fetch` 封装（兼容忽略 `AbortSignal` 的测试 mock）。 */
export async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string,
): Promise<Response> {
  const controller = new AbortController()
  const mergedInit: RequestInit = { ...init, signal: controller.signal }
  return raceWithTimeout(
    fetchFn(url, mergedInit),
    timeoutMs,
    `${label}请求超时（${String(timeoutMs)}ms）`,
    () => controller.abort(new Error(`${label} timed out`)),
  )
}

const RETRYABLE_HTTP_STATUS = new Set([502, 503, 504])

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolveSleep => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref()
  })
}

/** 将桌面端更新请求的网络/超时异常统一格式化为中文诊断文案，并附带当前实际出网方式。 */
export function formatDesktopNetworkError(
  error: unknown,
  label: string,
  routeDescription?: string,
): string {
  const raw = error instanceof Error ? error.message : String(error)
  if (raw.includes('当前为') || raw.includes('当前经') || raw.includes('回退')) {
    return raw
  }
  const route = routeDescription?.trim() || '直连'
  const directHint =
    route === '直连' ? '；若需经代理访问请在「版本与更新 → 配置」中填写出口代理' : ''

  const timeoutMatch = /请求超时（(\d+)ms）/.exec(raw)
  if (timeoutMatch?.[1] !== undefined) {
    return `${label}请求超时（${timeoutMatch[1]}ms，当前为${route}${directHint}）`
  }

  const lower = raw.toLowerCase()
  if (lower.includes('err_timed_out') || lower.includes('timed out') || lower.includes('timeout')) {
    return `${label}请求超时（当前为${route}${directHint}）`
  }
  if (lower.includes('err_proxy_connection_failed') || lower.includes('proxy')) {
    return `${label}代理连接失败（当前经${route}，请检查出口代理状态）`
  }
  if (lower.includes('err_name_not_resolved') || lower.includes('enotfound')) {
    return `${label} DNS 解析失败（当前为${route}${directHint}）`
  }
  if (lower.includes('err_connection_refused') || lower.includes('econnrefused')) {
    return `${label}连接被拒绝（当前为${route}）`
  }
  if (
    lower.includes('err_connection_reset') ||
    lower.includes('err_connection_closed') ||
    lower.includes('econnreset')
  ) {
    return `${label}连接被中断（当前为${route}${directHint}）`
  }
  if (lower.includes('err_internet_disconnected') || lower.includes('err_network_changed')) {
    return `${label}网络未连接或网络已切换（当前为${route}）`
  }
  if (lower.includes('err_cert') || lower.includes('certificate')) {
    return `${label} TLS 证书校验失败（当前为${route}）`
  }
  if (lower.includes('fetch failed') || lower.includes('net::err_')) {
    return `${label}网络请求失败（当前为${route}${directHint}）：${raw}`
  }
  return raw
}

export interface FetchWithRetryOptions {
  maxRetries?: number
  retryDelayMs?: number
  describeRoute?: () => string
}

/**
 * 面向幂等清单/签名 GET 请求的超时 + 短退避重试封装：
 * - 仅在超时、瞬态网络异常或 502/503/504 时重试；
 * - 404 / 401 / 403 等确定性状态立即返回，不重试；
 * - 最终异常统一格式化为带当前出网方式的中文诊断信息。
 */
export async function fetchWithTimeoutAndRetry(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string,
  options: FetchWithRetryOptions = {},
): Promise<Response> {
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? DEFAULT_MANIFEST_MAX_RETRIES))
  const retryDelayMs = Math.max(
    10,
    Math.trunc(options.retryDelayMs ?? DEFAULT_MANIFEST_RETRY_DELAY_MS),
  )
  let attempt = 0

  for (;;) {
    try {
      const res = await fetchWithTimeout(fetchFn, url, init, timeoutMs, label)
      if (attempt < maxRetries && RETRYABLE_HTTP_STATUS.has(res.status)) {
        await res.body?.cancel().catch(() => undefined)
        attempt += 1
        await sleepMs(retryDelayMs * 2 ** (attempt - 1))
        continue
      }
      return res
    } catch (error) {
      if (attempt < maxRetries) {
        attempt += 1
        await sleepMs(retryDelayMs * 2 ** (attempt - 1))
        continue
      }
      const route = options.describeRoute?.()
      throw new Error(formatDesktopNetworkError(error, label, route))
    }
  }
}

/** 有界限、带空闲超时的响应体读取（用于清单与签名文件，防止超大响应 OOM）。 */
export async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
  idleTimeoutMs: number,
  label: string,
): Promise<Uint8Array> {
  const contentLengthHeader = res.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(`${label}大小超出上限（${String(declared)} > ${String(maxBytes)} bytes）`)
    }
  }

  if (res.body === null) {
    const ab = await raceWithTimeout(
      res.arrayBuffer(),
      idleTimeoutMs,
      `读取${label}超时（${String(idleTimeoutMs)}ms）`,
    )
    if (ab.byteLength > maxBytes) {
      throw new Error(`${label}大小超出上限（${String(ab.byteLength)} > ${String(maxBytes)} bytes）`)
    }
    return new Uint8Array(ab)
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await raceWithTimeout(
        reader.read(),
        idleTimeoutMs,
        `读取${label}空闲超时（${String(idleTimeoutMs)}ms）`,
        () => {
          void reader.cancel().catch(() => undefined)
        },
      )
      if (chunk.done) break
      const val = chunk.value
      total += val.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`${label}大小超出上限（超过 ${String(maxBytes)} bytes）`)
      }
      chunks.push(val)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

export interface StreamDownloadOptions {
  res: Response
  partPath: string
  maxBytes: number
  idleTimeoutMs: number
  progressTotalBytes?: number
  onProgress?: (downloadedBytes: number, totalBytes: number) => void
  /** 测试可注入自定义 WriteStream 工厂以验证磁盘异步错误（如 ENOSPC）。 */
  createWriter?: (filePath: string) => ReturnType<typeof createWriteStream>
}

/**
 * 安全流式落盘下载：
 * - 实时校验累计写入字节 `<= maxBytes`（先验 `Content-Length` + 逐块累加）；
 * - 每次读取施加空闲超时，避免网络半开永久挂起 `inFlightCheck`；
 * - 构造 `WriteStream` 后立刻挂载持久 `error` 监听器并贯通异常与清理，彻底防止未捕获异步错误崩进程。
 */
export async function streamResponseToFile(options: StreamDownloadOptions): Promise<number> {
  const { res, partPath, maxBytes, idleTimeoutMs } = options
  if (res.body === null) {
    throw new Error('更新下载响应体为空')
  }

  const contentLengthHeader = res.headers.get('content-length')
  const headerLength = contentLengthHeader !== null ? Number(contentLengthHeader) : NaN
  if (Number.isFinite(headerLength) && headerLength > maxBytes) {
    await res.body.cancel().catch(() => undefined)
    throw new Error(`更新包大小超出上限（${String(headerLength)} > ${String(maxBytes)} bytes）`)
  }

  const totalForProgress =
    options.progressTotalBytes !== undefined && options.progressTotalBytes > 0
      ? options.progressTotalBytes
      : Number.isFinite(headerLength) && headerLength > 0
        ? headerLength
        : 0

  const writer = (options.createWriter ?? (p => createWriteStream(p, { mode: 0o600 })))(partPath)
  let writeError: Error | null = null
  let rejectPendingWrite: ((err: Error) => void) | null = null

  // 持久错误监听器：贯穿整个流生命周期与 destroy() 阶段，绝不出现 unhandled 'error' event。
  writer.on('error', (err: Error) => {
    writeError = err
    if (rejectPendingWrite !== null) {
      const rej = rejectPendingWrite
      rejectPendingWrite = null
      rej(err)
    }
  })

  const reader = res.body.getReader()
  let downloadedBytes = 0

  try {
    for (;;) {
      if (writeError !== null) throw writeError
      const chunk = await raceWithTimeout(
        reader.read(),
        idleTimeoutMs,
        `下载更新包空闲超时（${String(idleTimeoutMs)}ms）`,
        () => {
          void reader.cancel().catch(() => undefined)
        },
      )
      if (chunk.done) break
      if (writeError !== null) throw writeError

      const buf = Buffer.from(chunk.value)
      downloadedBytes += buf.byteLength
      if (downloadedBytes > maxBytes) {
        throw new Error(`更新包下载字节数超出上限（${String(downloadedBytes)} > ${String(maxBytes)} bytes）`)
      }

      if (!writer.write(buf)) {
        if (writeError !== null) throw writeError
        await new Promise<void>((resolveDrain, rejectDrain) => {
          const onDrain = (): void => {
            rejectPendingWrite = null
            resolveDrain()
          }
          rejectPendingWrite = (err: Error) => {
            writer.off('drain', onDrain)
            rejectDrain(err)
          }
          writer.once('drain', onDrain)
        })
      }

      options.onProgress?.(downloadedBytes, totalForProgress)
    }

    if (writeError !== null) throw writeError
    await new Promise<void>((resolveEnd, rejectEnd) => {
      const onFinish = (): void => {
        rejectPendingWrite = null
        resolveEnd()
      }
      rejectPendingWrite = (err: Error) => {
        writer.off('finish', onFinish)
        rejectEnd(err)
      }
      writer.once('finish', onFinish)
      writer.end()
    })
    if (writeError !== null) throw writeError
    return downloadedBytes
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    writer.destroy()
    try {
      rmSync(partPath, { force: true })
    } catch {
      // ignore cleanup error
    }
    throw error
  }
}

/** 校验 ZIP 条目路径合法性：拒绝绝对路径、`..` 遍历、反斜杠与 NUL。 */
export function isSafeZipEntryPath(rawPath: string): boolean {
  if (rawPath.length === 0) return false
  if (rawPath.includes('\0') || rawPath.includes('\\')) return false
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) return false
  const stripped = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
  if (stripped.length === 0) return false
  const segments = stripped.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '..') return false
  }
  return true
}

/**
 * 校验 `unzip -Z1` 输出的所有 ZIP 条目路径（在调用 `ditto -xk` 之前拦截路径穿越）。
 */
export function validateZipEntryListing(listingStdout: string): void {
  const lines = listingStdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0)
  for (const entryPath of lines) {
    if (!isSafeZipEntryPath(entryPath)) {
      throw new Error(`更新压缩包包含非法路径条目：${entryPath}`)
    }
  }
}

function findZipEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.byteLength - 65_557)
  for (let pos = buf.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20)
      if (pos + 22 + commentLen === buf.byteLength) return pos
    }
  }
  return -1
}

function readZipSymlinkTarget(buf: Buffer, localHeaderOffset: number, compSize: number, method: number): string {
  if (localHeaderOffset + 30 > buf.byteLength || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
    throw new Error('更新压缩包符号链接条目头部损坏')
  }
  const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
  const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
  const dataEnd = dataStart + compSize
  if (dataEnd > buf.byteLength) {
    throw new Error('更新压缩包符号链接条目数据截断')
  }
  const raw = buf.subarray(dataStart, dataEnd)
  const payload = method === 0 ? raw : method === 8 ? inflateRawSync(raw, { maxOutputLength: 4096 }) : null
  if (payload === null) {
    throw new Error(`更新压缩包符号链接使用了不支持的压缩方式：${String(method)}`)
  }
  return payload.toString('utf8')
}

function assertSafeSymlinkTarget(entryPath: string, target: string): void {
  if (target.length === 0 || target.includes('\0') || target.startsWith('/') || target.includes('\\')) {
    throw new Error(`更新压缩包包含危险绝对符号链接：${entryPath} -> ${target}`)
  }
  const normalizedEntry = entryPath.replace(/\/+$/, '')
  const entryDir = posix.dirname(normalizedEntry)
  const resolved = posix.normalize(entryDir === '.' ? target : `${entryDir}/${target}`)
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
    throw new Error(`更新压缩包符号链接越界：${entryPath} -> ${target}`)
  }
  // 禁止顶层（`.app` 外部或 `.app` 本身）作为符号链接。
  const topSegment = normalizedEntry.split('/')[0] ?? ''
  if (!topSegment.endsWith('.app') || !normalizedEntry.includes('/')) {
    throw new Error(`更新压缩包包含可疑顶层符号链接：${entryPath}`)
  }
  const resolvedTop = resolved.split('/')[0] ?? ''
  if (resolvedTop !== topSegment) {
    throw new Error(`更新压缩包符号链接逃逸 .app 目录：${entryPath} -> ${target}`)
  }
}

/**
 * Node 侧 ZIP 中央目录预检（仅当文件为真实 ZIP 归档时生效）：
 * - 在 `ditto -xk` 解压之前拒绝路径穿越、绝对路径、越界/绝对符号链接及经由符号链接写入的条目。
 */
export function inspectZipArchiveSecurity(zipPath: string): void {
  const buf = readFileSync(zipPath)
  if (buf.byteLength < 22 || buf.readUInt32LE(0) !== 0x04034b50) {
    return
  }
  const eocdOffset = findZipEocdOffset(buf)
  if (eocdOffset === -1) return

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (cdOffset + cdSize > buf.byteLength) {
    throw new Error('更新压缩包中央目录越界')
  }

  const symlinkPaths = new Set<string>()
  const allEntries: string[] = []
  let cursor = cdOffset
  for (let i = 0; i < totalEntries && cursor < cdOffset + cdSize; i += 1) {
    if (cursor + 46 > buf.byteLength || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('更新压缩包中央目录签名非法')
    }
    const method = buf.readUInt16LE(cursor + 10)
    const compSize = buf.readUInt32LE(cursor + 20)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const extAttr = buf.readUInt32LE(cursor + 38)
    const localOffset = buf.readUInt32LE(cursor + 42)
    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > buf.byteLength) {
      throw new Error('更新压缩包文件名越界')
    }
    const entryPath = buf.subarray(nameStart, nameEnd).toString('utf8')
    if (!isSafeZipEntryPath(entryPath)) {
      throw new Error(`更新压缩包包含非法路径条目：${entryPath}`)
    }
    allEntries.push(entryPath)

    const unixMode = (extAttr >>> 16) & 0o170000
    if (unixMode === 0o120000) {
      const target = readZipSymlinkTarget(buf, localOffset, compSize, method)
      assertSafeSymlinkTarget(entryPath, target)
      symlinkPaths.add(entryPath.replace(/\/+$/, ''))
    }
    cursor = nameEnd + extraLen + commentLen
  }

  // 拒绝任意后续条目穿透先前声明的符号链接路径。
  if (symlinkPaths.size > 0) {
    for (const entry of allEntries) {
      const normalized = entry.replace(/\/+$/, '')
      const parts = normalized.split('/')
      let prefix = ''
      for (let i = 0; i < parts.length - 1; i += 1) {
        prefix = prefix.length === 0 ? parts[i]! : `${prefix}/${parts[i]!}`
        if (symlinkPaths.has(prefix)) {
          throw new Error(`更新压缩包存在经由符号链接写入的危险条目：${entry}`)
        }
      }
    }
  }
}

/** 解压后递归校验 `.app` 内所有符号链接均严格指向目标 `.app` 内部且无绝对路径逃逸。 */
export function verifyExtractedAppSymlinks(stagedAppPath: string): void {
  const realAppRoot = realpathSync(stagedAppPath)
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const fullPath = join(dir, name)
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(fullPath)
        if (linkTarget.startsWith('/') || linkTarget.includes('\0')) {
          throw new Error(`解压后的应用包含绝对符号链接：${fullPath} -> ${linkTarget}`)
        }
        const resolvedTarget = resolve(dirname(fullPath), linkTarget)
        if (resolvedTarget !== realAppRoot && !resolvedTarget.startsWith(`${realAppRoot}${sep}`)) {
          throw new Error(`解压后的应用包含越界符号链接：${fullPath} -> ${linkTarget}`)
        }
        continue
      }
      if (st.isDirectory()) {
        walk(fullPath)
      }
    }
  }
  walk(realAppRoot)
}
