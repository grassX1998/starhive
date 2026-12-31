import { unlinkSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'

import { getCurrentRef, notifyExiting, readTxn, sameRelease, txnPath } from '@starhive/launcher/txn'

import type { Logger } from './log.js'
import { redactProxyPassword, redactSecretText, stripAuthHeaders } from './releases/httpClient.js'

/** 陈旧 `prepared` 更新事务默认自愈回收阈值（15 分钟）。 */
export const DEFAULT_STALE_PREPARED_TXN_MS = 15 * 60_000

export function parseCurrentLaunchGen(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.STARHIVE_LAUNCH_GEN?.trim()
  if (raw === undefined || raw === '' || !/^\d+$/.test(raw)) return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * 回收陈旧的 `prepared` 更新事务文件（`<root>/state/update-txn.json`）：
 * - 严格只处理 `phase === 'prepared'`，绝不触碰 `switched` / `confirming` / `rolling_back`；
 * - 若 `<root>/current` 已指向 `txn.to`，说明已发生切换，保留事务由 launcher 正常确认；
 * - 满足以下任一条件时判定为历史进程异常残留并自动清理：
 *   1) 当前进程持有有效 `STARHIVE_LAUNCH_GEN` 且 `txn.gen < currentLaunchGen`；
 *   2) `txn.updatedAt ?? txn.startedAt` 距今已超过 `staleMs`（或时间戳不可解析）。
 */
export function reclaimStalePreparedTxn(options: {
  root: string
  staleMs: number
  currentLaunchGen?: number
  nowMs?: number
  logger: Logger
}): boolean {
  try {
    const txn = readTxn(options.root)
    if (txn === null || txn.phase !== 'prepared') return false
    const currentRef = getCurrentRef(options.root)
    if (txn.to !== null && currentRef !== null && sameRelease(options.root, currentRef, txn.to)) {
      return false
    }
    const nowMs = options.nowMs ?? Date.now()
    const ts = Date.parse(txn.updatedAt ?? txn.startedAt)
    const isOlderGen =
      options.currentLaunchGen !== undefined &&
      Number.isSafeInteger(txn.gen) &&
      txn.gen < options.currentLaunchGen
    const isExpired = !Number.isFinite(ts) || nowMs - ts >= Math.max(0, options.staleMs)
    if (!isOlderGen && !isExpired) return false

    unlinkSync(txnPath(options.root))
    const reason = isOlderGen
      ? `gen ${txn.gen} < current launch gen ${options.currentLaunchGen}`
      : `age ${Math.round(Math.max(0, nowMs - (Number.isFinite(ts) ? ts : nowMs)) / 1000)}s >= ${Math.round(options.staleMs / 1000)}s`
    options.logger.warn(
      `reclaimed stale prepared update txn ${txn.txnId} (${reason}); update lock recovered`,
    )
    return true
  } catch (error) {
    options.logger.warn(
      `failed to check/reclaim stale prepared txn: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}

export function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(signal.reason !== undefined ? String(signal.reason) : 'operation aborted')
}

export function composeAbortSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal !== undefined ? AbortSignal.any([timeout, signal]) : timeout
}

/** 为可能忽略 AbortSignal 的外部 Promise 提供中止兜底，防止看门狗超时后协程泄漏。 */
export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(abortReasonError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReasonError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReasonError(signal))
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReasonError(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 供注入自定义 `fetchImpl` 时执行的带跨源剥离 Authorization 重定向的直连下载辅助函数。 */
export async function downloadDirectWithFetchImpl(input: {
  fetchImpl: typeof fetch
  url: string
  dest: string
  headers: Record<string, string>
  timeoutMs: number
  maxBytes: number
  signal?: AbortSignal
}): Promise<void> {
  let currentUrl = input.url
  let currentHeaders = { ...input.headers }
  let response: Response | undefined
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    input.signal?.throwIfAborted()
    const res = await raceWithAbort(
      input.fetchImpl(currentUrl, {
        headers: currentHeaders,
        redirect: 'manual',
        signal: composeAbortSignal(input.timeoutMs, input.signal),
      }),
      input.signal,
    )
    const loc = res.headers.get('location')
    if (
      loc !== null &&
      (res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308)
    ) {
      if (redirects >= 5) {
        throw new Error(`too many redirects while fetching ${input.url}`)
      }
      const prevOrigin = new URL(currentUrl).origin
      const nextUrl = new URL(loc, currentUrl).toString()
      if (new URL(nextUrl).origin !== prevOrigin) {
        currentHeaders = stripAuthHeaders(currentHeaders)
      }
      currentUrl = nextUrl
      continue
    }
    response = res
    break
  }
  if (response === undefined) {
    throw new Error(`redirect loop while fetching ${input.url}`)
  }
  if (!response.ok) {
    throw new Error(`GET ${input.url} returned HTTP ${response.status}`)
  }
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10)
  if (Number.isSafeInteger(declared) && declared > input.maxBytes) {
    throw new Error(`artifact too large: ${declared} bytes`)
  }
  const body = Buffer.from(await raceWithAbort(response.arrayBuffer(), input.signal))
  if (body.byteLength > input.maxBytes) {
    throw new Error(`artifact too large: ${body.byteLength} bytes`)
  }
  input.signal?.throwIfAborted()
  await writeFile(input.dest, body, { mode: 0o600 })
}

/** 供注入自定义 `fetchImpl` 时执行的 gateway 制品下载辅助函数。 */
export async function downloadGatewayWithFetchImpl(input: {
  fetchImpl: typeof fetch
  url: string
  dest: string
  headers: Record<string, string>
  timeoutMs: number
  maxBytes: number
  signal?: AbortSignal
}): Promise<void> {
  const response = await raceWithAbort(
    input.fetchImpl(input.url, {
      headers: input.headers,
      redirect: 'follow',
      signal: composeAbortSignal(input.timeoutMs, input.signal),
    }),
    input.signal,
  )
  if (!response.ok) throw new Error(`GET ${input.url} returned HTTP ${response.status}`)
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10)
  if (Number.isSafeInteger(declared) && declared > input.maxBytes) {
    throw new Error(`artifact too large: ${declared} bytes`)
  }
  const body = Buffer.from(await raceWithAbort(response.arrayBuffer(), input.signal))
  if (body.byteLength > input.maxBytes) {
    throw new Error(`artifact too large: ${body.byteLength} bytes`)
  }
  input.signal?.throwIfAborted()
  await writeFile(input.dest, body, { mode: 0o600 })
}

export function redactDirectDownloadError(
  message: string,
  input: { token?: string; proxyUrl?: string; fallbackProxyUrls?: readonly string[] },
): string {
  return redactSecretText(message, [
    input.token,
    redactProxyPassword(input.proxyUrl),
    ...(input.fallbackProxyUrls?.map(u => redactProxyPassword(u)) ?? []),
    ...(['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'] as const).map(
      k => redactProxyPassword(process.env[k]),
    ),
  ])
}

/** 退出前清理阶段（cleanupDownloads / beforeExit）的默认硬超时上限（3 秒）。 */
export const DEFAULT_EXIT_CLEANUP_TIMEOUT_MS = 3_000

/**
 * 经 launcher IPC 发送 `{ type: 'exiting', gen, code, txnId? }`，
 * 让常驻 launcher 立即 arm 退出超时强杀看门狗；未托管或 IPC 断开时静默返回 false。
 */
export function notifyLauncherExiting(
  code: number,
  txnId?: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const gen = parseCurrentLaunchGen(env)
  if (gen === undefined) return false
  return notifyExiting(gen, code, txnId)
}

/**
 * 为退出前清理钩子（如 `cleanupDownloads` / `beforeExit`）提供有界超时与 warn 告警，
 * 防止句柄/磁盘挂起阻塞 `exit(75)` 或 `exit(1)`；未超时返回 true，超时返回 false。
 */
export async function runBoundedCleanup(
  label: string,
  fn: () => Promise<void>,
  timeoutMs: number,
  logger: Logger,
): Promise<boolean> {
  let timedOut = false
  let timer: NodeJS.Timeout | undefined
  const work = Promise.resolve()
    .then(fn)
    .catch(error => {
      logger.warn(`${label} failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      timedOut = true
      logger.warn(`${label} timed out after ${timeoutMs}ms; continuing exit`)
      resolve()
    }, Math.max(0, timeoutMs))
    timer.unref?.()
  })
  try {
    await Promise.race([work, timeout])
    return !timedOut
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
