import { z } from 'zod'

import { base64DecodedBytes } from './base64.js'
import { DEVICE_PLATFORMS, type DevicePlatform } from './platform.js'

/**
 * 引擎锁定与安装状态（Phase C W1.1）。
 *
 * 本文件是引擎集合、平台集合与按引擎模型映射的唯一定义处；只依赖 zod，
 * 避免与 common.ts / chat.ts 形成运行时循环。
 */

/**
 * 引擎集合（唯一来源，三引擎对称架构：agy / codex / dsh）。
 */
export const ENGINE_NAMES = ['agy', 'codex', 'dsh'] as const

export const engineNameSchema = z.enum(ENGINE_NAMES)

export type EngineName = z.infer<typeof engineNameSchema>

export function isEngineName(value: string): value is EngineName {
  return (ENGINE_NAMES as readonly string[]).includes(value)
}

/**
 * 线协议层前向兼容的引擎标识符：允许已下线引擎（opencode/omo）与未来新引擎通过帧解析，
 * 交由路由层按本机能力返回 UNSUPPORTED_BY_DEVICE，避免触发 1002 BAD_REQUEST 踢断连接。
 */
export const engineIdentifierSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'engine identifier must match ^[a-z0-9][a-z0-9._-]*$')
  .refine(value => !value.includes('..'), {
    message: 'engine identifier must not contain ..',
  })

export type EngineIdentifier = z.infer<typeof engineIdentifierSchema>

/** 3 天滚动升级窗口内已下线引擎集合（历史对话只读查看与配置剥离使用）。 */
export const RETIRED_ENGINE_NAMES = ['opencode', 'omo'] as const

export const retiredEngineNameSchema = z.enum(RETIRED_ENGINE_NAMES)

export type RetiredEngineName = z.infer<typeof retiredEngineNameSchema>

export function isRetiredEngine(engine: string): engine is RetiredEngineName {
  return (RETIRED_ENGINE_NAMES as readonly string[]).includes(engine)
}

/** 系统默认执行引擎（新建任务 / Host Agent 派发 / 提案审批 / Cron 等的唯一默认值）。 */
export const DEFAULT_ENGINE: EngineName = 'agy'

/** 托管引擎安装锁表覆盖的平台（与 `DevicePlatform` 对齐；各引擎按平台提供条目，如 `agy` 支持 `win32-x64`）。 */
export const ENGINE_PLATFORMS = [
  'linux-x64',
  'darwin-arm64',
  'darwin-x64',
  'win32-x64',
] as const satisfies readonly DevicePlatform[]

export const enginePlatformSchema = z.enum(ENGINE_PLATFORMS)

export type EnginePlatform = (typeof ENGINE_PLATFORMS)[number]

/** 所有引擎必选的基础 POSIX 平台集合。 */
export type BaseEnginePlatform = 'linux-x64' | 'darwin-arm64' | 'darwin-x64'

export function isEnginePlatform(value: string | undefined): value is EnginePlatform {
  return value !== undefined && (ENGINE_PLATFORMS as readonly string[]).includes(value)
}

export const ENGINE_STATUSES = ['ready', 'installing', 'missing', 'failed'] as const

/** 设备本机官方订阅登录态（脱敏，绝不包含 token/key 原文）。 */
export const engineAuthStatusSchema = z
  .object({
    loggedIn: z.boolean(),
    account: z.string().min(1).max(200).optional(),
    source: z.string().min(1).max(64).optional(),
  })
  .strict()

export type EngineAuthStatus = z.infer<typeof engineAuthStatusSchema>

export const engineStatusSchema = z
  .object({
    status: z.enum(ENGINE_STATUSES),
    /** 当前可用版本；安装失败时保持旧版本不变。 */
    activeVersion: z.string().min(1).max(64).optional(),
    /** 正在安装/计划安装的锁定版本。 */
    targetVersion: z.string().min(1).max(64).optional(),
    /** 安装进度，0–1。 */
    progress: z.number().min(0).max(1).optional(),
    /** 面向人的失败原因（脱敏，不替代 res 帧错误码）。 */
    error: z.string().min(1).max(4000).optional(),
    /** agentConfig.v3：本机官方订阅登录态探测结果。 */
    auth: engineAuthStatusSchema.optional(),
  })
  .strict()

export type EngineStatus = z.infer<typeof engineStatusSchema>

/**
 * 引擎状态；整体可选，挂在 hello / heartbeat / DeviceSummary 上。
 * 使用默认 strip 容错（非 strict），在 3 天滚动升级窗口内静默剥离旧节点可能上报的已废弃引擎键。
 */
export const engineStatusMapSchema = z.object({
  agy: engineStatusSchema.optional(),
  codex: engineStatusSchema.optional(),
  dsh: engineStatusSchema.optional(),
})

export type EngineStatusMap = z.infer<typeof engineStatusMapSchema>

/** 引擎状态；任意引擎键缺失时按 missing 处理（保证三引擎对称与滚动升级兼容）。 */
export function engineStatusOf(map: EngineStatusMap | undefined, engine: EngineName): EngineStatus | undefined {
  if (map === undefined) return undefined
  return map[engine] ?? { status: 'missing' }
}

/** 按设备的引擎安装策略；默认 auto。 */
export const ENGINE_INSTALL_POLICIES = ['auto', 'manual', 'off'] as const

export const engineInstallPolicySchema = z.enum(ENGINE_INSTALL_POLICIES)

export type EngineInstallPolicy = z.infer<typeof engineInstallPolicySchema>

export const DEFAULT_ENGINE_INSTALL_POLICY: EngineInstallPolicy = 'auto'

/** sha512/sha256 SRI：`sha512-`（64 字节）或 `sha256-`（32 字节）+ base64 摘要。 */
export const integritySchema = z
  .string()
  .regex(/^(sha512|sha256)-[A-Za-z0-9+/]+={0,2}$/, 'integrity must be a sha512 or sha256 SRI string')
  .refine(
    value =>
      value.startsWith('sha512-')
        ? base64DecodedBytes(value.slice('sha512-'.length)) === 64
        : base64DecodedBytes(value.slice('sha256-'.length)) === 32,
    {
      message: 'integrity must decode to 64 bytes (sha512) or 32 bytes (sha256)',
    },
  )

/** 各引擎允许的官方下载 URL 前缀（安全白名单）。 */
export const ENGINE_TARBALL_URL_PREFIXES: Readonly<
  Partial<Record<EngineName, string | readonly string[]>>
> = {
  codex: 'https://registry.npmjs.org/',
  dsh: 'https://registry.npmjs.org/',
  agy: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/',
}

export const ALLOWED_ENGINE_TARBALL_PREFIXES: readonly string[] = [
  'https://registry.npmjs.org/',
  'https://storage.googleapis.com/antigravity-public/antigravity-cli/',
]

export function isAllowedEngineTarballUrl(engine: EngineName, url: string): boolean {
  const allowed = ENGINE_TARBALL_URL_PREFIXES[engine]
  if (allowed === undefined) return false
  if (typeof allowed === 'string') return url.startsWith(allowed)
  return allowed.some(prefix => url.startsWith(prefix))
}

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

/** 锁定清单条目。bin 为归档解包或隔离前缀安装后的相对可执行文件路径。 */
export interface EngineLockEntry {
  version: string
  tarballUrl: string
  integrity: string
  bin: string
  unpackedSize: number
  /** 安装策略：缺省按 tarballUrl 推断（tarball / standalone binary）；'npm-package' 表示隔离前缀 npm install。 */
  installKind?: 'npm-package' | undefined
  /** installKind === 'npm-package' 时的 npm 包名（如 `@deepseek-ai/dsh`）。 */
  npmPackage?: string | undefined
}

export const engineLockEntrySchema = z
  .object({
    version: z.string().min(1).max(64),
    tarballUrl: z
      .string()
      .url()
      .refine(
        value => ALLOWED_ENGINE_TARBALL_PREFIXES.some(prefix => value.startsWith(prefix)),
        {
          message:
            'tarballUrl must be on an allowed official engine download prefix',
        },
      ),
    integrity: integritySchema,
    bin: z
      .string()
      .min(1)
      .max(512)
      .refine(value => !value.startsWith('/') && !value.includes('\\'), {
        message: 'bin must be a relative POSIX path',
      })
      .refine(value => value.split('/').every(segment => segment !== '..'), {
        message: 'bin must not contain .. segments',
      }),
    unpackedSize: z.number().int().positive(),
    installKind: z.literal('npm-package').optional(),
    npmPackage: z
      .string()
      .min(1)
      .max(214)
      .regex(NPM_PACKAGE_NAME_RE, 'npmPackage must be a valid npm package name')
      .optional(),
  })
  .strict()

export type EngineLock = EngineLockEntry

/**
 * `engines.ensure` 帧传输层宽松 lockEntry 类型与 schema：仅校验基础字段类型与长度并允许未来扩展键，
 * 不在帧解析层执行官方下载源白名单拦截，避免旧节点历史引擎或未来新引擎触发 1002 断链；
 * 已知引擎真正执行安装前由路由层用严格的 `engineLockEntrySchema` 收窄校验。
 */
export interface WireEngineLockEntry {
  version: string
  tarballUrl: string
  integrity: string
  bin: string
  unpackedSize: number
  installKind?: string | undefined
  npmPackage?: string | undefined
}

export const wireEngineLockEntrySchema: z.ZodType<WireEngineLockEntry> = z
  .object({
    version: z.string().min(1).max(64),
    tarballUrl: z.string().min(1).max(2048),
    integrity: z.string().min(1).max(256),
    bin: z.string().min(1).max(512),
    unpackedSize: z.number().int().positive(),
    installKind: z.string().min(1).max(64).optional(),
    npmPackage: z.string().min(1).max(214).optional(),
  })
  .passthrough()

/** 单个引擎按平台索引的锁表（三 POSIX 平台必填，win32-x64 等按引擎按需补齐）。 */
export type EngineLockByPlatform = Record<BaseEnginePlatform, EngineLockEntry> &
  Partial<Record<EnginePlatform, EngineLockEntry>>

export type EngineLockMap = Readonly<
  Record<'agy' | 'codex', EngineLockByPlatform> &
    Partial<Record<EngineName, EngineLockByPlatform>>
>

/**
 * 引擎锁定清单：内置锁表引擎 × 对应平台（codex 来自 npm registry，agy 来自官方 manifest）；
 * dsh 等 npm-package 托管 CLI 无内置 tarball 锁表。
 * 数值现场核对（2026-11-27；agy win32-x64 核对 2026-12-09）。本常量编进已签名的 broker 制品；gateway 下发
 * `engines.ensure{engine, version, lockEntry?}`，broker 严格校验白名单与 sha512 后原子安装。
 */
export const ENGINE_LOCK: EngineLockMap = {
  agy: {
    'linux-x64': {
      version: '1.5.18',
      tarballUrl:
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.18-6386224290725888/linux-x64/cli_linux_x64.tar.gz',
      integrity:
        'sha512-7zeeyGlxkRL2lujHz933dmGHEuWPw45T34CAHWUoq7Rnd4LHyHePnAnJEj+kTCwyZ10ijAbyqPeo9CFOdfW7Jg==',
      bin: 'antigravity',
      unpackedSize: 320000000,
    },
    'darwin-arm64': {
      version: '1.5.18',
      tarballUrl:
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.18-6386224290725888/darwin-arm/cli_mac_arm64.tar.gz',
      integrity:
        'sha512-0Q4ST1602pTrtsSUzS57OHRPn2bo6HFF0sutHL08QWD9iKec1CIN/OfJ2g3erWUjRrzIOZFFdfZEdDiujR1dzA==',
      bin: 'antigravity',
      unpackedSize: 320000000,
    },
    'darwin-x64': {
      version: '1.5.18',
      tarballUrl:
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.18-6386224290725888/darwin-x64/cli_mac_x64.tar.gz',
      integrity:
        'sha512-xqs5tBUR7glRIjtsF44FcegxBYAHAQQdmrxSAWHvA4FyRCXsbpJz+8YJQRlByJhu2ar9cRsaP4aFfHBe/jrCoA==',
      bin: 'antigravity',
      unpackedSize: 320000000,
    },
    'win32-x64': {
      version: '1.5.18',
      tarballUrl:
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.18-6386224290725888/windows-x64/cli_windows_x64.exe',
      integrity:
        'sha512-U2BdtwE9/tUejEFtUeDBejta0HUME9pWaZVLpKKBMYdGvgz4zeKyVs/bS/va3kutrRoFA5MfhFhBYYRUmvoGtg==',
      bin: 'antigravity.exe',
      unpackedSize: 245461240,
    },
  },
  codex: {
    'linux-x64': {
      version: '0.172.0',
      tarballUrl: 'https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-linux-x64.tgz',
      integrity:
        'sha512-YJq6Wz3PFXV5LZ0OQc3/o+gpM3pLmQ/8n8uM2zF/m0O/8zED+uSPT8Ln1KGRrqR8Q6eon9YdWlhueAunVTZ+eg==',
      bin: 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
      unpackedSize: 449349826,
    },
    'darwin-arm64': {
      version: '0.172.0',
      tarballUrl:
        'https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-darwin-arm64.tgz',
      integrity:
        'sha512-B239wE7pGeOmjylfqLymDIwuL4QgQR7pQZc5phHpZ3t8UVkno9AS3dNPEprm7AzZHw3kf2I6Uf+uOFfjGegELQ==',
      bin: 'package/vendor/aarch64-apple-darwin/bin/codex',
      unpackedSize: 400544462,
    },
    'darwin-x64': {
      version: '0.172.0',
      tarballUrl: 'https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-darwin-x64.tgz',
      integrity:
        'sha512-hrL9NQwH9E0WqK8Yofqe6fipE1XDSXx/C2fwSOagXdTRcjYXOrfQ9fSCKaKZXr/xm43ATdsRSjGGAn8IJhGmhA==',
      bin: 'package/vendor/x86_64-apple-darwin/bin/codex',
      unpackedSize: 427390886,
    },
  },
}

/** 查询指定引擎在指定平台上的内置锁定条目；不支持该平台或无内置锁表时返回 undefined。 */
export function getEngineLockEntry(
  engine: EngineName,
  platform: DevicePlatform | undefined,
): EngineLockEntry | undefined {
  if (!isEnginePlatform(platform)) return undefined
  const table: EngineLockByPlatform | undefined = ENGINE_LOCK[engine]
  return table?.[platform]
}

/**
 * `engines.ensure`：gateway → broker。
 *
 * - ACK 与 REST ensure 响应只表示「已受理」，不代表安装完成或可用；同一目标的在途请求应合并。
 * - 只有 broker 随后上报的 `engines.status` 中该引擎为 `ready` 才代表可用。
 * - 幂等：只在缺失或版本不一致时安装到 `<root>/engines/<engine>/<version>/`，原子发布；
 *   失败时保留旧版本。broker 校验锁表或自定义 lockEntry 的官方白名单与 sha512 摘要。
 */
export const enginesEnsureBodySchema = z
  .object({
    engine: engineIdentifierSchema,
    version: z.string().min(1).max(64),
    /** agentConfig.v3：Hub 在线解析的三平台校验条目，供动态版本升级使用。 */
    lockEntry: wireEngineLockEntrySchema.optional(),
  })
  .strict()

export type EnginesEnsureBody = z.infer<typeof enginesEnsureBodySchema>

/** `engines.status`：broker → gateway → UI。 */
export const enginesStatusBodySchema = z.object({ engines: engineStatusMapSchema }).strict()

export type EnginesStatusBody = z.infer<typeof enginesStatusBodySchema>

/**
 * `engines.updateSystem`：gateway → broker。
 * 通知设备触发引擎原生自更新（`codex update` / `agy update`）；
 * ACK 只表示已受理，进度与最新版本号经 `engines.status` 上报。
 */
export const enginesUpdateSystemBodySchema = z
  .object({
    engine: engineIdentifierSchema,
  })
  .strict()

export type EnginesUpdateSystemBody = z.infer<typeof enginesUpdateSystemBodySchema>

/** 网页登录流程支持的登录方式。 */
export const ENGINE_LOGIN_METHODS = [
  'device',
  'browser',
  'openai',
  'google',
] as const

export const engineLoginMethodSchema = z.enum(ENGINE_LOGIN_METHODS)

export type EngineLoginMethod = z.infer<typeof engineLoginMethodSchema>

/** 托管网页登录会话状态。 */
export const ENGINE_LOGIN_SESSION_STATUSES = [
  'starting',
  'awaiting_browser',
  'submitting',
  'succeeded',
  'failed',
  'cancelled',
] as const

export const engineLoginSessionStatusSchema = z.enum(ENGINE_LOGIN_SESSION_STATUSES)

export type EngineLoginSessionStatus = z.infer<typeof engineLoginSessionStatusSchema>

/**
 * Broker 托管的引擎网页登录会话快照（绝不包含任何 token / secret 原文）。
 */
export const engineLoginSessionSnapshotSchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    engine: engineNameSchema,
    method: engineLoginMethodSchema.optional(),
    status: engineLoginSessionStatusSchema,
    /** 解析出的 OAuth / 设备码授权网页链接。 */
    authUrl: z.string().min(1).max(4096).optional(),
    /** 设备码流程的一次性验证码（如 Codex）。 */
    userCode: z.string().min(1).max(64).optional(),
    /** 是否需要用户在浏览器授权后将授权码或回调链接回填给 Broker。 */
    needsInput: z.boolean(),
    /** 回填输入框占位/提示文案。 */
    inputHint: z.string().min(1).max(500).optional(),
    /** 面向用户的状态说明。 */
    message: z.string().min(1).max(500).optional(),
    /** 失败原因（仅 failed 时）。 */
    error: z.string().min(1).max(1000).optional(),
    /** 登录成功后探测到的本机鉴权状态。 */
    auth: engineAuthStatusSchema.optional(),
    startedAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()

export type EngineLoginSessionSnapshot = z.infer<typeof engineLoginSessionSnapshotSchema>

export const enginesLoginStartBodySchema = z
  .object({
    engine: engineIdentifierSchema,
    method: engineLoginMethodSchema.optional(),
    /** 可选：指定隔离账号 ID（^acc_[a-z0-9]{8,24}$），写入 <root>/state/accounts/<id>/。 */
    accountId: z.string().regex(/^acc_[a-z0-9]{8,24}$/, 'invalid account id').optional(),
  })
  .strict()

export type EnginesLoginStartBody = z.infer<typeof enginesLoginStartBodySchema>

export const enginesLoginStartResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
  })
  .strict()

export type EnginesLoginStartResponse = z.infer<typeof enginesLoginStartResponseSchema>

export const enginesLoginPollBodySchema = z
  .object({
    sessionId: z.string().min(1).max(128),
  })
  .strict()

export type EnginesLoginPollBody = z.infer<typeof enginesLoginPollBodySchema>

export const enginesLoginPollResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
    engines: engineStatusMapSchema.optional(),
  })
  .strict()

export type EnginesLoginPollResponse = z.infer<typeof enginesLoginPollResponseSchema>

export const enginesLoginSubmitBodySchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    input: z.string().min(1).max(4096),
  })
  .strict()

export type EnginesLoginSubmitBody = z.infer<typeof enginesLoginSubmitBodySchema>

export const enginesLoginSubmitResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
  })
  .strict()

export type EnginesLoginSubmitResponse = z.infer<typeof enginesLoginSubmitResponseSchema>

export const enginesLoginCancelBodySchema = z
  .object({
    sessionId: z.string().min(1).max(128),
  })
  .strict()

export type EnginesLoginCancelBody = z.infer<typeof enginesLoginCancelBodySchema>
