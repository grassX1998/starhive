/**
 * Device workspace shared helpers (WP10).
 *
 * Formatting here is deliberately presentation-only: numbers arrive as
 * `state + latest` from control, and missing/stale/offline values are never
 * coerced to zero. All identity/authority facts stay server-side.
 *
 * @module @starhive/web/views/device/common
 */
import { StarhiveApiError } from '../../api/client'
import type {
  DeviceMetricsView,
  DeviceV2View,
  MetricsPayloadView,
  ToolStatusView,
} from '../../api/types'

/** One idempotency key for a mutating call; bounded like the control schema. */
export function newRequestKey(prefix: string): string {
  return `${prefix}-${globalThis.crypto.randomUUID()}`
}

export function errorCodeOf(error: unknown): string {
  return error instanceof StarhiveApiError ? error.code : 'ERROR'
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Stable user-facing copy; raw SSH/terminal output is never shown. */
const LEGACY_ERROR_COPY: Record<string, string> = {
  DEVICE_PENDING: '设备待审批，尚不能使用工作区或终端',
  DEVICE_OFFLINE: '设备离线，输入与目录不可用',
  DEVICE_REVOKED: '设备已撤销',
  IDENTITY_MISMATCH: '证书指纹不匹配，不能批准',
  REVISION_CONFLICT: '审批 revision 已变化，请刷新后重新核对',
  PATH_DENIED: '目录不在允许范围内',
  PATH_CHANGED: '目录身份已变化，请重新选择',
  WORKSPACE_NOT_FOUND: '工作区不存在或已失效',
  OPERATION_NOT_FOUND: '操作信息已丢失（control 可能重启）；已回退到会话列表刷新，不会自动重发',
  OPERATION_UNCERTAIN: '操作结果不确定，需人工核对',
  AGENT_INSTANCE_UNKNOWN: '会话实例未知；请先刷新列表再操作',
  AGENT_DEFINITION_NOT_FOUND: '没有可用的 tty Agent 定义',
  TOOLCHAIN_UNAVAILABLE: '工具链不可用，创建失败',
  MIRROR_UNSUPPORTED: '该外部会话不支持只读镜像',
  TRANSPORT_UNSUPPORTED: '当前通道不支持该操作',
  TIMEOUT: '请求超时',
  OPERATION_CONFLICT: '同一操作正在进行，请等待结果',
  stale_connection_epoch: '连接已换代，请重新连接终端',
  agent_session_not_found: '会话发现结果已过期，请刷新会话列表',
  generation_mismatch: '会话 generation 已变化，请刷新会话列表',
  device_offline: '设备离线，不能连接终端',
  policy_denied: '当前身份无权执行该操作',
  NOT_IMPLEMENTED: '后端尚未提供该能力',
}

/**
 * Stable title/copy for device governance, enrollment and OTA failures.
 * Unknown server codes never fall back to `error.message`: raw transport or
 * SSH output must stay in controlled diagnostics, not the product error card.
 */
const DEVICE_ERROR_COPY: Record<string, { readonly title: string; readonly copy: string }> = {
  REVISION_CONFLICT: {
    title: '审批信息已变化',
    copy: '设备审批版本已更新。请刷新后重新核对目标，不会使用旧 expectedRevision 自动重发。',
  },
  IDENTITY_MISMATCH: {
    title: '证书指纹不匹配',
    copy: '提交的 SPKI 与当前登记身份不一致，未执行批准。请刷新登记信息后重新核对。',
  },
  DEVICE_PENDING: {
    title: '设备仍待审批',
    copy: '该设备尚未获得业务授权，当前操作不能继续。',
  },
  DEVICE_OFFLINE: {
    title: '设备离线',
    copy: '设备当前不在线；控制面授权撤销仍可提交，其余远端操作暂不可用。',
  },
  DEVICE_REVOKED: {
    title: '设备授权已撤销',
    copy: '控制面已阻断该身份的业务准入，不能继续操作。',
  },
  ENROLLMENT_UNAVAILABLE: {
    title: '当前不能生成入域命令',
    copy: '缺少有效的 gateway route 或可安装的初始 release；请先检查连接路径与发布目录。',
  },
  TICKET_ALREADY_REVEALED: {
    title: '令牌命令已展示过一次',
    copy: '命令只允许展示一次。已复制的命令仍可在到期前使用；需要新命令时请先撤销旧令牌再重新生成。',
  },
  TICKET_INVALID: {
    title: '令牌已失效',
    copy: '令牌已过期、已撤销或已被使用，不能再次生成命令。终态不可逆，请重新生成。',
  },
  RATE_LIMITED: {
    title: '请求过于频繁',
    copy: '入域命令生成已被限流，请稍后重试；不要连续重复提交。',
  },
  OPERATION_BUSY: {
    title: '操作被阻断',
    copy: '已有维护操作占用槽位，或 purge 的实时引用检查未通过；未删除任何数据。请刷新后核对，不盲目重发。',
  },
  OPERATION_BLOCKED: {
    title: 'purge 请求被拒绝',
    copy: '仍有活跃受管会话、进程或 socket 引用该安装，未删除任何数据。可改为保留数据卸载，不自动终止会话。',
  },
  OPERATION_CONFLICT: {
    title: '请求冲突',
    copy: '同一 requestKey 已被不同内容使用，未执行本次操作。请刷新后重试。',
  },
  OPERATION_UNCERTAIN: {
    title: '操作结果不确定',
    copy: '未获得明确结果，不能盲目重发；请先核对设备本地与此前操作记录。',
  },
  OPERATION_NOT_FOUND: {
    title: '操作信息已丢失',
    copy: '控制面可能已重启，无法确认该操作；不会自动重发。请刷新设备状态。',
  },
  MAINTENANCE_NOT_READY: {
    title: '维护连接未就绪',
    copy: '设备的 supervisor 维护通道尚未完成握手，暂不能下发维护命令。',
  },
  MAINTENANCE_NOT_SUPPORTED: {
    title: '维护能力不可用',
    copy: '该安装未声明 OTA 维护能力，或当前版本不支持；请先在设备本地迁移。',
  },
  ROLLBACK_INCOMPATIBLE: {
    title: '回滚目标不兼容',
    copy: '上一已验证 release 不满足当前设备的兼容范围，未执行回滚，也未改动数据。',
  },
  RECOVERY_REQUIRED: {
    title: '需要人工恢复',
    copy: '操作记录与设备本地事实不一致；保持维护占用，先在设备本地核对后再执行已确认的恢复方案。',
  },
  MANUAL_RECOVERY_REQUIRED: {
    title: '需要人工恢复',
    copy: '该操作不能自动重试；请核对设备本地记录、current/previous 与实际进程。',
  },
  ARTIFACT_DIGEST_MISMATCH: {
    title: '制品校验失败',
    copy: '下载或安装文件与已发布 manifest 不一致，已停止本次操作。',
  },
  REQUEST_TOO_LARGE: {
    title: '请求内容过大',
    copy: '提交内容超过限制，未执行操作。',
  },
  TIMEOUT: {
    title: '请求超时',
    copy: '未在限定时间内获得结果；结果可能不确定，请先刷新核对，不要盲目重发。',
  },
}

export interface ErrorDetail {
  readonly code: string
  readonly title: string
  readonly copy: string
}

/** Only well-formed machine codes reach the error card. */
function sanitizedCode(code: string): string {
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'REQUEST_FAILED'
}

export function errorDetailOfCode(code: string): ErrorDetail {
  const known = DEVICE_ERROR_COPY[code]
  if (known !== undefined) return { code, title: known.title, copy: known.copy }
  return { code: sanitizedCode(code), title: '操作未完成', copy: '暂时无法完成此操作，请稍后重试。' }
}

export function errorDetailOf(error: unknown): ErrorDetail {
  const raw = errorCodeOf(error)
  const known = DEVICE_ERROR_COPY[raw]
  if (known !== undefined) return { code: raw, title: known.title, copy: known.copy }
  if (error instanceof StarhiveApiError) {
    return { code: sanitizedCode(raw), title: '操作未完成', copy: '暂时无法完成此操作，请稍后重试。' }
  }
  // Local preflight guards are not server output; their message is safe to show.
  return { code: 'REQUEST_FAILED', title: '操作未完成', copy: errorMessageOf(error) }
}

export function describeError(error: unknown): string {
  const code = errorCodeOf(error)
  const legacy = LEGACY_ERROR_COPY[code]
  if (legacy !== undefined) return legacy
  if (error instanceof StarhiveApiError) {
    const detail = errorDetailOf(error)
    return `${detail.title}：${detail.copy}`
  }
  return errorMessageOf(error)
}

export function isPathFailure(error: unknown): boolean {
  const code = errorCodeOf(error)
  return (
    code === 'PATH_CHANGED' ||
    code === 'PATH_DENIED' ||
    code === 'WORKSPACE_NOT_FOUND' ||
    code === 'PATH_NOT_FOUND'
  )
}

export function shortId(value: string): string {
  if (value.length <= 14) return value
  return `${value.slice(0, 6)}…${value.slice(-4)}`
}

export function formatAge(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${Math.round(value)}%`
}

/** Human bytes from the node's decimal string; `—` when unknown. */
export function formatBytes(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let index = 0
  let scaled = bytes
  while (scaled >= 1024 && index < units.length - 1) {
    scaled /= 1024
    index += 1
  }
  const digits = scaled >= 100 || index === 0 ? 0 : 1
  return `${scaled.toFixed(digits)} ${units[index]}`
}

export function percentageOf(used: string | null, total: string | null): number | null {
  if (used === null || total === null) return null
  const u = Number(used)
  const t = Number(total)
  if (!Number.isFinite(u) || !Number.isFinite(t) || t <= 0) return null
  return (u / t) * 100
}

export function latestMetrics(device: DeviceV2View): MetricsPayloadView | null {
  return device.metrics.latest?.value ?? null
}

export function toolOf(
  device: DeviceV2View,
  kind: 'claude' | 'codex',
): ToolStatusView | undefined {
  return device.tools.find((tool) => tool.kind === kind)
}

export function authLabel(tool: ToolStatusView | undefined, ready: boolean): string {
  if (tool === undefined) return '未检查'
  if (ready) return '尚未检查'
  if (!tool.installed) return '未安装'
  if (tool.authState === 'configured') return '已配置'
  if (tool.authState === 'login_required') return '待登录'
  return '未知'
}

export function modelLabel(tool: ToolStatusView | undefined): string {
  if (tool === undefined) return '未验证'
  if (tool.modelConnectivity === 'verified') return '已验证'
  if (tool.modelConnectivity === 'failed') return '调用失败'
  return '模型调用未验证'
}

export function metricsLabel(metrics: DeviceMetricsView): string {
  switch (metrics.state) {
    case 'fresh':
      return metrics.latest === null ? '无样本' : `采样于 ${formatAge(metrics.latest.ageMs)}`
    case 'stale':
      return metrics.latest === null
        ? '指标过期'
        : `指标过期 · ${formatAge(metrics.latest.ageMs)}（保留旧值）`
    case 'offline':
      return '离线 · 保留最后样本'
    default:
      return '无指标样本（在线）'
  }
}

export function phaseLabel(device: DeviceV2View): string {
  if (device.approval.state !== 'approved') {
    const labels = {
      pending: '待审批',
      rejected: '已拒绝',
      revoked: '已撤销',
      approved: '已批准',
    } as const
    return labels[device.approval.state]
  }
  if (!device.online) return '离线'
  return device.connection.phase === 'active' ? '在线' : '已连接未就绪'
}
