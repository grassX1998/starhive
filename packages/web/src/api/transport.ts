import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  apiErrorResponseSchema,
  formatFeatureHeader,
  toForwardCompatibleSchema,
} from '@starhive/protocol'

export interface SchemaLike<T> {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown }
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined
  /** 服务端在 JSON 错误体中返回的原始可读消息（无或非 JSON 时为 undefined）。 */
  readonly serverMessage: string | undefined
  /** 乐观并发冲突（HTTP 409）时服务端附带的最新版本号（如 PUT /api/agent-config）。 */
  readonly rev: number | undefined

  constructor(
    status: number,
    code: string | undefined,
    message: string,
    serverMessage?: string,
    rev?: number,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.serverMessage = serverMessage
    this.rev = rev
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface ApiClientOptions {
  fetchImpl?: FetchLike
  onUnauthorized?: () => void
}

export type ApiRequestFn = <T>(
  method: string,
  path: string,
  schema: SchemaLike<T>,
  body?: unknown,
) => Promise<T>

function unwrap<T>(schema: SchemaLike<T>, value: unknown, what: string, status: number): T {
  const parsed = toForwardCompatibleSchema(schema).safeParse(value)
  if (!parsed.success) {
    console.warn(`[starhive] REST response schema mismatch for ${what}`, parsed.error)
    throw new ApiError(status, 'PROTOCOL_UNSUPPORTED', `incompatible ${what} response`)
  }
  return parsed.data
}

/** 统一 REST 请求内核：附加功能协商头、JSON 解析、错误解包与 401 回调。 */
export class ApiTransport {
  private readonly fetchImpl: FetchLike
  private onUnauthorized: (() => void) | undefined

  constructor(options: ApiClientOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        // jsdom 的 fetch 可能不存在；生产浏览器始终有。
        if (typeof fetch !== 'function') {
          return Promise.reject(new TypeError('fetch is not available'))
        }
        return fetch(input, init)
      })
    this.onUnauthorized = options.onUnauthorized
  }

  setUnauthorizedHandler(handler: (() => void) | undefined): void {
    this.onUnauthorized = handler
  }

  readonly request: ApiRequestFn = async <T>(
    method: string,
    path: string,
    schema: SchemaLike<T>,
    body?: unknown,
  ): Promise<T> => {
    let response: Response
    try {
      response = await this.fetchImpl(path, {
        method,
        credentials: 'include',
        headers: {
          // Web 用 REST 请求头 opt-in 新字段（/ws/ui 用查询参数，见 UiConnection）。
          [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch {
      throw new ApiError(0, undefined, 'network request failed')
    }

    if (!response.ok) {
      let code: string | undefined
      let serverMessage: string | undefined
      let rev: number | undefined
      try {
        const raw: unknown = await response.json()
        if (
          raw !== null &&
          typeof raw === 'object' &&
          'rev' in raw &&
          typeof raw.rev === 'number' &&
          Number.isInteger(raw.rev) &&
          raw.rev >= 0
        ) {
          rev = raw.rev
        }
        const parsed = apiErrorResponseSchema.safeParse(raw)
        if (parsed.success) {
          code = parsed.data.error.code
          const trimmed = parsed.data.error.message.trim()
          if (trimmed !== '') serverMessage = trimmed
        } else if (
          raw !== null &&
          typeof raw === 'object' &&
          'error' in raw &&
          raw.error !== null &&
          typeof raw.error === 'object'
        ) {
          // 兼容桌面/Android 本地代理或新版服务端扩展错误码（如 FORBIDDEN / BAD_GATEWAY），避免丢弃 code 与 message。
          const errObj = raw.error as Record<string, unknown>
          if (typeof errObj.code === 'string' && errObj.code.trim() !== '') {
            code = errObj.code.trim()
          }
          if (typeof errObj.message === 'string' && errObj.message.trim() !== '') {
            serverMessage = errObj.message.trim()
          }
        }
      } catch {
        // 错误体不是 JSON 时按状态码处理。
      }
      if (response.status === 401) this.onUnauthorized?.()
      throw new ApiError(
        response.status,
        code,
        serverMessage ?? `request failed: ${method} ${path}`,
        serverMessage,
        rev,
      )
    }

    if (response.status === 204) {
      return unwrap(schema, {}, path, response.status)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new ApiError(response.status, 'INTERNAL', `invalid JSON in ${path}`)
    }
    return unwrap(schema, payload, path, response.status)
  }
}
