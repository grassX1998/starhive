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
 * 引擎集合（唯一来源）。agy 是系统引擎（A1）：二进制与凭据都由设备自管，
 * 只在协商了 `engines.v2` 的连接上出现。
 */
export const ENGINE_NAMES = ['agy', 'claude', 'codex', 'opencode'] as const

export const engineNameSchema = z.enum(ENGINE_NAMES)

export type EngineName = z.infer<typeof engineNameSchema>

/** 系统默认执行引擎（新建任务 / Host Agent 派发 / 提案审批 / Cron 等的唯一默认值）。 */
export const DEFAULT_ENGINE: EngineName = 'agy'

/** 托管引擎：锁表、安装器与 Agent 配置按引擎 map 的键集合（A1/A3）。 */
export const MANAGED_ENGINES = ['claude', 'codex', 'opencode'] as const satisfies readonly EngineName[]

export const managedEngineNameSchema = z.enum(MANAGED_ENGINES)

export type ManagedEngine = z.infer<typeof managedEngineNameSchema>

/** 系统引擎：设备自己安装并自我更新，凭据是设备本机登录（A1/A2）。 */
export const SYSTEM_ENGINES = ['agy'] as const satisfies readonly EngineName[]

export const systemEngineNameSchema = z.enum(SYSTEM_ENGINES)

export type SystemEngine = z.infer<typeof systemEngineNameSchema>

export function isManagedEngine(engine: string): engine is ManagedEngine {
  return (MANAGED_ENGINES as readonly string[]).includes(engine)
}

export function isSystemEngine(engine: string): engine is SystemEngine {
  return (SYSTEM_ENGINES as readonly string[]).includes(engine)
}

/** 按引擎区分的模型别名（defaultModels / modelByEngine 共用）。 */
export const engineModelMapSchema = z
  .object({
    claude: z.string().min(1).max(128).optional(),
    codex: z.string().min(1).max(128).optional(),
    opencode: z.string().min(1).max(128).optional(),
  })
  .strict()

export type EngineModelMap = z.infer<typeof engineModelMapSchema>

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
 * 三个托管引擎必填；系统引擎 agy 可选（缺失 = missing），只在两跳都协商
 * `engines.v2` 时出现（A4）。
 */
export const engineStatusMapSchema = z
  .object({
    claude: engineStatusSchema,
    codex: engineStatusSchema,
    opencode: engineStatusSchema,
    agy: engineStatusSchema.optional(),
  })
  .strict()

export type EngineStatusMap = z.infer<typeof engineStatusMapSchema>

/** 未协商 `engines.v2` 的对端：去掉系统引擎键（返回新对象，不修改输入）。 */
export function projectEngineStatusMapWithoutSystemEngines(map: EngineStatusMap): EngineStatusMap {
  if (!SYSTEM_ENGINES.some(engine => engine in map)) return map
  const copy: Record<string, unknown> = { ...map }
  for (const engine of SYSTEM_ENGINES) delete copy[engine]
  return copy as EngineStatusMap
}

/** 未协商 `agentConfig.v3` 的对端：去掉引擎状态的 `auth` 字段（返回新对象，不修改输入）。 */
export function projectEngineStatusMapWithoutAuth(map: EngineStatusMap): EngineStatusMap {
  let changed = false
  const copy: Record<string, EngineStatus> = {}
  for (const [engine, status] of Object.entries(map)) {
    if (status === undefined) continue
    if ('auth' in status && status.auth !== undefined) {
      changed = true
      const { auth: _auth, ...rest } = status
      copy[engine] = rest
    } else {
      copy[engine] = status
    }
  }
  return changed ? (copy as EngineStatusMap) : map
}

/** 系统引擎的状态；缺失按 missing 处理（A4）。 */
export function engineStatusOf(map: EngineStatusMap | undefined, engine: EngineName): EngineStatus | undefined {
  if (map === undefined) return undefined
  return map[engine] ?? (isSystemEngine(engine) ? { status: 'missing' } : undefined)
}

/** 按设备的引擎安装策略；默认 auto。 */
export const ENGINE_INSTALL_POLICIES = ['auto', 'manual', 'off'] as const

export const engineInstallPolicySchema = z.enum(ENGINE_INSTALL_POLICIES)

export type EngineInstallPolicy = z.infer<typeof engineInstallPolicySchema>

export const DEFAULT_ENGINE_INSTALL_POLICY: EngineInstallPolicy = 'auto'

/** sha512 SRI：`sha512-` + base64 摘要，解码后必须正好 64 字节。 */
export const integritySchema = z
  .string()
  .regex(/^sha512-[A-Za-z0-9+/]+={0,2}$/, 'integrity must be a sha512 SRI string')
  .refine(value => base64DecodedBytes(value.slice('sha512-'.length)) === 64, {
    message: 'sha512 integrity must decode to 64 bytes',
  })

/** 各引擎允许的官方 tarball 下载 URL 前缀（安全白名单）。 */
export const ENGINE_TARBALL_URL_PREFIXES = {
  claude: 'https://registry.npmjs.org/',
  codex: 'https://registry.npmjs.org/',
  opencode: 'https://registry.npmjs.org/',
  agy: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/',
} as const satisfies Record<EngineName, string>

export const ALLOWED_ENGINE_TARBALL_PREFIXES: readonly string[] = [
  'https://registry.npmjs.org/',
  'https://storage.googleapis.com/antigravity-public/antigravity-cli/',
]

export function isAllowedEngineTarballUrl(engine: EngineName, url: string): boolean {
  return url.startsWith(ENGINE_TARBALL_URL_PREFIXES[engine])
}

/** 锁定清单条目。bin 为归档解包后的相对可执行文件路径。 */
export interface EngineLockEntry {
  version: string
  tarballUrl: string
  integrity: string
  bin: string
  unpackedSize: number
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
            'tarballUrl must be on https://registry.npmjs.org/ or https://storage.googleapis.com/antigravity-public/antigravity-cli/',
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
  })
  .strict()

export type EngineLock = EngineLockEntry

/** 单个引擎按平台索引的锁表（三 POSIX 平台必填，win32-x64 等按引擎按需补齐）。 */
export type EngineLockByPlatform = Record<BaseEnginePlatform, EngineLockEntry> &
  Partial<Record<EnginePlatform, EngineLockEntry>>

/**
 * 引擎锁定清单：四个引擎 × 对应平台（claude / codex / opencode 来自 npm registry，agy 来自官方 manifest）。
 * 数值现场核对（2026-11-27；agy win32-x64 核对 2026-12-09）。本常量编进已签名的 broker 制品；gateway 下发
 * `engines.ensure{engine, version, lockEntry?}`，broker 严格校验白名单与 sha512 后原子安装。
 */
export const ENGINE_LOCK = {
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
  claude: {
    'linux-x64': {
      version: '2.1.332',
      tarballUrl:
        'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.332.tgz',
      integrity: 'sha512-f4JWhzwYutJIHScC7/dYOPX6s28tt7ZADhsOi8zwOHq5fFPEuUeChh2NMfinSg0GrUckYxaeebC4h0DqiKzLcw==',
      bin: 'package/claude',
      unpackedSize: 402326322,
    },
    'darwin-arm64': {
      version: '2.1.332',
      tarballUrl:
        'https://registry.npmjs.org/@anthropic-ai/claude-code-darwin-arm64/-/claude-code-darwin-arm64-2.1.332.tgz',
      integrity:
        'sha512-L/F5mypyB7SK59cesiAqGv1bVNd+8xTn0LF5kV6EGL6UMhofVJMFlokhDRoxNzANNC5i/5JdzfJyDOKUbZObiA==',
      bin: 'package/claude',
      unpackedSize: 383795857,
    },
    'darwin-x64': {
      version: '2.1.332',
      tarballUrl:
        'https://registry.npmjs.org/@anthropic-ai/claude-code-darwin-x64/-/claude-code-darwin-x64-2.1.332.tgz',
      integrity:
        'sha512-i0GV2ejBOeHMXs+XPCd1IaJj1GV3VdZl8hiQD6hLMR/N7f4Nt8q4Edj1GYJCKXPLJa/zsE9Uv6r9rZ/ldVFQPQ==',
      bin: 'package/claude',
      unpackedSize: 397278633,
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
  opencode: {
    'linux-x64': {
      version: '2.4.2',
      tarballUrl: 'https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.2.tgz',
      integrity:
        'sha512-ixF2h06p99LEAreP0DRTqX2IgBLkKNbnRNNrBk0a40k48SVx3l0YxcJOHdoujiXWm97K4LjWXQ7fCS0nHw2lXA==',
      bin: 'package/bin/opencode',
      unpackedSize: 275282331,
    },
    'darwin-arm64': {
      version: '2.4.2',
      tarballUrl:
        'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.4.2.tgz',
      integrity:
        'sha512-vQr0GEmoWTqtd1u0JTmakB9Gy4E1gXGssEPTNc4rJAcXpWhcjnXaDqJ8VgD8cuC/qLz9BTC8aiGhEALMJ32GcA==',
      bin: 'package/bin/opencode',
      unpackedSize: 240164369,
    },
    'darwin-x64': {
      version: '2.4.2',
      tarballUrl: 'https://registry.npmjs.org/@opencode/cli-darwin-x64/-/cli-darwin-x64-2.4.2.tgz',
      integrity:
        'sha512-YaklyUG54X/Y9kouEvlnCzck5xKSb64LWKUMMDt0SZYXGC+St8cHiuBQGV5ovrgmGDmQk0Ao/gjREaT5wxzhsA==',
      bin: 'package/bin/opencode',
      unpackedSize: 242912717,
    },
  },
} as const satisfies Record<EngineName, EngineLockByPlatform>

/** 查询指定引擎在指定平台上的内置锁定条目；不支持该平台时返回 undefined。 */
export function getEngineLockEntry(
  engine: EngineName,
  platform: DevicePlatform | undefined,
): EngineLockEntry | undefined {
  if (!isEnginePlatform(platform)) return undefined
  const table: EngineLockByPlatform = ENGINE_LOCK[engine]
  return table[platform]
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
    engine: engineNameSchema,
    version: z.string().min(1).max(64),
    /** agentConfig.v3：Hub 在线解析的三平台校验条目，供动态版本升级使用。 */
    lockEntry: engineLockEntrySchema.optional(),
  })
  .strict()

export type EnginesEnsureBody = z.infer<typeof enginesEnsureBodySchema>

/** `engines.status`：broker → gateway → UI。 */
export const enginesStatusBodySchema = z.object({ engines: engineStatusMapSchema }).strict()

export type EnginesStatusBody = z.infer<typeof enginesStatusBodySchema>

/**
 * `engines.updateSystem`：gateway → broker。
 * 通知设备触发引擎原生自更新（`claude update` / `codex update` / `opencode upgrade` / `agy update`）；
 * ACK 只表示已受理，进度与最新版本号经 `engines.status` 上报。
 */
export const enginesUpdateSystemBodySchema = z
  .object({
    engine: engineNameSchema,
  })
  .strict()

export type EnginesUpdateSystemBody = z.infer<typeof enginesUpdateSystemBodySchema>

/** 网页登录流程支持的登录方式。 */
export const ENGINE_LOGIN_METHODS = [
  'device',
  'browser',
  'claudeai',
  'console',
  'opencode',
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
    /** 设备码流程的一次性验证码（如 Codex / OpenCode）。 */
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
    engine: engineNameSchema,
    method: engineLoginMethodSchema.optional(),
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
