import http from 'node:http'
import https from 'node:https'
import { connect as tlsConnect } from 'node:tls'

import type { ScmProxyMode } from '@starhive/protocol'

import {
  connectViaHttpProxy,
  isNoProxyMatch,
  normalizeHttpHeaders,
  readEnvValue,
} from '../shared/httpProxy.js'

export { isNoProxyMatch }

export interface ScmHttpRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  url: string
  headers?: Record<string, string>
  body?: unknown
  timeoutMs?: number
  proxyMode?: ScmProxyMode
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface ScmHttpResponse {
  status: number
  headers: Record<string, string>
  text: string
  json: unknown
}

export type ScmHttpClient = (req: ScmHttpRequest) => Promise<ScmHttpResponse>

export function resolveProxyUrl(
  targetUrl: string,
  proxyMode: ScmProxyMode,
  proxyEnv: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  if (proxyMode === 'direct') return undefined
  const parsed = new URL(targetUrl)
  if (proxyMode === 'auto') {
    const noProxy = readEnvValue(proxyEnv, 'no_proxy', 'NO_PROXY')
    if (isNoProxyMatch(parsed.hostname, noProxy)) return undefined
  }
  if (parsed.protocol === 'https:') {
    return readEnvValue(
      proxyEnv,
      'https_proxy',
      'HTTPS_PROXY',
      'all_proxy',
      'ALL_PROXY',
      'http_proxy',
      'HTTP_PROXY',
    )
  }
  return readEnvValue(proxyEnv, 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY')
}

const normalizeHeaders = normalizeHttpHeaders

async function performSingleHttpRequest(req: ScmHttpRequest): Promise<ScmHttpResponse> {
  const parsed = new URL(req.url)
  const timeoutMs = req.timeoutMs ?? 15_000
  const proxyMode = req.proxyMode ?? 'auto'
  const proxyUrl = resolveProxyUrl(req.url, proxyMode, req.proxyEnv)
  if (proxyMode === 'proxy' && proxyUrl === undefined) {
    throw new Error('代理模式已设置为强制走代理，但设备上未配置 http_proxy / https_proxy')
  }

  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  let payload: string | undefined
  if (req.body !== undefined) {
    payload = JSON.stringify(req.body)
    if (headers['Content-Type'] === undefined && headers['content-type'] === undefined) {
      headers['Content-Type'] = 'application/json'
    }
    headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'))
  }

  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80

  // 通过 HTTP CONNECT 隧道承载 HTTPS 请求（不改动进程全局 env 或 agent）。
  if (proxyUrl !== undefined && isHttps) {
    const rawSocket = await connectViaHttpProxy(proxyUrl, parsed.hostname, targetPort, timeoutMs)
    const tlsSocket = tlsConnect({
      socket: rawSocket,
      servername: parsed.hostname,
    })
    return new Promise<ScmHttpResponse>((resolvePromise, rejectPromise) => {
      let settled = false
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        tlsSocket.destroy()
        rawSocket.destroy()
        rejectPromise(err)
      }
      tlsSocket.on('error', fail)
      const request = https.request(
        {
          hostname: parsed.hostname,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: req.method,
          headers,
          timeout: timeoutMs,
          createConnection: () => tlsSocket,
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          res.on('end', () => {
            if (settled) return
            settled = true
            const text = Buffer.concat(chunks).toString('utf8')
            let json: unknown = null
            if (text.trim().length > 0) {
              try {
                json = JSON.parse(text)
              } catch {
                json = null
              }
            }
            resolvePromise({
              status: res.statusCode ?? 0,
              headers: normalizeHeaders(res.headers),
              text,
              json,
            })
          })
        },
      )
      request.on('timeout', () => {
        request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`))
      })
      request.on('error', fail)
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  // HTTP 目标经 HTTP proxy 或直连 HTTP/HTTPS
  if (proxyUrl !== undefined && !isHttps) {
    const proxy = new URL(proxyUrl)
    const mod = proxy.protocol === 'https:' ? https : http
    const proxyPort =
      proxy.port !== '' ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
    const proxyHeaders: Record<string, string> = { ...headers, Host: parsed.host }
    if (proxy.username !== '' || proxy.password !== '') {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString('base64')
      proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`
    }
    return new Promise<ScmHttpResponse>((resolvePromise, rejectPromise) => {
      const request = mod.request(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          method: req.method,
          path: req.url,
          headers: proxyHeaders,
          timeout: timeoutMs,
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let json: unknown = null
            if (text.trim().length > 0) {
              try {
                json = JSON.parse(text)
              } catch {
                json = null
              }
            }
            resolvePromise({
              status: res.statusCode ?? 0,
              headers: normalizeHeaders(res.headers),
              text,
              json,
            })
          })
        },
      )
      request.on('timeout', () => request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`)))
      request.on('error', rejectPromise)
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  const mod = isHttps ? https : http
  return new Promise<ScmHttpResponse>((resolvePromise, rejectPromise) => {
    const request = mod.request(
      req.url,
      {
        method: req.method,
        headers,
        timeout: timeoutMs,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: unknown = null
          if (text.trim().length > 0) {
            try {
              json = JSON.parse(text)
            } catch {
              json = null
            }
          }
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: normalizeHeaders(res.headers),
            text,
            json,
          })
        })
      },
    )
    request.on('timeout', () => request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`)))
    request.on('error', rejectPromise)
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

export async function scmHttpRequest(initialReq: ScmHttpRequest): Promise<ScmHttpResponse> {
  let req = initialReq
  for (let redirects = 0; redirects < 4; redirects += 1) {
    const res = await performSingleHttpRequest(req)
    const loc = res.headers.location
    if (
      (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) &&
      loc !== undefined &&
      loc.length > 0 &&
      redirects < 3
    ) {
      const prevHost = new URL(req.url).host
      const nextUrl = new URL(loc, req.url)
      const nextHeaders = { ...(req.headers ?? {}) }
      if (nextUrl.host !== prevHost) {
        delete nextHeaders.Authorization
        delete nextHeaders.authorization
        delete nextHeaders['PRIVATE-TOKEN']
        delete nextHeaders['private-token']
      }
      req = {
        ...req,
        method: res.status === 303 ? 'GET' : req.method,
        url: nextUrl.toString(),
        headers: nextHeaders,
        ...(res.status === 303 ? { body: undefined } : {}),
      }
      continue
    }
    return res
  }
  return performSingleHttpRequest(req)
}
