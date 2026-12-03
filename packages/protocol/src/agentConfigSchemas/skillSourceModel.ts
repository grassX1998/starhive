import { z } from 'zod'

import { nonEmptyStringSchema, safeRelativePathSchema, timestampSchema } from '../common.js'
import { engineUseMapSchema, secretRefSchema } from './common.js'

/** agentConfig.v5：托管 Skill 仓库源溯源元信息。 */
export const skillSourceRefSchema = z
  .object({
    sourceId: nonEmptyStringSchema.max(128),
    relDir: safeRelativePathSchema,
    commit: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export type SkillSourceRef = z.infer<typeof skillSourceRefSchema>

/** agentConfig.v5：Skill Git 仓库源鉴权方式（SSH 复用本机密钥，或 HTTPS Token 引用 SecretRef）。 */
export const skillRepoAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ssh') }).strict(),
  z
    .object({
      type: z.literal('token'),
      secret: secretRefSchema,
    })
    .strict(),
])

export type SkillRepoAuth = z.infer<typeof skillRepoAuthSchema>

export const skillRepoSyncResultSchema = z
  .object({
    commit: nonEmptyStringSchema.max(128).optional(),
    syncedAt: timestampSchema,
    skillIds: z.array(nonEmptyStringSchema.max(128)).max(512),
    error: z.string().max(2000).optional(),
  })
  .strict()

export type SkillRepoSyncResult = z.infer<typeof skillRepoSyncResultSchema>

export const skillRepoUrlSchema = nonEmptyStringSchema
  .max(2048)
  .refine(value => !/[\r\n\0]/.test(value), { message: 'repository url must not contain control chars' })
  .refine(value => !value.trim().startsWith('-'), { message: 'repository url must not start with -' })

export const skillRepoRefSchema = nonEmptyStringSchema
  .max(256)
  .refine(value => !/[\r\n\0\s]/.test(value), { message: 'git ref must not contain whitespace' })
  .refine(value => !value.startsWith('-'), { message: 'git ref must not start with -' })

/** agentConfig.v5：声明式 Git Skill 仓库源配置。 */
export const skillRepoSourceSchema = z
  .object({
    id: nonEmptyStringSchema.max(128).regex(/^[a-z0-9][a-z0-9_-]*$/i, 'invalid skill source id'),
    name: nonEmptyStringSchema.max(128),
    url: skillRepoUrlSchema,
    ref: skillRepoRefSchema.optional(),
    subdir: safeRelativePathSchema.optional(),
    auth: skillRepoAuthSchema.optional(),
    defaultEngines: engineUseMapSchema,
    /** 自动同步间隔（分钟），缺省不开启定时轮询。 */
    autoSyncIntervalMin: z.number().int().min(5).max(10080).optional(),
    lastSync: skillRepoSyncResultSchema.optional(),
  })
  .strict()

export type SkillRepoSource = z.infer<typeof skillRepoSourceSchema>
