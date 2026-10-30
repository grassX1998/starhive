/**
 * `starhive-sessions-mgmt` — 会话管理元数据与 7 天自动归档
 * （docs/21 §1.3「会话管理」）。
 *
 * 运行时依赖只有单写者 store 与 DSH 适配层 dshkit：原生列表、pin/归档集合
 * 全部经 `starhive.dshkit`，本插件只拥有 sm_* 三张表和扫描器。定时 tick
 * 默认 30s；启动先补跑一轮，失败记日志、下一轮重试，卸载清理定时器。
 * 测试可把 `tickIntervalMs` 设为 0 关闭定时器，直接调 `scanOnce()`。
 *
 * @module @starhive/control/sessions-mgmt
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SERVICE_NAME as DSHKIT_SERVICE } from '../core/dshkit/index.js'
import type { DshKitService } from '../core/dshkit/index.js'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { SessionsMgmtService } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-sessions-mgmt'

/** 依赖 store（元数据）与 dshkit（原生会话列表/pin/归档）。 */
export const inject = [STORE_SERVICE, DSHKIT_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.sessions-mgmt'

/**
 * Plugin config. `tickIntervalMs` drives the auto-archive scanner; 0 disables
 * the timer for deterministic tests and manual drive.
 */
export interface Config {
  tickIntervalMs?: number
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  tickIntervalMs: Schema.number()
    .default(30_000)
    .description('auto-archive scan interval in milliseconds; 0 disables the timer'),
})

function logScanFailure(ctx: Context, phase: string, error: unknown): void {
  ctx.logger.warn(
    `[starhive-sessions-mgmt] ${phase} failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  )
}

/** Plugin entry: expose `starhive.sessions-mgmt`, catch up once, then tick. */
export function apply(ctx: Context, config: Config = {}): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-sessions-mgmt requires the "${STORE_SERVICE}" service`)
  }
  const dshkit = ctx.get(DSHKIT_SERVICE) as DshKitService | undefined
  if (dshkit === undefined) {
    throw new Error(`starhive-sessions-mgmt requires the "${DSHKIT_SERVICE}" service`)
  }

  const service = new SessionsMgmtService({ store, dshkit })
  ctx.provide(provide, service)

  // Startup catch-up: one pass immediately; a failure is logged, and the next
  // tick retries. The scan is async (host list read), so it is not awaited here.
  void service.scanOnce().catch((error: unknown) => logScanFailure(ctx, 'startup scan', error))

  const tick = config.tickIntervalMs ?? 30_000
  if (tick > 0) {
    const timer = setInterval(() => {
      void service.scanOnce().catch((error: unknown) => logScanFailure(ctx, 'scan tick', error))
    }, tick)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    ctx.effect(() => () => clearInterval(timer))
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.sessions-mgmt': SessionsMgmtService
  }
}

export {
  AUTO_ARCHIVE_INTERVAL_MS,
  SESSIONS_MGMT_ACTOR,
  SessionsMgmtService,
} from './service.js'
export { SessionsMgmtError, type SessionsMgmtErrorCode } from './errors.js'
export {
  SESSIONS_MGMT_MIGRATIONS,
  SESSIONS_MGMT_REPOSITORY,
  SESSIONS_MGMT_STATEMENTS,
  SM_CLOCK_RESETS_TABLE,
  SM_PROJECTS_TABLE,
  SM_SESSION_PROJECT_TABLE,
  type SessionsMgmtStatementName,
} from './repository.js'
export type {
  AutoArchiveFailure,
  AutoArchiveScanReport,
  AutoArchiveSkip,
  AutoArchiveSkipReason,
  ClockResetKind,
  ClockResetRecord,
  ClockResetTimes,
  ManagedProject,
  ManagedSession,
  SessionsMgmtDshPort,
  SessionsMgmtOptions,
  SetSessionProjectResult,
  UpsertManagedProjectInput,
  UpsertManagedProjectResult,
} from './types.js'
