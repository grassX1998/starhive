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
    /** agentConfig.v6：实际执行拉取的节点 deviceId。 */
    syncedByDeviceId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export type SkillRepoSyncResult = z.infer<typeof skillRepoSyncResultSchema>

const SCP_SKILL_REPO_URL_RE =
  /^[A-Za-z0-9._-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?:(?!\/\/|:)[^\s]+$/

/**
 * 校验 Skill Git 仓库 URL 是否命中安全协议白名单：
 * 仅允许 `https://`、`ssh://`（含合法 host 且 host 不以 `-` 开头）与标准 SCP 格式（`user@host:path`）。
 * 显式禁止 `file://`、本地路径、明文 `http://`、`ext::`、`fd::` 等。
 */
export function isAllowedSkillRepoUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /[\r\n\0\s]/.test(trimmed) || trimmed.startsWith('-')) {
    return false
  }
  if (/^(?:https|ssh):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') return false
      const authority = trimmed.slice(trimmed.indexOf('://') + 3).split(/[/?#]/, 1)[0] ?? ''
      const atIndex = authority.lastIndexOf('@')
      if (parsed.protocol === 'https:') {
        // 禁止在 HTTPS URL 中明文内嵌用户名/口令（含 https://:@host 等空凭据形式）
        if (parsed.username !== '' || parsed.password !== '' || atIndex !== -1) {
          return false
        }
      } else {
        // SSH URL 允许 ssh://git@host/...，但禁止明文密码（含 ssh://git:@host/...）
        if (parsed.password !== '' || (atIndex !== -1 && authority.slice(0, atIndex).includes(':'))) {
          return false
        }
      }
      const host = parsed.hostname
      if (
        host.length === 0 ||
        host.startsWith('-') ||
        !/^[A-Za-z0-9.:\[\]-]+$/.test(host)
      ) {
        return false
      }
      return true
    } catch {
      return false
    }
  }
  if (trimmed.includes('://')) return false
  return SCP_SKILL_REPO_URL_RE.test(trimmed)
}

export const skillRepoUrlSchema = nonEmptyStringSchema
  .max(2048)
  .refine(value => !/[\r\n\0]/.test(value), { message: 'repository url must not contain control chars' })
  .refine(value => !value.trim().startsWith('-'), { message: 'repository url must not start with -' })
  .refine(value => isAllowedSkillRepoUrl(value), {
    message: 'repository url must use https://, ssh://, or user@host:path format',
  })

export const skillRepoRefSchema = nonEmptyStringSchema
  .max(256)
  .refine(value => !/[\r\n\0\s]/.test(value), { message: 'git ref must not contain whitespace' })
  .refine(value => !value.startsWith('-'), { message: 'git ref must not start with -' })

/** agentConfig.v5/v6：声明式 Git Skill 仓库源配置。 */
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
    /** agentConfig.v6：订阅该仓库源的设备列表（undefined=全部设备，[]=暂停向任何设备下发）。 */
    devices: z.array(nonEmptyStringSchema.max(128)).max(256).optional(),
    /** agentConfig.v6：指定执行 Git 拉取的节点 deviceId（undefined=由主管理节点自动执行）。 */
    syncDeviceId: nonEmptyStringSchema.max(128).optional(),
    lastSync: skillRepoSyncResultSchema.optional(),
  })
  .strict()

export type SkillRepoSource = z.infer<typeof skillRepoSourceSchema>

/** 判断某设备是否订阅了指定 Skill 仓库源（devices 未设置表示全部设备订阅，[] 表示暂停）。 */
export function isSkillSourceSubscribedOnDevice(
  source: Pick<SkillRepoSource, 'devices'>,
  deviceId: string,
): boolean {
  return source.devices === undefined || source.devices.includes(deviceId)
}
