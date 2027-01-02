import { z } from 'zod'

const nonEmptyStringSchema = z.string().min(1)
const timestampSchema = z.string().datetime()

/** 首期纳入订阅账号池管理的引擎列表（仅限官方订阅模式：agy 与 codex）。 */
export const SUBSCRIPTION_ACCOUNT_ENGINES = ['agy', 'codex'] as const

export const subscriptionAccountEngineSchema = z.enum(SUBSCRIPTION_ACCOUNT_ENGINES)

export type SubscriptionAccountEngine = z.infer<typeof subscriptionAccountEngineSchema>

/** 稳定账号 ID 正则（直接用于安全目录名，严格禁止路径穿越与非法字符）。 */
export const SUBSCRIPTION_ACCOUNT_ID_RE = /^acc_[a-z0-9]{8,24}$/

export const subscriptionAccountIdSchema = nonEmptyStringSchema.regex(
  SUBSCRIPTION_ACCOUNT_ID_RE,
  'invalid account id',
)

/**
 * 宿主机凭据存储形态：
 * - `managed`：由 Starhive 托管在 `<root>/state/accounts/<id>/`
 * - `host-home`：按需一键纳管宿主机既有 `~/.gemini` 或 `~/.codex`（绝不复制 refresh_token）
 */
export const SUBSCRIPTION_ACCOUNT_STORAGE_KINDS = ['managed', 'host-home'] as const

export const subscriptionAccountStorageKindSchema = z.enum(SUBSCRIPTION_ACCOUNT_STORAGE_KINDS)

export type SubscriptionAccountStorageKind = z.infer<typeof subscriptionAccountStorageKindSchema>

/** 跨机共享范围：`'all'` 表示域内全部活跃入域节点；`string[]` 为显式允许的 deviceId 白名单。 */
export const accountShareScopeSchema = z.union([
  z.literal('all'),
  z.array(nonEmptyStringSchema.max(128)).max(256),
])

export type AccountShareScope = z.infer<typeof accountShareScopeSchema>

/** 跨机去重指纹（单向 SHA-256 截断 16 位小写十六进制，不含任何敏感凭据）。 */
export const ACCOUNT_IDENTITY_FINGERPRINT_RE = /^[0-9a-f]{16}$/

export const accountIdentityFingerprintSchema = z
  .string()
  .regex(ACCOUNT_IDENTITY_FINGERPRINT_RE, 'invalid identity fingerprint')

/**
 * NS2 订阅账号池条目元数据（严格零密钥：`.strict()` 拒绝任何 token / secret / refresh 字段）。
 */
export const subscriptionAccountConfigSchema = z
  .object({
    id: subscriptionAccountIdSchema,
    engine: subscriptionAccountEngineSchema,
    /** 用户可读展示名（如 "主力 Google Pro" / "工作 ChatGPT Plus"）。 */
    label: nonEmptyStringSchema.max(128),
    /** 唯一持有 refresh_token 的宿主机 deviceId。 */
    hostDeviceId: nonEmptyStringSchema.max(128),
    storageKind: subscriptionAccountStorageKindSchema.default('managed'),
    /** 跨机租借白名单（D4：默认 `'all'` 全集群可用）。 */
    sharedTo: accountShareScopeSchema.default('all'),
    /** 启停总开关（禁用后立即拒绝借用与调度）。 */
    enabled: z.boolean(),
    /** 可选：软并发会话上限（防单账号高并发触发上游限流）。 */
    maxConcurrent: z.number().int().min(1).max(64).optional(),
    /** 可选：账号出口代理提示（纯展示备注，严禁放代理密码）。 */
    egressHint: z.string().max(128).optional(),
    /** 脱敏展示用账号邮箱/别名（由 Host 登录或探活后回填）。 */
    accountEmail: z.string().max(200).optional(),
    /** 跨机去重指纹（仅单向 SHA-256 截断 16 hex）。 */
    identityFingerprint: accountIdentityFingerprintSchema.optional(),
    createdAt: timestampSchema,
  })
  .strict()

export type SubscriptionAccountConfig = z.infer<typeof subscriptionAccountConfigSchema>
export type SubscriptionAccountConfigInput = z.input<typeof subscriptionAccountConfigSchema>

/** 集群订阅账号列表（上限 64 条，且强制 id 唯一）。 */
export const subscriptionAccountsSchema = z
  .array(subscriptionAccountConfigSchema)
  .max(64)
  .superRefine((accounts, ctx) => {
    const seen = new Set<string>()
    accounts.forEach((account, index) => {
      if (seen.has(account.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'id'],
          message: `duplicate subscription account id: ${account.id}`,
        })
        return
      }
      seen.add(account.id)
    })
  })

/** 判断指定设备是否有权使用该订阅账号（宿主机本机始终有权；其他节点按 sharedTo 判定）。 */
export function isAccountSharedWithDevice(
  account: Pick<SubscriptionAccountConfig, 'hostDeviceId' | 'sharedTo'>,
  deviceId: string,
): boolean {
  if (account.hostDeviceId === deviceId) return true
  if (account.sharedTo === 'all') return true
  return account.sharedTo.includes(deviceId)
}

/** 判定给定引擎名是否属于订阅账号池支持范围。 */
export function isSubscriptionAccountEngine(
  engine: string,
): engine is SubscriptionAccountEngine {
  return (SUBSCRIPTION_ACCOUNT_ENGINES as readonly string[]).includes(engine)
}
