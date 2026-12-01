import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  apiErrorResponseSchema,
  formatFeatureHeader,
} from '@starhive/protocol'

export interface SchemaLike<T> {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown }
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, code: string | undefined, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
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

function unwrap<T>(schema: SchemaLike<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ApiError(500, 'INTERNAL', `unexpected ${what} response`)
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
      try {
        const parsed = apiErrorResponseSchema.safeParse(await response.json())
        if (parsed.success) code = parsed.data.error.code
      } catch {
        // 错误体不是 JSON 时按状态码处理。
      }
      if (response.status === 401) this.onUnauthorized?.()
      throw new ApiError(response.status, code, `request failed: ${method} ${path}`)
    }

    if (response.status === 204) {
      return unwrap(schema, {}, path)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new ApiError(response.status, 'INTERNAL', `invalid JSON in ${path}`)
    }
    return unwrap(schema, payload, path)
  }
}
