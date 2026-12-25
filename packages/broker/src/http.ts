import { writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createBrotliDecompress, createGunzip, createInflate, type BrotliDecompress, type Gunzip, type Inflate } from 'node:zlib'

export interface GatewayHttpOptions {
  method?: string
  headers?: OutgoingHttpHeaders
  body?: string | Uint8Array
  /** 钉扎的 gateway CA PEM；https 请求始终 rejectUnauthorized: true。 */
  ca?: string
  timeoutMs?: number
  /** 响应体上限（解压后），超过即以错误结束请求。 */
  maxBytes?: number
  signal?: AbortSignal
}

export interface GatewayHttpResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

const DEFAULT_TIMEOUT_MS = 15_000

function hasHeaderCaseInsensitive(headers: OutgoingHttpHeaders | undefined, name: string): boolean {
  if (headers === undefined) return false
  const lower = name.toLowerCase()
  return Object.keys(headers).some(key => key.toLowerCase() === lower)
}

function createDecoder(encoding: string | undefined): BrotliDecompress | Gunzip | Inflate | null {
  if (encoding === undefined) return null
  const primary = encoding.split(',')[0]?.trim().toLowerCase()
  if (primary === 'br') return createBrotliDecompress()
  if (primary === 'gzip' || primary === 'x-gzip') return createGunzip()
  if (primary === 'deflate') return createInflate()
  return null
}

/**
 * 极简 HTTP(S) 请求：只做 broker 需要的 GET/POST，支持按请求传入 CA 与 br/gzip 响应解压。
 *
 * Node 内建 fetch 不能逐请求指定 CA（需要 undici Agent），因此这里直接用
 * node:http / node:https，保证所有 gateway 请求都能走 `state/gateway-ca.pem`
 * 的严格校验。
 */
export function gatewayRequest(
  url: string,
  options: GatewayHttpOptions = {},
): Promise<GatewayHttpResponse> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return Promise.reject(new Error(`invalid gateway URL: ${url}`))
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new Error(`unsupported gateway protocol: ${parsed.protocol}`))
  }

  const secure = parsed.protocol === 'https:'
  const requestFn = secure ? httpsRequest : httpRequest
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes
  const signal = options.signal
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('request aborted'),
    )
  }
  const headers: OutgoingHttpHeaders = { ...(options.headers ?? {}) }
  if (!hasHeaderCaseInsensitive(headers, 'accept-encoding')) {
    headers['accept-encoding'] = 'br, gzip'
  }

  return new Promise<GatewayHttpResponse>((resolve, reject) => {
    let settled = false
    let cleanupSignal = (): void => undefined
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanupSignal()
      reject(error)
    }
    const succeed = (result: GatewayHttpResponse): void => {
      if (settled) return
      settled = true
      cleanupSignal()
      resolve(result)
    }

    const request = requestFn(
      parsed,
      {
        method: options.method ?? 'GET',
        headers,
        ...(secure
          ? {
              rejectUnauthorized: true,
              ...(options.ca !== undefined ? { ca: options.ca } : {}),
            }
          : {}),
      },
      response => {
        const declared = Number.parseInt(
          String(response.headers['content-length'] ?? ''),
          10,
        )
        if (maxBytes !== undefined && Number.isSafeInteger(declared) && declared > maxBytes) {
          response.destroy(new Error(`response too large: ${declared} bytes`))
          return
        }

        const decoder = createDecoder(
          typeof response.headers['content-encoding'] === 'string'
            ? response.headers['content-encoding']
            : undefined,
        )
        const chunks: Buffer[] = []
        let total = 0

        if (decoder === null) {
          response.on('data', (chunk: Buffer) => {
            if (settled) return
            total += chunk.byteLength
            if (maxBytes !== undefined && total > maxBytes) {
              response.destroy(new Error(`response too large: > ${maxBytes} bytes`))
              return
            }
            chunks.push(chunk)
          })
          response.on('end', () => {
            succeed({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks),
            })
          })
          response.on('error', (error: Error) => fail(error))
          return
        }

        // 流式解压并同时限制压缩输入与解压后输出，防止解压炸弹。
        let compressedTotal = 0
        const compressedLimit = maxBytes !== undefined ? maxBytes * 2 + 65_536 : undefined
        response.on('data', (chunk: Buffer) => {
          compressedTotal += chunk.byteLength
          if (compressedLimit !== undefined && compressedTotal > compressedLimit) {
            const err = new Error(`compressed response too large: > ${compressedLimit} bytes`)
            response.destroy(err)
            decoder.destroy(err)
          }
        })
        response.on('error', (error: Error) => {
          decoder.destroy()
          fail(error)
        })
        decoder.on('data', (chunk: Buffer) => {
          if (settled) return
          total += chunk.byteLength
          if (maxBytes !== undefined && total > maxBytes) {
            const err = new Error(`response too large: > ${maxBytes} bytes`)
            decoder.destroy(err)
            response.destroy(err)
            return
          }
          chunks.push(chunk)
        })
        decoder.on('end', () => {
          succeed({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
        decoder.on('error', (error: Error) => {
          response.destroy()
          fail(error)
        })
        response.pipe(decoder)
      },
    )

    request.on('error', (error: Error) => fail(error))
    if (signal !== undefined) {
      const onAbort = (): void => {
        const err = signal.reason instanceof Error ? signal.reason : new Error('request aborted')
        request.destroy(err)
        fail(err)
      }
      cleanupSignal = () => signal.removeEventListener('abort', onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (timeoutMs > 0) {
      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error(`request timed out after ${timeoutMs}ms`))
      })
    }
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}

export interface DownloadOptions {
  headers?: OutgoingHttpHeaders
  ca?: string
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
}

/**
 * 下载单个制品到 dest（0600）。响应非 2xx 或超过 maxBytes 时抛错；
 * 只有完整收完响应才写文件，失败不会留下半截制品。
 */
export async function downloadToFile(
  url: string,
  dest: string,
  options: DownloadOptions = {},
): Promise<void> {
  const headers: OutgoingHttpHeaders = { ...(options.headers ?? {}) }
  if (!hasHeaderCaseInsensitive(headers, 'accept-encoding')) {
    headers['accept-encoding'] = 'identity'
  }
  const response = await gatewayRequest(url, { ...options, headers })
  if (response.status < 200 || response.status > 299) {
    throw new Error(`GET ${url} returned HTTP ${response.status}`)
  }
  options.signal?.throwIfAborted()
  await writeFile(dest, response.body, { mode: 0o600 })
}
