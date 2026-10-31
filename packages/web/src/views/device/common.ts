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
 * Stable title/copy for the SSH registration and credential flow (demo v1 §05).
 * Unknown server codes never fall back to `error.message`: raw SSH output must
 * stay in controlled diagnostics, not the product error card.
 */
const SSH_ERROR_COPY: Record<string, { readonly title: string; readonly copy: string }> = {
  TARGET_ALREADY_REGISTERED: {
    title: '该 SSH 目标已注册',
    copy: '该 IP、端口和用户名对应的设备已存在，请打开已有设备继续操作。',
  },
  INSTALL_SLOT_CONFLICT: {
    title: '安装目录已被其他设备占用',
    copy: '目标机的安装目录属于其他设备身份，已停止部署并拒绝覆盖。请核对目标机器及现有安装。',
  },
  SSH_AUTH_FAILED: {
    title: 'SSH 身份验证失败',
    copy: '密码错误或已失效，请重新提供密码后重试部署。',
  },
  AUTH_FAILED: {
    title: 'SSH 身份验证失败',
    copy: '密码错误或已失效，请重新提供密码后重试部署。',
  },
  HOST_KEY_CHANGED: {
    title: 'SSH 主机密钥已变化',
    copy: '当前主机密钥与首次连接记录不一致，已在发送密码前拒绝连接。请联系目标机管理员核对变化。',
  },
  OPERATION_BUSY: {
    title: '暂时无法清除 SSH 凭据',
    copy: '该设备有正在进行的部署，凭据未清除。请等待部署结束后重试。',
  },
  CREDENTIAL_REQUIRED: {
    title: '部署需要 SSH 密码',
    copy: 'SSH 凭据已清除或当前不可用。请为此设备重新提供密码，无需重新注册。',
  },
  CREDENTIAL_NOT_APPLICABLE: {
    title: '该设备不使用保存的 SSH 密码',
    copy: '该设备使用密钥认证，没有可更新的密码凭据。',
  },
  CREDENTIAL_CORRUPT: {
    title: '保存的 SSH 密码无法使用',
    copy: '保存的密码无法解密或已损坏，请重新提供密码。',
  },
  CREDENTIAL_KEY_UNAVAILABLE: {
    title: '凭据密钥不可用',
    copy: '控制面无法读取凭据密钥，保存的密码暂时无法解密；请联系管理员。',
  },
  SSH_PASS_UNAVAILABLE: {
    title: 'SSH 密码认证不可用',
    copy: '当前控制面环境缺少密码认证所需组件，暂时不能执行密码部署。',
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
  const known = SSH_ERROR_COPY[code]
  if (known !== undefined) return { code, title: known.title, copy: known.copy }
  return { code: sanitizedCode(code), title: '操作未完成', copy: '暂时无法完成此操作，请稍后重试。' }
}

export function errorDetailOf(error: unknown): ErrorDetail {
  const raw = errorCodeOf(error)
  const known = SSH_ERROR_COPY[raw]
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

/** `user@[v6]:port`; IPv6 literals keep brackets. */
export function sshTargetLabel(target: {
  readonly host: string
  readonly port: number
  readonly username: string
}): string {
  const host = target.host.includes(':') ? `[${target.host}]` : target.host
  return `${target.username}@${host}:${target.port}`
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
