import { unlinkSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'

import { getCurrentRef, readTxn, sameRelease, txnPath } from '@starhive/launcher/txn'

import type { Logger } from './log.js'
import { stripAuthHeaders } from './releases/httpClient.js'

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

/** 供注入自定义 `fetchImpl` 时执行的带跨源剥离 Authorization 重定向的直连下载辅助函数。 */
export async function downloadDirectWithFetchImpl(input: {
  fetchImpl: typeof fetch
  url: string
  dest: string
  headers: Record<string, string>
  timeoutMs: number
  maxBytes: number
}): Promise<void> {
  let currentUrl = input.url
  let currentHeaders = { ...input.headers }
  let response: Response | undefined
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const res = await input.fetchImpl(currentUrl, {
      headers: currentHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(input.timeoutMs),
    })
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
  const body = Buffer.from(await response.arrayBuffer())
  if (body.byteLength > input.maxBytes) {
    throw new Error(`artifact too large: ${body.byteLength} bytes`)
  }
  await writeFile(input.dest, body, { mode: 0o600 })
}
