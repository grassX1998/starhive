import { z } from 'zod'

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
export const ENGINE_NAMES = ['claude', 'codex', 'opencode', 'agy'] as const

export const engineNameSchema = z.enum(ENGINE_NAMES)

export type EngineName = z.infer<typeof engineNameSchema>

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

/** 引擎安装制品覆盖的平台；复用 platform.ts 的唯一设备平台定义。 */
export const ENGINE_PLATFORMS = DEVICE_PLATFORMS

export const enginePlatformSchema = z.enum(ENGINE_PLATFORMS)

export type EnginePlatform = DevicePlatform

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

/** base64 解码后的原始字节数（调用前需通过 base64 正则校验）。 */
function base64DecodedBytes(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return (value.length / 4) * 3 - padding
}

/** sha512 SRI：`sha512-` + base64 摘要，解码后必须正好 64 字节。 */
export const integritySchema = z
  .string()
  .regex(/^sha512-[A-Za-z0-9+/]+={0,2}$/, 'integrity must be a sha512 SRI string')
  .refine(value => base64DecodedBytes(value.slice('sha512-'.length)) === 64, {
    message: 'sha512 integrity must decode to 64 bytes',
  })

/** 锁定清单条目。bin 为包内相对路径（npm tarball 解包后的路径）。 */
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
      .refine(value => value.startsWith('https://registry.npmjs.org/'), {
        message: 'tarballUrl must be on https://registry.npmjs.org/',
      }),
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

/**
 * 引擎锁定清单：三个托管引擎 × 三个平台（系统引擎不进锁表）。数值来自 `npm view <pkg>@<ver> dist --json`
 * 现场核对（2026-11-21）。本常量编进已签名的 broker 制品；gateway 只下发
 * `engines.ensure{engine, version}`，broker 只接受与自己锁表一致的版本。
 */
export const ENGINE_LOCK = {
  claude: {
    'linux-x64': {
      version: '2.1.330',
      tarballUrl:
        'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.330.tgz',
      integrity: 'sha512-9Gn+V7DtJ8M1nztP9CeDVl9g3RtrepI7rOFTyPRRnZe8D6zebIHKmC7OvBauucuAP0X0k85SDN/LPVZyjsGezQ==',
      bin: 'package/claude',
      unpackedSize: 381121626,
    },
    'darwin-arm64': {
      version: '2.1.330',
      tarballUrl:
        'https://registry.npmjs.org/@anthropic-ai/claude-code-darwin-arm64/-/claude-code-darwin-arm64-2.1.330.tgz',
      integrity:
        'sha512-rgzAjrRJJsIdZXGF9CCFFbURxKuJNobRr+krV3dNmqNJWIws74rLD0CABe4+nXlx/9WwRECTrveprWB96mubqw==',
      bin: 'package/claude',
      unpackedSize: 363856385,
    },
    'darwin-x64': {
      version: '2.1.330',
      tarballUrl:
        'https://registry.npmjs.org/@anthropic-ai/claude-code-darwin-x64/-/claude-code-darwin-x64-2.1.330.tgz',
      integrity:
        'sha512-XenTNj2zXaFrnLmf47n25vChfFhlfeyaAR/vW5SFsEnLGwd2U1vDUY97+5etHBZu3xWBnlK8HhBVxzRi9YTUDw==',
      bin: 'package/claude',
      unpackedSize: 378708153,
    },
  },
  codex: {
    'linux-x64': {
      version: '0.162.1',
      tarballUrl: 'https://registry.npmjs.org/@openai/codex/-/codex-0.162.1-linux-x64.tgz',
      integrity:
        'sha512-cjK2mdHIfEepZ1lQ1MX3aTQC+8ncIsvnacl/6vI2dIIcfP8/MrhTQ2+qRlkXFNDzJSj1d36quIszP+3/4CUJWQ==',
      bin: 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
      unpackedSize: 452474258,
    },
    'darwin-arm64': {
      version: '0.162.1',
      tarballUrl:
        'https://registry.npmjs.org/@openai/codex/-/codex-0.162.1-darwin-arm64.tgz',
      integrity:
        'sha512-YVXpg57itBuQxjofay3KDF5UbnZF4Y1ZmNFzUCz0ZQiQN+DndxOjN5V87rnXvPaC4qCPO2El74DzewoBP8JyPQ==',
      bin: 'package/vendor/aarch64-apple-darwin/bin/codex',
      unpackedSize: 338137646,
    },
    'darwin-x64': {
      version: '0.162.1',
      tarballUrl: 'https://registry.npmjs.org/@openai/codex/-/codex-0.162.1-darwin-x64.tgz',
      integrity:
        'sha512-0/WHRhbUnM1wAjfyCO54Q8s4vQRxLVBbqW6XuQf7rZTEMTYPKRIQU9aPeRgjG653ZCSjtBrslWQ+G9urY9CksQ==',
      bin: 'package/vendor/x86_64-apple-darwin/bin/codex',
      unpackedSize: 362231414,
    },
  },
  opencode: {
    'linux-x64': {
      version: '2.2.1',
      tarballUrl: 'https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.2.1.tgz',
      integrity:
        'sha512-ZqNT3vfRDp+/o7plz7X5+Vb5abnxnuflRQwQ2t2sXIaoAd8Lja24D+7z8ruZRN9XfZabUfvBYuDLx4xBuuanfg==',
      bin: 'package/bin/opencode',
      unpackedSize: 246876571,
    },
    'darwin-arm64': {
      version: '2.2.1',
      tarballUrl:
        'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.2.1.tgz',
      integrity:
        'sha512-6MtEHlOHGnl/LDKD0flzN296ZTKwlT+0wiKkxYi/mLi+Tg/1iFq8KH6t08lTq6gF7hlFR9u14U5J7iE6zULJjw==',
      bin: 'package/bin/opencode',
      unpackedSize: 220875569,
    },
    'darwin-x64': {
      version: '2.2.1',
      tarballUrl: 'https://registry.npmjs.org/@opencode/cli-darwin-x64/-/cli-darwin-x64-2.2.1.tgz',
      integrity:
        'sha512-SP7uJ5RLDgATZEOiO618dZvjFZRHDZM5B6GqW+xOVokQMbDUbFq/2lw52ZqQchjI9LRCAmDCArSpIx6a3jhPPQ==',
      bin: 'package/bin/opencode',
      unpackedSize: 234739277,
    },
  },
} as const satisfies Record<ManagedEngine, Record<EnginePlatform, EngineLockEntry>>

/**
 * `engines.ensure`：gateway → broker。
 *
 * - ACK 与 REST ensure 响应只表示「已受理」，不代表安装完成或可用；同一目标的在途请求应合并。
 * - 只有 broker 随后上报的 `engines.status` 中该引擎为 `ready` 才代表可用。
 * - 幂等：只在缺失或版本不一致时安装到 `<root>/engines/<engine>/<version>/`，原子发布；
 *   失败时保留旧版本。broker 只接受与自己锁表一致的版本，其余返回 BAD_REQUEST。
 */
export const enginesEnsureBodySchema = z
  .object({
    engine: managedEngineNameSchema,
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
