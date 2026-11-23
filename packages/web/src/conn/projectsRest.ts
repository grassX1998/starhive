import {
  apiErrorResponseSchema,
  createProjectResponseSchema,
  deleteProjectResponseSchema,
  projectListResponseSchema,
  type ErrorCode,
  type Project,
} from '@starhive/protocol'

import { RestRequestError, type FetchLike, type ProjectListResult, type SchemaLike } from './types'

/** `/api/projects` REST 客户端（写操作由 hub 推送全量列表同步到各窗口）。 */
export class ProjectsRestClient {
  constructor(private readonly fetchImpl: FetchLike) {}

  /** GET /api/projects；旧 hub 返回 404 时得到 `supported:false`，不当作空列表。 */
  async listProjects(): Promise<ProjectListResult> {
    try {
      const response = await this.restRequest('GET', '/api/projects')
      const body = await this.parseRest(projectListResponseSchema, response, 'GET /api/projects')
      return { supported: true, projects: body.projects }
    } catch (error) {
      if (error instanceof RestRequestError && error.status === 404) return { supported: false }
      throw error
    }
  }

  /** POST /api/projects（幂等）。404 多为设备不存在，按错误抛出。 */
  async addProject(deviceId: string, path: string): Promise<Project> {
    const response = await this.restRequest('POST', '/api/projects', { deviceId, path })
    const body = await this.parseRest(createProjectResponseSchema, response, 'POST /api/projects')
    return body.project
  }

  /** DELETE /api/projects：只解除归属，不结束会话；不存在也成功。 */
  async removeProject(deviceId: string, path: string): Promise<void> {
    const response = await this.restRequest('DELETE', '/api/projects', { deviceId, path })
    await this.parseRest(deleteProjectResponseSchema, response, 'DELETE /api/projects')
  }

  private async restRequest(method: string, path: string, body?: unknown): Promise<Response> {
    let response: Response
    try {
      response = await this.fetchImpl(path, {
        method,
        credentials: 'include',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch {
      throw new RestRequestError(0, 'INTERNAL', `network request failed: ${method} ${path}`)
    }

    if (!response.ok) {
      let code: ErrorCode =
        response.status === 401
          ? 'UNAUTHORIZED'
          : response.status === 404
            ? 'NOT_FOUND'
            : 'INTERNAL'
      try {
        const parsed = apiErrorResponseSchema.safeParse(await response.json())
        if (parsed.success) code = parsed.data.error.code
      } catch {
        // 错误体不是 JSON 时按状态码处理。
      }
      throw new RestRequestError(response.status, code, `request failed: ${method} ${path}`)
    }
    return response
  }

  private async parseRest<T>(
    schema: SchemaLike<T>,
    response: Response,
    what: string,
  ): Promise<T> {
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new RestRequestError(response.status, 'INTERNAL', `invalid JSON in ${what}`)
    }
    const parsed = schema.safeParse(payload)
    if (!parsed.success) {
      throw new RestRequestError(response.status, 'INTERNAL', `unexpected response for ${what}`)
    }
    return parsed.data
  }
}
