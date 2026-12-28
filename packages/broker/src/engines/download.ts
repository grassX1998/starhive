import { createHash, timingSafeEqual } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'

import { isAllowedEngineTarballUrl, type EngineLockEntry, type EngineName } from '@starhive/protocol'

import { isNoProxyMatch } from '../shared/httpProxy.js'
import type { DecodedIntegrity } from './installerFs.js'

const MAX_REDIRECTS = 5
const MIN_DOWNLOAD_LIMIT = 64 * 1024 * 1024

const ALLOWED_REDIRECT_HOSTS = new Set([
  'registry.npmjs.org',
  'storage.googleapis.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'get.omo.dev',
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
}

function readEnvProxy(
  env: Readonly<Record<string, string | undefined>>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const val = env[name]?.trim()
    if (val !== undefined && val.length > 0) return val
  }
  return undefined
}

function resolveDownloadProxy(
  targetUrl: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const parsed = new URL(targetUrl)
  const noProxy = readEnvProxy(env, 'no_proxy', 'NO_PROXY')
  if (isNoProxyMatch(parsed.hostname, noProxy)) return undefined
  if (parsed.protocol === 'https:') {
    return readEnvProxy(env, 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'http_proxy', 'HTTP_PROXY')
  }
  return readEnvProxy(env, 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY')
}

function connectViaHttpProxy(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<Duplex> {
  const proxy = new URL(proxyUrl)
  const mod = proxy.protocol === 'https:' ? httpsRequest : httpRequest
  const port = proxy.port !== '' ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    }
    if (proxy.username !== '' || proxy.password !== '') {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString('base64')
      headers['Proxy-Authorization'] = `Basic ${auth}`
    }
    const req = mod({
      hostname: proxy.hostname,
      port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    })
    req.on('timeout', () => {
      req.destroy(new Error(`proxy CONNECT timeout after ${timeoutMs}ms`))
    })
    req.on('error', rejectPromise)
    req.on('connect', (res, socket) => {
      if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
        resolvePromise(socket)
        return
      }
      socket.destroy()
      rejectPromise(new Error(`proxy CONNECT failed with status ${res.statusCode ?? 'unknown'}`))
    })
    req.end()
  })
}

/**
 * 流式下载引擎归档或单文件二进制，边下边算 sha512/sha256 并校验 integrity；
 * 支持 HTTP CONNECT 代理隧道与官方域名白名单内的重定向跟随。
 */
export async function downloadEngineTarball(
  options: EngineDownloadOptions,
  redirectCount = 0,
  currentUrl = options.entry.tarballUrl,
): Promise<void> {
  const { engine, entry, destPath, expectedIntegrity, downloadTimeoutMs, maxDownloadFactor, allowTestUrls } =
    options
  const url = new URL(currentUrl)
  if (!allowTestUrls) {
    if (url.protocol !== 'https:') {
      throw options.createError('BAD_REQUEST', `engine download URL must be https: ${currentUrl}`)
    }
    if (redirectCount === 0) {
      if (!isAllowedEngineTarballUrl(engine, currentUrl)) {
        throw options.createError('BAD_REQUEST', `disallowed tarballUrl for ${engine}`)
      }
    } else if (!ALLOWED_REDIRECT_HOSTS.has(url.hostname)) {
      throw options.createError('INTERNAL', `disallowed redirect host ${url.hostname}`)
    }
  }

  const maxBytes = Math.max(Math.ceil(entry.unpackedSize * maxDownloadFactor), MIN_DOWNLOAD_LIMIT)
  const proxyUrl = resolveDownloadProxy(currentUrl, options.proxyEnv)
  const isHttps = url.protocol === 'https:'
  const targetPort = url.port !== '' ? Number(url.port) : isHttps ? 443 : 80

  let createConnection: (() => Duplex) | undefined
  let proxySocketToClose: Duplex | undefined
  if (proxyUrl !== undefined && isHttps) {
    const rawSocket = await connectViaHttpProxy(proxyUrl, url.hostname, targetPort, downloadTimeoutMs)
    const tlsSocket = tlsConnect({
      socket: rawSocket,
      servername: url.hostname,
    })
    proxySocketToClose = tlsSocket
    createConnection = () => tlsSocket
  }

  const useHttpProxyForward = proxyUrl !== undefined && !isHttps
  const proxyParsed = useHttpProxyForward ? new URL(proxyUrl) : undefined
  const proxyHeaders: Record<string, string> = {}
  if (proxyParsed !== undefined && (proxyParsed.username !== '' || proxyParsed.password !== '')) {
    const auth = Buffer.from(
      `${decodeURIComponent(proxyParsed.username)}:${decodeURIComponent(proxyParsed.password)}`,
    ).toString('base64')
    proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`
  }

  const redirectTarget = await new Promise<string | null>((resolvePromise, rejectPromise) => {
    const hash = createHash(expectedIntegrity.algorithm)
    const stream = createWriteStream(destPath, { mode: 0o600 })
    let settled = false
    let received = 0
    let lastReportAt = 0

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      stream.destroy()
      proxySocketToClose?.destroy()
      rejectPromise(err)
    }
    const succeed = (nextUrl: string | null): void => {
      if (settled) return
      settled = true
      resolvePromise(nextUrl)
    }

    const reqFn = isHttps ? httpsRequest : httpRequest
    const requestOptions =
      proxyParsed !== undefined
        ? {
            hostname: proxyParsed.hostname,
            port: proxyParsed.port !== '' ? Number(proxyParsed.port) : 80,
            path: currentUrl,
            method: 'GET',
            headers: {
              Host: url.host,
              'User-Agent': 'starhive-broker',
              ...proxyHeaders,
            },
          }
        : {
            hostname: url.hostname,
            port: targetPort,
            path: `${url.pathname}${url.search}`,
            method: 'GET',
            headers: {
              'User-Agent': 'starhive-broker',
            },
            ...(createConnection !== undefined ? { createConnection } : {}),
          }

    const request = reqFn(requestOptions, response => {
      const status = response.statusCode ?? 0
      if (status === 301 || status === 302 || status === 307 || status === 308) {
        const location = response.headers.location
        response.resume()
        stream.destroy()
        if (location === undefined || location.length === 0) {
          fail(options.createError('INTERNAL', `redirect HTTP ${status} without Location header`))
          return
        }
        if (redirectCount >= MAX_REDIRECTS) {
          fail(options.createError('INTERNAL', `too many redirects (${MAX_REDIRECTS})`))
          return
        }
        succeed(new URL(location, currentUrl).toString())
        return
      }
      if (status !== 200) {
        response.resume()
        fail(options.createError('INTERNAL', `download failed with HTTP ${status}`))
        return
      }
      const totalHeader = Number(response.headers['content-length'] ?? 0)
      const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : entry.unpackedSize
      if (totalHeader > maxBytes) {
        response.destroy()
        fail(options.createError('INTERNAL', `download size ${totalHeader} exceeds limit ${maxBytes}`))
        return
      }

      response.on('data', (chunk: Buffer) => {
        received += chunk.byteLength
        if (received > maxBytes) {
          response.destroy()
          fail(options.createError('INTERNAL', `download exceeded limit ${maxBytes} bytes`))
          return
        }
        hash.update(chunk)
        if (!stream.write(chunk)) {
          response.pause()
          stream.once('drain', () => response.resume())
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
          stream.destroy()
          fail(
            options.createError('INTERNAL', `engine integrity mismatch for ${engine} ${entry.version}`),
          )
          return
        }
        stream.end(() => succeed(null))
      })
      response.on('error', error => fail(error))
    })
    request.on('error', error => fail(error))
    if (downloadTimeoutMs > 0) {
      request.setTimeout(downloadTimeoutMs, () => {
        request.destroy(new Error(`download timed out after ${downloadTimeoutMs}ms`))
      })
    }
    stream.on('error', error => fail(error))
    request.end()
  })

  if (redirectTarget !== null) {
    await rm(destPath, { force: true }).catch(() => undefined)
    await downloadEngineTarball(options, redirectCount + 1, redirectTarget)
  }
}
