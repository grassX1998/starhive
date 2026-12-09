import { z } from 'zod'

import {
  isAbsolutePath,
  nonEmptyStringSchema,
  okResponseSchema,
  projectSchema,
} from '../common.js'
import { MAX_PATH_CHARS } from '../constants.js'

/** 项目路径：必须是绝对路径（POSIX `/` 开头或 Windows 盘符 `C:\` / `C:/`），不含 NUL 与 `.`/`..` 段。不展开 `~`，不访问设备文件系统。 */
export const projectPathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_CHARS)
  .refine(path => isAbsolutePath(path), {
    message: 'project path must be absolute (POSIX /... or Windows drive path)',
  })
  .refine(path => !path.includes('\0'), { message: 'project path must not contain NUL' })
  .refine(path => path.split(/[\\/]/).every(segment => segment !== '.' && segment !== '..'), {
    message: 'project path must not contain . or .. segments',
  })

/** GET /api/projects：全部设备的项目列表。 */
export const projectListResponseSchema = z.object({ projects: z.array(projectSchema) }).strict()

export type ProjectListResponse = z.infer<typeof projectListResponseSchema>

/** POST /api/projects 与 DELETE /api/projects 的请求体（项目 = 设备 + 绝对路径）。 */
export const projectRequestSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    path: projectPathSchema,
  })
  .strict()

export type ProjectRequest = z.infer<typeof projectRequestSchema>

/** POST /api/projects：幂等，已存在时返回原记录。 */
export const createProjectResponseSchema = z.object({ project: projectSchema }).strict()

export type CreateProjectResponse = z.infer<typeof createProjectResponseSchema>

/** DELETE /api/projects：不存在也返回 ok。 */
export const deleteProjectResponseSchema = okResponseSchema

export type DeleteProjectResponse = z.infer<typeof deleteProjectResponseSchema>
