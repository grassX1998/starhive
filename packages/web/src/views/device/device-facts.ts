/**
 * Presentation-only projections for Device facts (WP13).
 *
 * Identity, business connection and sample freshness are three independent
 * projections. Nothing here infers "current release is available" from a
 * registered digest, and unknown values are never coerced to zero/online.
 *
 * @module @starhive/web/views/device/device-facts
 */
import type {
  DeploymentOperationView,
  DeviceApprovalState,
  DeviceMetricsView,
  DeviceV2View,
} from '../../api/types'
import { formatAge } from './common'

export const ACTIVE_OTA_STATES: readonly string[] = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'rolling_back',
  'recovery_required',
  'awaiting_final_receipt',
]

export function identityLabel(state: DeviceApprovalState): string {
  switch (state) {
    case 'pending':
      return '待审批'
    case 'approved':
      return '已批准'
    case 'rejected':
      return '申请已拒绝'
    case 'revoked':
      return '授权已撤销'
  }
}

/** `uninstalled` is derived from an authoritative uninstall success fact. */
export interface ConnectionFacts {
  readonly label: string
  readonly active: boolean
  readonly blocked: boolean
}

export function connectionFacts(
  device: DeviceV2View,
  operation?: DeploymentOperationView | null,
): ConnectionFacts {
  if (device.approval.state === 'rejected' || device.approval.state === 'revoked') {
    return { label: '业务权限已阻断', active: false, blocked: true }
  }
  if (operation?.kind === 'uninstall' && operation.state === 'succeeded') {
    return { label: '已卸载 · 业务不可用', active: false, blocked: true }
  }
  if (!device.online) return { label: '设备离线', active: false, blocked: false }
  switch (device.connection.phase) {
    case 'active':
      return { label: '业务 active', active: device.dispatchable, blocked: false }
    case 'ready':
      return { label: '业务未 active', active: false, blocked: false }
    case 'quarantined':
      return { label: '隔离连接 · 无业务权限', active: false, blocked: false }
    case 'disconnected':
      return { label: '未连接', active: false, blocked: false }
  }
}

/** Sample freshness is a separate line; an offline device keeps history only. */
export function sampleLabel(metrics: DeviceMetricsView): string {
  const latest = metrics.latest
  switch (metrics.state) {
    case 'fresh':
      return latest === null ? '无业务指标或业务心跳样本' : `新鲜样本 · 采样于 ${formatAge(latest.ageMs)}`
    case 'stale':
      return latest === null
        ? '指标过期 · 无样本'
        : `历史样本 · ${formatAge(latest.ageMs)}（非实时）`
    case 'offline':
      return latest === null
        ? '无业务指标或业务心跳样本'
        : `历史样本 · ${formatAge(latest.ageMs)}（离线保留，非在线证明）`
    case 'missing':
      return '无业务指标或业务心跳样本'
  }
}


/** Uninstall success removes current; samples are historical, never fresh. */
export function isUninstalledOperation(
  operation?: DeploymentOperationView | null,
): boolean {
  return operation?.kind === 'uninstall' && operation.state === 'succeeded'
}

export function sampleLabelFor(
  device: DeviceV2View,
  operation?: DeploymentOperationView | null,
): string {
  if (isUninstalledOperation(operation)) return '已卸载 · 历史样本仅存档，不刷新业务心跳'
  return sampleLabel(device.metrics)
}

export type InstallStage = 'installing' | 'failed' | 'installed' | 'unknown'

export function installStage(
  device: DeviceV2View,
  operation?: DeploymentOperationView | null,
): InstallStage {
  const state = operation?.state ?? device.deployment.state
  const kind = operation?.kind
  if (state === 'failed' || state === 'rollback_failed') {
    return kind === undefined || kind === 'install' ? 'failed' : 'unknown'
  }
  if (state === 'recovery_required') return 'failed'
  if (state === 'queued' && device.deployment.operationId === undefined) return 'unknown'
  if (
    state === 'queued' ||
    state === 'probing' ||
    state === 'staging' ||
    state === 'verifying' ||
    state === 'installing' ||
    state === 'activating'
  ) {
    return 'installing'
  }
  return 'installed'
}

export function installLabel(stage: InstallStage): string {
  switch (stage) {
    case 'installing':
      return '正在安装文件'
    case 'failed':
      return '安装失败，尚未完成'
    case 'installed':
      return '安装文件已就位'
    case 'unknown':
      return '安装进度未知'
  }
}

/** Pending copy/actions for one registration, derived from real facts only. */
export interface PendingRegistrationFacts {
  /** Migrated old row: no authoritative fingerprint and never an operation. */
  readonly legacy: boolean
  readonly heading: string
  readonly fingerprintTitle: string
  readonly fingerprintCopy: string
  readonly checkDisabled: boolean
  readonly approveDisabled: boolean
  readonly rejectDisabled: boolean
}

/**
 * Legacy registrations (migrated rows with no SPKI and no operation) are never
 * going to connect; call them "旧登记" and keep reject available. A new pending
 * row that merely lacks a fingerprint is not called legacy.
 */
export function pendingRegistrationFacts(
  device: DeviceV2View,
  operation?: DeploymentOperationView | null,
): PendingRegistrationFacts {
  const stage = installStage(device, operation)
  const legacy =
    device.approval.state === 'pending' &&
    device.identity.spkiSha256 === undefined &&
    device.deployment.operationId === undefined
  const missing = device.identity.spkiSha256 === undefined
  const heading =
    stage === 'installing'
      ? '设备已申领身份，安装仍在进行'
      : stage === 'failed'
        ? '安装失败，设备仍待审批'
        : legacy
          ? '尚无安装/连接事实'
          : '安装完成，不代表可以使用'
  return {
    legacy,
    heading,
    fingerprintTitle: legacy ? '旧登记尚无权威指纹' : '缺少权威指纹',
    fingerprintCopy: legacy
      ? '该登记尚未以新架构连接、没有权威指纹；不再使用的旧登记可以拒绝。'
      : '不能批准或复制；请刷新登记信息。',
    checkDisabled: missing,
    approveDisabled: missing,
    rejectDisabled: false,
  }
}

/** Approval also requires the explicit fingerprint checkbox, never prechecked. */
export function canApprovePending(
  facts: PendingRegistrationFacts,
  checked: boolean,
  busy: boolean,
): boolean {
  return !facts.approveDisabled && checked && !busy
}

/** Registered digest is not proof of active business. */
export function registeredVersionLabel(device: DeviceV2View, active: boolean): string {
  if (device.deployment.releaseDigest === undefined) return '未登记业务 current'
  return active ? '业务当前 active · 登记摘要可查' : '仅展示登记版本，不代表当前已激活或可用'
}

export function isSlotOccupied(
  device: DeviceV2View,
  operation?: DeploymentOperationView | null,
): boolean {
  if (device.deployment.operationId === undefined) return false
  const state = operation?.state ?? device.deployment.state
  return ACTIVE_OTA_STATES.includes(state)
}

export type CapabilityFact = 'supported' | 'unsupported' | 'unknown'
export type ReadyFact = 'ready' | 'not-ready'

export interface MaintenanceGate {
  readonly allowed: boolean
  readonly reason: string
  /** Explicit false blocks; an unadvertised capability is unknown, not true. */
  readonly capability: CapabilityFact
  /** Server-projected maintenance readiness (unknown → online proxy). */
  readonly readiness: ReadyFact
  readonly slot: 'free' | 'occupied'
  readonly slotInstall: boolean
}

/**
 * Maintenance authorization is `approved AND ready AND capability AND free
 * slot` (AND, never OR). Business `active` is deliberately not required: the
 * supervisor may repair a broker that is not active. The final authority stays
 * server-side; this projection only disables UI actions early.
 */
export function maintenanceGate(
  device: DeviceV2View,
  operation?: DeploymentOperationView | null,
): MaintenanceGate {
  const capabilities = device.capabilities
  const capability: CapabilityFact =
    capabilities['ota'] === false || capabilities['maintenance'] === false
      ? 'unsupported'
      : capabilities['ota'] === true ||
          capabilities['maintenance'] === true ||
          (typeof capabilities['maintenance'] === 'object' &&
            capabilities['maintenance'] !== null)
        ? 'supported'
        : 'unknown'
  const explicitReady =
    typeof device.maintenanceReady === 'boolean'
      ? device.maintenanceReady
      : typeof capabilities['maintenanceReady'] === 'boolean'
        ? capabilities['maintenanceReady']
        : typeof capabilities['maintenance'] === 'object' &&
            capabilities['maintenance'] !== null &&
            typeof (capabilities['maintenance'] as { ready?: unknown }).ready === 'boolean'
          ? (capabilities['maintenance'] as { ready: boolean }).ready
          : undefined
  const readiness: ReadyFact =
    explicitReady === undefined ? (device.online ? 'ready' : 'not-ready') : explicitReady ? 'ready' : 'not-ready'
  const occupied = isSlotOccupied(device, operation)
  const slot = occupied ? 'occupied' : 'free'
  const slotInstall = occupied && (operation?.kind === undefined || operation.kind === 'install')

  let reason = ''
  if (device.approval.state !== 'approved') {
    reason = '设备须先获得批准；拒绝与撤销身份不允许维护'
  } else if (capability === 'unsupported') {
    reason = '此安装尚不支持 OTA，请先在设备本地迁移'
  } else if (capability === 'unknown') {
    reason = '设备未声明 OTA 维护能力，当前接口无法确认；暂不能发起维护操作'
  } else if (readiness !== 'ready') {
    reason = '维护连接尚未就绪；不以业务连接代替维护能力'
  } else if (occupied) {
    reason = slotInstall
      ? '首次初始化操作仍占用槽位，等待其权威结果'
      : '已有维护操作占用槽位，请查看原操作'
  }

  return {
    allowed: reason.length === 0,
    reason,
    capability,
    readiness,
    slot,
    slotInstall,
  }
}

/** Self-reported facts are for recognition only, never the approval basis. */
export function selfReportedFacts(device: DeviceV2View): readonly { label: string; value: string }[] {
  const capabilities = device.capabilities
  const value = (key: string): string => {
    const raw = capabilities[key]
    return typeof raw === 'string' && raw.length > 0 ? raw : '—'
  }
  return [
    { label: '名称', value: device.name },
    { label: '系统', value: value('os') },
    { label: '体系结构', value: value('arch') },
    { label: '运行角色', value: value('role') },
  ]
}

export function heartbeatLabel(device: DeviceV2View): string {
  if (device.lastSeenAt === undefined) return '尚无心跳'
  const age = Date.now() - new Date(device.lastSeenAt).getTime()
  if (!Number.isFinite(age) || age < 0) return '心跳时间未知'
  return `最后心跳 · ${formatAge(age)}`
}

/**
 * Revoke is available only for an approved identity and does not depend on
 * online state, maintenance readiness or OTA capability.
 */
export function revokeAvailability(device: DeviceV2View): {
  readonly allowed: boolean
  readonly reason: string
  readonly expectedRevision: number
} {
  if (device.approval.state !== 'approved') {
    return {
      allowed: false,
      reason: '只有 approved 设备使用撤销授权；pending 请使用拒绝申请。',
      expectedRevision: device.approval.revision,
    }
  }
  return { allowed: true, reason: '', expectedRevision: device.approval.revision }
}

/** A stale expectedRevision never authorizes an optimistic revoke. */
export function revokeHasConflict(
  expectedRevision: number,
  currentRevision: number,
): boolean {
  return expectedRevision !== currentRevision
}
