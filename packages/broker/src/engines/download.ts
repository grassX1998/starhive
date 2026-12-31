import { createHash, timingSafeEqual } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'

import { isAllowedEngineTarballUrl, type EngineLockEntry, type EngineName } from '@starhive/protocol'

import { isNoProxyMatch, readEnvValue } from '../shared/httpProxy.js'
import { openOutboundHttpStream } from '../shared/outboundHttp.js'
import type { DecodedIntegrity } from './installerFs.js'

const MAX_REDIRECTS = 5
const MIN_DOWNLOAD_LIMIT = 64 * 1024 * 1024

const ALLOWED_REDIRECT_HOSTS = new Set([
  'registry.npmjs.org',
  'storage.googleapis.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])

export interface EngineDownloadOptions {
  engine: EngineName
  entry: EngineLockEntry
  destPath: string
  expectedIntegrity: DecodedIntegrity
  downloadTimeoutMs: number
  maxDownloadFactor: number
  allowTestUrls: boolean
  proxyEnv: Readonly<Record<string, string | undefined>>
  onProgress: (ratio: number) => void
  createError: (code: 'BAD_REQUEST' | 'CONFLICT' | 'INTERNAL', message: string) => Error
  signal?: AbortSignal
}

function resolveDownloadProxy(
  targetUrl: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const parsed = new URL(targetUrl)
  const noProxy = readEnvValue(env, 'no_proxy', 'NO_PROXY')
  if (isNoProxyMatch(parsed.hostname, noProxy)) return undefined
  if (parsed.protocol === 'https:') {
    return readEnvValue(
      env,
      'https_proxy',
      'HTTPS_PROXY',
      'all_proxy',
      'ALL_PROXY',
      'http_proxy',
      'HTTP_PROXY',
    )
  }
  return readEnvValue(env, 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY')
}

/**
 * 流式下载引擎归档或单文件二进制，边下边算 sha512/sha256 并校验 integrity；
 * 统一委托 `openOutboundHttpStream`，支持 HTTP(S) CONNECT / SOCKS5(h) 代理、
 * 官方域名白名单内的受控重定向与 AbortSignal 中止。
 */
export async function downloadEngineTarball(options: EngineDownloadOptions): Promise<void> {
  const { engine, entry, destPath, expectedIntegrity, downloadTimeoutMs, maxDownloadFactor, allowTestUrls } =
    options
  const initialUrl = new URL(entry.tarballUrl)
  if (!allowTestUrls) {
    if (initialUrl.protocol !== 'https:') {
      throw options.createError('BAD_REQUEST', `engine download URL must be https: ${entry.tarballUrl}`)
    }
    if (!isAllowedEngineTarballUrl(engine, entry.tarballUrl)) {
      throw options.createError('BAD_REQUEST', `disallowed tarballUrl for ${engine}`)
    }
  }

  const maxBytes = Math.max(Math.ceil(entry.unpackedSize * maxDownloadFactor), MIN_DOWNLOAD_LIMIT)
  const handle = await openOutboundHttpStream({
    method: 'GET',
    url: entry.tarballUrl,
    headers: { 'User-Agent': 'starhive-broker' },
    resolveProxyForUrl: url => resolveDownloadProxy(url, options.proxyEnv),
    ...(downloadTimeoutMs > 0
      ? { timeoutMs: downloadTimeoutMs, idleTimeoutMs: downloadTimeoutMs }
      : {}),
    redirect: 'follow',
    maxRedirects: MAX_REDIRECTS,
    validateRedirectUrl: nextUrl => {
      if (allowTestUrls) return
      if (nextUrl.protocol !== 'https:') {
        throw options.createError(
          'BAD_REQUEST',
          `engine download URL must be https: ${nextUrl.toString()}`,
        )
      }
      if (!ALLOWED_REDIRECT_HOSTS.has(nextUrl.hostname)) {
        throw options.createError('INTERNAL', `disallowed redirect host ${nextUrl.hostname}`)
      }
    },
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  })

  if (handle.status !== 200) {
    handle.dispose()
    throw options.createError('INTERNAL', `download failed with HTTP ${handle.status}`)
  }

  const totalHeader = Number(handle.headers['content-length'] ?? 0)
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : entry.unpackedSize
  if (totalHeader > maxBytes) {
    handle.dispose()
    throw options.createError('INTERNAL', `download size ${totalHeader} exceeds limit ${maxBytes}`)
  }

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const hash = createHash(expectedIntegrity.algorithm)
      const fileStream = createWriteStream(destPath, { mode: 0o600 })
      const response = handle.stream
      let settled = false
      let received = 0
      let lastReportAt = 0

      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        fileStream.destroy()
        handle.dispose()
        rejectPromise(err)
      }

      response.on('data', (chunk: Buffer) => {
        if (settled) return
        received += chunk.byteLength
        if (received > maxBytes) {
          fail(options.createError('INTERNAL', `download exceeded limit ${maxBytes} bytes`))
          return
        }
        hash.update(chunk)
        if (!fileStream.write(chunk)) {
          response.pause()
          fileStream.once('drain', () => response.resume())
        }
        const now = Date.now()
        if (now - lastReportAt >= 200 && total > 0) {
          lastReportAt = now
          options.onProgress(Math.min(0.9, received / total))
        }
      })

      response.on('end', () => {
        if (settled) return
        const actual = hash.digest()
        if (
          actual.length !== expectedIntegrity.digest.length ||
          !timingSafeEqual(actual, expectedIntegrity.digest)
        ) {
          fail(options.createError('INTERNAL', `engine integrity mismatch for ${engine} ${entry.version}`))
          return
        }
        fileStream.end(() => {
          if (settled) return
          settled = true
          resolvePromise()
        })
      })

      response.on('error', error => fail(error instanceof Error ? error : new Error(String(error))))
      response.on('close', () => {
        if (!settled && !response.complete) {
          fail(new Error('download response stream closed prematurely'))
        }
      })
      fileStream.on('error', error => fail(error instanceof Error ? error : new Error(String(error))))
    })
  } catch (err) {
    await rm(destPath, { force: true }).catch(() => undefined)
    throw err
  } finally {
    handle.dispose()
  }
}
