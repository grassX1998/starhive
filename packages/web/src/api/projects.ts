import {
  createProjectResponseSchema,
  deleteProjectResponseSchema,
  projectListResponseSchema,
  type Project,
} from '@starhive/protocol'

import { isApiError, type ApiRequestFn } from './transport'

/**
 * `GET /api/projects` 的结果。旧 hub 没有该路由（404）时返回 `supported:false`，
 * 与「hub 支持但项目为空」明确区分。
 */
export type ProjectListResult =
  | { supported: true; projects: Project[] }
  | { supported: false }

/** `/api/projects` REST 域客户端（复用统一请求封装与 401 回调）。 */
export class ProjectsApi {
  constructor(private readonly request: ApiRequestFn) {}

  /** GET /api/projects；旧 hub 返回 404 时得到 `supported:false`，不当作空列表。 */
  async listProjects(): Promise<ProjectListResult> {
    try {
      const body = await this.request('GET', '/api/projects', projectListResponseSchema)
      return { supported: true, projects: body.projects }
    } catch (error) {
      if (isApiError(error) && error.status === 404) return { supported: false }
      throw error
    }
  }

  /** POST /api/projects（幂等）。404 多为设备不存在，按错误抛出。 */
  async addProject(deviceId: string, path: string): Promise<Project> {
    const body = await this.request('POST', '/api/projects', createProjectResponseSchema, {
      deviceId,
      path,
    })
    return body.project
  }

  /** DELETE /api/projects：只解除归属，不结束会话；不存在也成功。 */
  async removeProject(deviceId: string, path: string): Promise<void> {
    await this.request('DELETE', '/api/projects', deleteProjectResponseSchema, {
      deviceId,
      path,
    })
  }
}
