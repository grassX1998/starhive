import { sameRelease } from '@starhive/launcher/txn'
import { compareSemverStrict, parseSemverStrict, type UpdatePhase } from '@starhive/protocol'

import type { SwitchGuardCheckResult } from './releases/autoUpdateState.js'

/** 接收侧防降级、同版本、版本漂移与冷却/熔断的稳定机读前缀（复用 BAD_REQUEST / CONFLICT）。 */
export const UPDATE_GUARD_REASON_PREFIXES = {
  DOWNGRADE_REJECTED: 'UPDATE_DOWNGRADE_REJECTED',
  ALREADY_AT_VERSION: 'UPDATE_ALREADY_AT_VERSION',
  VERSION_MISMATCH: 'UPDATE_VERSION_MISMATCH',
  COOLDOWN_ACTIVE: 'UPDATE_COOLDOWN_ACTIVE',
  CIRCUIT_OPEN: 'UPDATE_CIRCUIT_OPEN',
} as const

export type UpdateGuardReason =
  (typeof UPDATE_GUARD_REASON_PREFIXES)[keyof typeof UPDATE_GUARD_REASON_PREFIXES]

const GUARD_REASON_VALUES: readonly UpdateGuardReason[] = Object.values(UPDATE_GUARD_REASON_PREFIXES)

/** 从错误消息中提取稳定机读前缀，用于推送侧识别接收侧守卫拒绝原因。 */
export function extractUpdateGuardReason(message: string): UpdateGuardReason | undefined {
  for (const reason of GUARD_REASON_VALUES) {
    if (message.includes(reason)) return reason
  }
  return undefined
}

/** 同一时刻只能有一个升级；不同 updateId 触发时由 client 映射成 CONFLICT。 */
export class UpdateInProgressError extends Error {
  readonly code = 'CONFLICT' as const

  constructor(activeUpdateId: string) {
    super(`another update is in progress: ${activeUpdateId}`)
    this.name = 'UpdateInProgressError'
  }
}

/** updateId/version 不合法，由 client 映射成 BAD_REQUEST。 */
export class UpdateInvalidError extends Error {
  readonly code = 'BAD_REQUEST' as const

  constructor(message: string) {
    super(message)
    this.name = 'UpdateInvalidError'
  }
}

export class UpdateStepError extends Error {
  readonly phase: UpdatePhase

  constructor(phase: UpdatePhase, message: string) {
    super(message)
    this.name = 'UpdateStepError'
    this.phase = phase
  }
}

/** 接收侧热更新守卫拒绝错误：复用协议既有 BAD_REQUEST / CONFLICT 并携带稳定机读前缀。 */
export class UpdateGuardError extends Error {
  readonly code: 'BAD_REQUEST' | 'CONFLICT'
  readonly reason: UpdateGuardReason

  constructor(code: 'BAD_REQUEST' | 'CONFLICT', reason: UpdateGuardReason, detail: string) {
    super(`${reason}: ${detail}`)
    this.name = 'UpdateGuardError'
    this.code = code
    this.reason = reason
  }
}

export interface UpdaterSwitchGuard {
  checkSwitchGuard(
    fromVersion: string,
    targetVersion: string,
    options?: { cooldownMs?: number; nowMs?: number },
  ): SwitchGuardCheckResult
  recordSwitch(
    fromVersion: string,
    targetVersion: string,
    nowMs?: number,
  ): { circuitOpened: boolean; circuitOpenUntil?: string }
  resetSwitchCircuit(): void
}

export function extractVersionFromReleaseRef(ref: string | null): string | undefined {
  if (ref === null) return undefined
  const match = /(?:^|\/)releases\/([^/]+)$/.exec(ref.trim())
  return match?.[1]
}

/** 解析本机生效运行版本：优先显式传入的 currentVersion，其次合法 SemVer 符号链，最后兜底 fallback。 */
export function resolveEffectiveCurrentVersion(
  configured: string | (() => string) | undefined,
  fromRef: string | null,
  fallback: () => string,
): string {
  const explicit = typeof configured === 'function' ? configured() : configured
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim()
  const fromVer = extractVersionFromReleaseRef(fromRef)
  if (fromVer !== undefined && parseSemverStrict(fromVer) !== null) return fromVer
  return fallback()
}

export interface EvaluateIncomingUpdateGuardInput {
  currentVersion: string
  targetVersion: string
  allowDowngrade?: boolean
  expectedFromVersion?: string
  switchGuard?: UpdaterSwitchGuard | null
  cooldownMs?: number
  nowMs: number
}

/**
 * 接收侧 `prepareSwitch` 前统一守卫：
 * 1. 若携带 `expectedFromVersion`，先执行 CAS 版本一致性校验（`CONFLICT` + `UPDATE_VERSION_MISMATCH`）；
 * 2. 严格 SemVer 2.0.0 校验：同版本拒绝（`CONFLICT` + `UPDATE_ALREADY_AT_VERSION`）、降级或非法版本默认拒绝（`BAD_REQUEST` + `UPDATE_DOWNGRADE_REJECTED`）；
 * 3. 仅显式 `allowDowngrade: true` 允许回滚并重置熔断；常规更新须通过 60s 冷却与 30m 熔断检查。
 */
export function evaluateIncomingUpdateGuard(input: EvaluateIncomingUpdateGuardInput): void {
  const current = input.currentVersion.trim()
  const target = input.targetVersion.trim()
  const allowDowngrade = input.allowDowngrade === true

  if (input.expectedFromVersion !== undefined) {
    const expected = input.expectedFromVersion.trim()
    const matches = current === expected || compareSemverStrict(current, expected) === 0
    if (!matches) {
      throw new UpdateGuardError(
        'CONFLICT',
        UPDATE_GUARD_REASON_PREFIXES.VERSION_MISMATCH,
        `expected current version ${expected}, actual ${current}`,
      )
    }
  }

  const cmp = compareSemverStrict(target, current)
  if (cmp === 0) {
    throw new UpdateGuardError(
      'CONFLICT',
      UPDATE_GUARD_REASON_PREFIXES.ALREADY_AT_VERSION,
      `already running target version ${current}`,
    )
  }
  if (cmp === null) {
    throw new UpdateGuardError(
      'BAD_REQUEST',
      UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED,
      `cannot compare non-semver versions ${current} -> ${target}`,
    )
  }
  if (cmp < 0 && !allowDowngrade) {
    throw new UpdateGuardError(
      'BAD_REQUEST',
      UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED,
      `refusing downgrade from ${current} to ${target} without allowDowngrade: true`,
    )
  }

  if (input.switchGuard === undefined || input.switchGuard === null) return
  if (allowDowngrade) {
    input.switchGuard.resetSwitchCircuit()
    return
  }

  const check = input.switchGuard.checkSwitchGuard(current, target, {
    ...(input.cooldownMs !== undefined ? { cooldownMs: input.cooldownMs } : {}),
    nowMs: input.nowMs,
  })
  if (!check.allowed) {
    const reason = check.reason ?? UPDATE_GUARD_REASON_PREFIXES.CIRCUIT_OPEN
    throw new UpdateGuardError('CONFLICT', reason, check.detail ?? reason)
  }
}

export interface VerifyPreSwitchConsistencyInput {
  root: string
  expectedFromRef: string
  actualFromRef: string | null
  expectedFromVersion: string
  actualCurrentVersion: string
  targetVersion: string
  allowDowngrade?: boolean
}

/**
 * `switchCurrent` 前复核磁盘 `current` 符号链与运行版本一致性，防止下载/排空窗口发生漂移或降级。
 */
export function verifyPreSwitchConsistency(input: VerifyPreSwitchConsistencyInput): void {
  if (input.actualFromRef === null || !sameRelease(input.root, input.actualFromRef, input.expectedFromRef)) {
    throw new UpdateStepError(
      'switching',
      `${UPDATE_GUARD_REASON_PREFIXES.VERSION_MISMATCH}: current symlink drifted from ${input.expectedFromRef} to ${input.actualFromRef ?? 'null'} before switch`,
    )
  }
  const versionMatches =
    input.actualCurrentVersion.trim() === input.expectedFromVersion.trim() ||
    compareSemverStrict(input.actualCurrentVersion, input.expectedFromVersion) === 0
  if (!versionMatches) {
    throw new UpdateStepError(
      'switching',
      `${UPDATE_GUARD_REASON_PREFIXES.VERSION_MISMATCH}: running version drifted from ${input.expectedFromVersion} to ${input.actualCurrentVersion} before switch`,
    )
  }
  const cmp = compareSemverStrict(input.targetVersion, input.actualCurrentVersion)
  if (cmp === 0) {
    throw new UpdateStepError(
      'switching',
      `${UPDATE_GUARD_REASON_PREFIXES.ALREADY_AT_VERSION}: already running target version ${input.actualCurrentVersion}`,
    )
  }
  if (cmp === null || (cmp < 0 && input.allowDowngrade !== true)) {
    throw new UpdateStepError(
      'switching',
      `${UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED}: pre-switch guard rejected ${input.actualCurrentVersion} -> ${input.targetVersion}`,
    )
  }
}
