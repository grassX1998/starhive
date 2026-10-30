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
export function describeError(error: unknown): string {
  const code = errorCodeOf(error)
  const copy: Record<string, string> = {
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
  return copy[code] ?? errorMessageOf(error)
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
