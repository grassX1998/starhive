/**
 * @starhive/control — `core/dshkit` Cordis 插件入口（docs/21 §4.7）。
 *
 * dshkit 是 DSH API 漂移防线：session create/resume/read、prompt、cancel、
 * 工具注册、客户端 slot 全部收口到 `DshDriver` 之后。升级门禁 = 本目录的
 * 驱动契约测试 + lockfile + `docs/evidence/m1-rv4/run.sh` 的真实驱动打点。
 *
 * 插件契约与 `@starhive/contracts` 一致（named `name`/`inject`/`Config`/`apply`，
 * ESM，cordis + schemastery peer）。运行时不 import 任何 `@deepseek-ai/dsh-*`：
 * 宿主服务面以结构化类型从 `ctx` 读取（见 `dsh-driver.ts`）。
 *
 * @module @starhive/control/core/dshkit
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { createDshDriver, DshDriverImpl, type DshHostLike } from './dsh-driver.js'
import { DshKitService } from './service.js'

/** Cordis 插件名，供 loader 诊断与 profile 行引用。 */
export const name = 'starhive-dshkit'

/**
 * 依赖的 DSH 宿主服务；缺任一项即不激活（fail-fast，不静默降级）。
 * 键名取自 DSH 各自的模块声明
 * （agents/sessionPersistence/sessionController/workspaceRegistry/tools）。
 */
export const inject: string[] = [
  'agents',
  'sessionPersistence',
  'sessionController',
  'workspaceRegistry',
  'tools',
]

/** Cordis 服务键。 */
export const SERVICE_NAME = 'starhive.dshkit'

/** 插件配置。 */
export interface Config {
  /** prompt 等待回合结束的默认超时（毫秒）。 */
  promptTimeoutMs?: number
  /** transcript 默认页大小。 */
  pageSize?: number
}

/** Schemastery 校验器。 */
export const Config: Schema<Config> = Schema.object({
  promptTimeoutMs: Schema.number().required(false).description('prompt turn/end timeout in ms'),
  pageSize: Schema.number().required(false).description('default transcript page size'),
})

/**
 * 插件入口：用宿主 `ctx` 构造真实驱动，暴露 `starhive.dshkit`，卸载时释放
 * 全部活会话。
 */
export function apply(ctx: Context, config: Config = {}): void {
  const host = ctx as unknown as DshHostLike
  const driver = createDshDriver(host, {
    ...(config.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: config.promptTimeoutMs }),
  })
  const service = new DshKitService({
    driver,
    ...(config.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: config.promptTimeoutMs }),
    ...(config.pageSize === undefined ? {} : { pageSize: config.pageSize }),
  })
  ctx.provide(SERVICE_NAME, service)
  ctx.effect(() => () => service.shutdown())
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.dshkit': DshKitService
  }
}

export { DshKitService, DshDriverImpl, createDshDriver }
export type { DshHostLike, DshDriverOptions } from './dsh-driver.js'
export { DshKitError, isDshKitError } from './errors.js'
export type { DshKitErrorCode } from './errors.js'
export type {
  DshCancelObservation,
  DshCreateSessionOptions,
  DshDriver,
  DshEvent,
  DshPromptOptions,
  DshPromptOutcome,
  DshResumeSessionOptions,
  DshSessionHandle,
  DshSessionStat,
  DshSessionSummary,
  DshToolDefinition,
  DshToolDisposer,
  DshToolRegistrationOptions,
  DshTranscriptPage,
  DshTurnEndReason,
} from './types.js'
export type {
  ArchiveRecord,
  DshKitOptions,
  DshKitSession,
  PromptInput,
  PromptResult,
  TranscriptCatchUp,
  TranscriptPage,
} from './service.js'
