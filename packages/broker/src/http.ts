import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { writeFile } from 'node:fs/promises'

export interface GatewayHttpOptions {
  method?: string
  headers?: OutgoingHttpHeaders
  body?: string | Uint8Array
  /** 钉扎的 gateway CA PEM；https 请求始终 rejectUnauthorized: true。 */
  ca?: string
  timeoutMs?: number
  /** 响应体上限，超过即以错误结束请求。 */
  maxBytes?: number
}

export interface GatewayHttpResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

const DEFAULT_TIMEOUT_MS = 15_000

/**
 * 极简 HTTP(S) 请求：只做 broker 需要的 GET/POST，支持按请求传入 CA。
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

  return new Promise<GatewayHttpResponse>((resolve, reject) => {
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }

    const request = requestFn(
      parsed,
      {
        method: options.method ?? 'GET',
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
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

        const chunks: Buffer[] = []
        let total = 0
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
          if (settled) return
          settled = true
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
        response.on('error', (error: Error) => fail(error))
      },
    )

    request.on('error', (error: Error) => fail(error))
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
  const response = await gatewayRequest(url, options)
  if (response.status < 200 || response.status > 299) {
    throw new Error(`GET ${url} returned HTTP ${response.status}`)
  }
  await writeFile(dest, response.body, { mode: 0o600 })
}
