import type {
  DeviceSummary,
  ExecExitReason,
  ProtocolError,
  SessionInfo,
  SessionKind,
  TermClosedReason,
  UpdateRecord,
  UpdateStatus,
} from '@starhive/protocol'

/**
 * 文案映射（DESIGN-v2 §4）单一来源：所有「数据 → 人话」都从这里取。
 * 界面文字里不得出现 connGen / configRev / phase / updateId / channel 等内部字段名。
 */

export const KIND_LABEL: Record<SessionKind, string> = {
  shell: 'Shell',
  codex: 'Codex',
  claude: 'Claude',
}

export const KIND_DESCRIPTION: Record<SessionKind, string> = {
  shell: '普通终端，适合日常命令',
  codex: '在目录里启动 Codex',
  claude: '在目录里启动 Claude',
}

export const SESSION_KIND_ORDER: readonly SessionKind[] = ['shell', 'codex', 'claude']

/** broker 自动生成的会话名形如 claude-mi3x8k-a1b2c3；用户自起的名字原样显示。 */
const AUTO_SESSION_NAME = /^(shell|codex|claude)-[a-z0-9]{4,}-[a-z0-9]{4,}$/

export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const name = trimmed.split('/').pop()
  return name === undefined || name === '' ? path : name
}

export function sessionDisplayName(session: Pick<SessionInfo, 'name' | 'kind' | 'cwd'>): string {
  if (!AUTO_SESSION_NAME.test(session.name)) return session.name
  return `${KIND_LABEL[session.kind]} · ${basename(session.cwd)}`
}

type SessionLabelInput = Pick<SessionInfo, 'name' | 'kind' | 'cwd' | 'createdAt'>

function createdTimeLabel(createdAt: string, withSeconds: boolean): string {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' as const } : {}),
  })
}

/**
 * 同一设备内的会话显示名。推算名冲突时追加创建时间（稳定的区分信息），
 * 同一分钟再冲突时提升到秒；仍冲突才附会话名尾部。
 */
export function sessionDisplayNames(
  sessions: readonly SessionLabelInput[],
): Map<string, string> {
  const labels = new Map<string, string>()
  const groups = new Map<string, SessionLabelInput[]>()
  for (const session of sessions) {
    const base = sessionDisplayName(session)
    const list = groups.get(base)
    if (list === undefined) groups.set(base, [session])
    else list.push(session)
  }

  for (const [base, group] of groups) {
    if (group.length === 1) {
      const only = group[0]
      if (only !== undefined) labels.set(only.name, base)
      continue
    }
    const minuteLabels = group.map(session => createdTimeLabel(session.createdAt, false))
    const uniqueMinutes = new Set(minuteLabels).size === group.length
    const proposed = group.map(session => {
      const time = createdTimeLabel(session.createdAt, !uniqueMinutes)
      const suffix = time === '' ? session.name.slice(-6) : time
      return `${base} · ${suffix}`
    })
    const counts = new Map<string, number>()
    for (const label of proposed) counts.set(label, (counts.get(label) ?? 0) + 1)
    group.forEach((session, index) => {
      const label = proposed[index] ?? base
      labels.set(
        session.name,
        (counts.get(label) ?? 0) > 1 ? `${label} · ${session.name.slice(-6)}` : label,
      )
    })
  }
  return labels
}

/** 相对时间（「刚刚 / N 分钟前 / N 小时前」），只用于「最近见到」。 */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (iso === null || iso === undefined) return '未知时间'
  const seen = Date.parse(iso)
  if (Number.isNaN(seen)) return '未知时间'
  const seconds = Math.max(0, Math.floor((now - seen) / 1000))
  if (seconds < 45) return '刚刚'
  if (seconds < 3600) return `${Math.max(1, Math.floor(seconds / 60))} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  return `${Math.floor(seconds / 86400)} 天前`
}

export type ConnectionPhase = 'idle' | 'connecting' | 'open' | 'reconnecting'

/** 设备状态：在线 / 离线 · N 分钟前 / 状态待确认。 */
export function deviceStatusText(
  device: Pick<DeviceSummary, 'status' | 'lastSeenAt'>,
  connection: ConnectionPhase,
  now: number = Date.now(),
): string {
  if (connection !== 'open') return '状态待确认'
  if (device.status === 'online') return '在线'
  return `离线 · ${relativeTime(device.lastSeenAt, now)}`
}

export function apiErrorText(status: number, code: string | undefined): string {
  if (status === 401 || code === 'UNAUTHORIZED') return '登录已过期，请重新输入访问令牌。'
  if (code === 'BROKER_DISCONNECTED') return '设备离线，恢复后再试。'
  if (code === 'BROKER_UPDATING') return '设备正在更新，稍后再试。'
  if (code === 'SERVICE_UNAVAILABLE' || status === 503) return 'starhive 正在更新，稍后再试。'
  if (code === 'CONFLICT' || status === 409) return '有其他更新在进行，完成后再试。'
  if (code === 'NOT_FOUND' || status === 404) return '找不到对应的内容，可能已被移除。'
  if (code === 'TIMEOUT') return '操作超时，请稍后再试。'
  if (code === 'PROTOCOL_UNSUPPORTED') return 'starhive 版本不兼容，请更新后再试。'
  if (status >= 500) return 'starhive 服务暂时不可用，稍后再试。'
  return '操作没有成功，请稍后再试。'
}

export function networkErrorText(): string {
  return '无法连接 starhive 服务，请检查网络后重试。'
}

export type UpdateTone = 'running' | 'ok' | 'warn' | 'err' | 'idle'

export function updateTone(status: UpdateStatus): UpdateTone {
  if (status === 'pending' || status === 'running') return 'running'
  if (status === 'succeeded') return 'ok'
  if (status === 'rolled_back' || status === 'failed') return 'warn'
  if (status === 'halted') return 'err'
  return 'idle'
}

/** 设备行/提示条的更新文案；hostname 缺省时用「设备」。 */
export function updateHeadline(update: UpdateRecord, hostname?: string): string {
  const target = hostname ?? '设备'
  switch (update.status) {
    case 'pending':
    case 'running':
      return `正在更新到 ${update.to}…`
    case 'succeeded':
      return `${target} 已更新到 ${update.to}`
    case 'rolled_back':
      return `更新失败，已自动恢复到 ${update.from}`
    case 'failed':
      return `更新没有成功，设备仍在 ${update.from}`
    case 'halted':
      return '需要处理：更新没有完成'
    case 'unknown':
      return '更新结果暂时无法确认'
  }
}

export function updateDetail(update: UpdateRecord): string {
  switch (update.status) {
    case 'succeeded':
      return '新版本已经在运行。'
    case 'rolled_back':
      return '设备现在运行正常。可以稍后重试；多次失败请检查设备上的更新日志。'
    case 'failed':
      return '设备没有切换版本。可以稍后重试；多次失败请检查设备上的更新日志。'
    case 'halted':
      return '为避免反复出错，设备上的 starhive 已停止运行。请登录这台机器查看更新日志并手动启动，处理后它会自动重新上线。'
    case 'unknown':
      return '设备离线了。它重新上线后会自动确认结果。'
    case 'pending':
    case 'running':
      return '终端会短暂重连，会话不会丢失。'
  }
}

export function terminalClosedText(reason: TermClosedReason, hostname: string): string {
  switch (reason) {
    case 'broker_offline':
      return `${hostname} 已离线，恢复后会自动重连`
    case 'broker_updating':
      return `${hostname} 正在更新，完成后会自动重连`
    case 'slow_consumer':
      return '输出过快，连接已断开'
    case 'session_gone':
      return '这个会话已在设备上结束'
    case 'error':
      return '连接出错'
    case 'client_closed':
      return '连接已关闭'
  }
}

export function terminalFailureText(error: ProtocolError): string {
  if (error.code === 'NOT_FOUND') return '这个会话已在设备上结束'
  if (error.code === 'BROKER_DISCONNECTED' || error.code === 'BROKER_UPDATING') {
    return '设备暂时不可用，恢复后会自动重连'
  }
  if (error.code === 'TIMEOUT') return '连接超时，恢复后会自动重连'
  return '连接出错'
}

export function execStatusText(run: {
  status: 'running' | 'ok' | 'fail' | 'killed' | 'timeout' | 'lost' | 'error'
  code?: number | null
  durationMs?: number
}): string {
  switch (run.status) {
    case 'running':
      return '运行中…'
    case 'ok':
      return run.durationMs === undefined
        ? '已完成'
        : `已完成 · 退出码 ${run.code ?? 0} · 用时 ${formatDuration(run.durationMs)}`
    case 'fail':
      return `失败 · 退出码 ${run.code ?? '未知'}`
    case 'killed':
      return '已停止'
    case 'timeout':
      return '超时，已停止'
    case 'lost':
      return '设备断开，命令已中止'
    case 'error':
      return '出错'
  }
}

export function execExitStatus(
  reason: ExecExitReason,
  code: number | null,
): 'ok' | 'fail' | 'killed' | 'timeout' | 'lost' | 'error' {
  if (reason === 'exited') return code === 0 || code === null ? 'ok' : 'fail'
  if (reason === 'killed') return 'killed'
  if (reason === 'timeout') return 'timeout'
  if (reason === 'broker_offline') return 'lost'
  return 'error'
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000
  if (seconds < 10) return `${seconds.toFixed(1)} 秒`
  return `${Math.round(seconds)} 秒`
}

export function formatMegabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`
}

export function formatSeconds(ms: number): string {
  return `${Math.round(ms / 1000)} 秒`
}

export function formatGigabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export function formatDateTime(iso: string | null): string {
  if (iso === null) return '未知时间'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '未知时间'
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 前端兜底比较版本核心数字（含 git 后缀的版本只比较前三段）。 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const parse = (value: string): number[] => {
    const core = value.split('-')[0] ?? value
    return core.split('.').map(part => Number.parseInt(part, 10) || 0)
  }
  const left = parse(candidate)
  const right = parse(current)
  for (let index = 0; index < Math.max(left.length, right.length, 3); index += 1) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    if (a !== b) return a > b
  }
  return false
}
