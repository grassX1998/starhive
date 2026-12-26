import type {
  ChatEngine,
  DeviceCap,
  DeviceSummary,
  ExecExitReason,
  ProtocolError,
  SessionInfo,
  SessionKind,
  TermClosedReason,
  UpdateRecord,
  UpdateStatus,
} from '@starhive/protocol'
import { deviceHasCap } from '@starhive/protocol'

/**
 * 文案映射（DESIGN-v2 §4）单一来源：所有「数据 → 人话」都从这里取。
 * 界面文字里不得出现 connGen / configRev / phase / updateId / channel 等内部字段名。
 */

/** 会话类型与图形对话引擎的显示名。 */
export const KIND_LABEL: Record<SessionKind | ChatEngine, string> = {
  shell: 'Shell',
  codex: 'Codex',
  claude: 'Claude',
  opencode: 'OpenCode',
  agy: 'Antigravity',
  dsh: 'DeepSeek Harness',
  omo: 'OmO Native',
}

export const KIND_DESCRIPTION: Record<SessionKind, string> = {
  shell: '普通终端，适合日常命令',
  codex: '在目录里启动 Codex',
  claude: '在目录里启动 Claude',
  opencode: '在目录里启动 OpenCode',
  agy: '在目录里启动 Antigravity',
}

/** 新建对话时各图形对话引擎的说明（悬停提示）。 */
export const CHAT_ENGINE_DESCRIPTION: Record<ChatEngine, string> = {
  claude: '在项目里和 Claude 对话',
  codex: '在项目里和 Codex 对话',
  opencode: '在项目里和 OpenCode 对话',
  agy: 'Google Antigravity，使用设备上的 agy 登录',
  dsh: 'DeepSeek Harness，基于 ACP 协议对话',
  omo: 'OmO Native，原生单文件智能体引擎',
}

export const SESSION_KIND_ORDER: readonly SessionKind[] = ['shell', 'claude', 'opencode', 'agy', 'codex']

/** 新会话类型是否可用：broker 未上报 tools 时按可用处理（向后兼容）。 */
export function sessionKindAvailable(
  device: Pick<DeviceSummary, 'tools' | 'engines'> | undefined,
  kind: SessionKind,
): boolean {
  if (kind === 'shell') return true
  const tools = device?.tools
  if (kind === 'agy') {
    if (tools?.agy !== undefined) return tools.agy
    return device?.engines?.agy?.status === 'ready'
  }
  if (tools === undefined) return true
  // opencode 在协议里是可选字段：旧 broker 不上报时视为不可用。
  return tools[kind] ?? false
}

/** 类型不可用时的人话说明；shell 永远可用。 */
export function sessionKindMissingText(kind: SessionKind): string | undefined {
  if (kind === 'shell') return undefined
  return `这台设备上没有安装 ${KIND_LABEL[kind]}`
}

/** 设备是否声明了某项新能力；旧 broker 未上报 caps 时一律 false。 */
export function deviceCapAvailable(
  device: Pick<DeviceSummary, 'caps'> | undefined,
  cap: DeviceCap,
): boolean {
  return deviceHasCap(device?.caps, cap)
}

/** 老设备缺少能力时统一的人话说明。 */
export function deviceNeedsUpdateText(cap: DeviceCap): string {
  return cap === 'chat'
    ? '这台设备需要更新，更新后即可使用图形对话'
    : '这台设备需要更新，更新后即可使用文件夹'
}

/** 侧栏「文件夹」入口不可用的原因（离线/未连接/能力缺失）；可用时返回 undefined。 */
export function folderEntryUnavailableText(
  device: DeviceSummary,
  connection: ConnectionPhase,
): string | undefined {
  if (connection !== 'open') return '正在重新连接，稍候…'
  if (device.status !== 'online') return '设备离线，恢复后再试'
  if (!deviceCapAvailable(device, 'fs')) return '这台设备需要更新'
  return undefined
}

/** 侧栏「对话」入口不可用的原因；可用时返回 undefined。 */
export function chatEntryUnavailableText(
  device: DeviceSummary,
  connection: ConnectionPhase,
): string | undefined {
  if (connection !== 'open') return '正在重新连接，稍候…'
  if (device.status !== 'online') return '设备离线，恢复后再试'
  if (!deviceCapAvailable(device, 'chat')) return '这台设备需要更新'
  return undefined
}

export const EDITOR_FILE_TOO_LARGE_TEXT = '文件过大或不是纯文本，暂不支持直接编辑'
export const EDITOR_EXTERNAL_CHANGED_TEXT = '此文件已在设备上被其他程序修改'
export const EDITOR_SAVE_CONFLICT_TEXT = '保存未完成：文件在你编辑期间已被修改'
export const EDITOR_OFFLINE_SAVE_TEXT = '设备离线，恢复后可保存'
export const CHAT_DEVICE_OUTDATED_TEXT = '这台设备需要更新以使用图形对话'
export const GIT_INDEX_LOCK_TEXT = '另一个 Git 操作正在进行，请稍候再试'
export const GIT_COMMIT_EMPTY_TEXT = '请先填写提交说明'
export const GIT_COMMIT_NO_STAGED_TEXT = '先暂存需要提交的文件，或全部暂存'
export const DEVICE_NEEDS_UPDATE_TEXT = '这台设备需要更新'

/** Git 变更类型 → 文件树/更改列表的单字母标记。 */
export function gitChangeMark(
  kind: string | undefined,
): { letter: string; tone: 'warn' | 'ok' | 'err' | 'muted' } | undefined {
  switch (kind) {
    case 'modified':
    case 'typeChanged':
      return { letter: 'M', tone: 'warn' }
    case 'untracked':
      return { letter: 'U', tone: 'ok' }
    case 'added':
    case 'copied':
      return { letter: 'A', tone: 'ok' }
    case 'deleted':
      return { letter: 'D', tone: 'err' }
    case 'renamed':
      return { letter: 'R', tone: 'ok' }
    case 'conflicted':
      return { letter: '!', tone: 'err' }
    default:
      return undefined
  }
}

/** Git 操作失败时的人话说明；绝不把 errno / index.lock 原文抛给用户。 */
export function gitErrorText(error: ProtocolError): string {
  if (error.code === 'CONFLICT') return GIT_INDEX_LOCK_TEXT
  if (error.code === 'UNSUPPORTED_BY_DEVICE') return '这台设备需要更新'
  if (error.code === 'BROKER_DISCONNECTED' || error.code === 'BROKER_UPDATING') {
    return '设备暂时不可用，恢复后再试'
  }
  if (error.code === 'NOT_FOUND') return '找不到对应的内容，可能已被移除'
  return '操作没有完成，请稍后再试'
}

/** broker 自动生成的会话名形如 claude-mi3x8k-a1b2c3；用户自起的名字原样显示。 */
const AUTO_SESSION_NAME = /^(shell|codex|claude|opencode|agy)-[a-z0-9]{4,}-[a-z0-9]{4,}$/

export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const name = trimmed.split(/[\\/]/).pop()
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

const INTERNAL_API_ERROR_RE =
  /^(?:request failed:|network request failed|(?:unexpected|incompatible) .+ response|invalid JSON in )/i

const GENERIC_BAD_GATEWAY_RE = /^(?:502\s+)?bad gateway$/i

function sanitizeErrorDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined
  const firstLine = detail.split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  if (firstLine === '' || INTERNAL_API_ERROR_RE.test(firstLine)) return undefined
  return firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine
}

function containsCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text)
}

export function apiErrorText(
  status: number,
  code: string | undefined,
  detail?: string,
): string {
  const safeDetail = sanitizeErrorDetail(detail)
  if (status === 401) return '登录已过期，请重新输入访问令牌。'
  if (status === 403 || code === 'FORBIDDEN') {
    if (safeDetail !== undefined) {
      return containsCjk(safeDetail) ? safeDetail : `请求被拒绝：${safeDetail}`
    }
    return '当前没有权限执行此操作。'
  }
  if (code === 'UNAUTHORIZED') return '登录已过期，请重新输入访问令牌。'
  if (code === 'BROKER_DISCONNECTED') return '设备离线，恢复后再试。'
  if (code === 'BROKER_UPDATING') return '设备正在更新，稍后再试。'
  if (code === 'SERVICE_UNAVAILABLE' || status === 503) return 'starhive 正在更新，稍后再试。'
  if (code === 'CONFLICT' || status === 409) return '有其他更新在进行，完成后再试。'
  if (code === 'NOT_FOUND' || status === 404) return '找不到对应的内容，可能已被移除。'
  if (code === 'TIMEOUT') return '操作超时，请稍后再试。'
  if (code === 'PROTOCOL_UNSUPPORTED') {
    return '客户端版本过旧或与服务协议不兼容，请刷新页面或重启更新客户端。'
  }
  if (code === 'UNSUPPORTED_BY_DEVICE') return '这台设备需要更新，更新后再试。'
  if (status === 413) return '提交的内容过大，请精简后重试。'
  if (status === 429) return '请求过于频繁，请稍后再试。'
  if (status === 400 || code === 'BAD_REQUEST') {
    if (safeDetail !== undefined) {
      return containsCjk(safeDetail) ? safeDetail : `请求参数有误：${safeDetail}`
    }
    return '请求参数有误，请检查后重试。'
  }
  if (status === 502 || code === 'BAD_GATEWAY') {
    if (safeDetail !== undefined) {
      if (containsCjk(safeDetail)) return safeDetail
      if (!GENERIC_BAD_GATEWAY_RE.test(safeDetail)) return `无法连接远程节点：${safeDetail}`
    }
    return '无法连接远程节点，请检查网络后重试。'
  }
  if (status >= 500) return 'starhive 服务暂时不可用，稍后再试。'
  if (safeDetail !== undefined) {
    return containsCjk(safeDetail) ? safeDetail : `操作没有成功：${safeDetail}`
  }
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

const STRICT_SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/i

function parseSemverCore(ver: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(ver.trim())
  if (m === null) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** 严格 SemVer 2.0.0 大小比较：仅当 `candidate` 严格大于 `current` 且两者均合法时返回 `true`。 */
export function isNewerSemver(candidate: string | undefined, current: string | undefined): boolean {
  if (candidate === undefined || current === undefined) return false
  const ma = STRICT_SEMVER_RE.exec(candidate.trim())
  const mb = STRICT_SEMVER_RE.exec(current.trim())
  if (ma === null || mb === null) return false
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return diff > 0
  }
  const preA = ma[4] ? ma[4].split('.') : []
  const preB = mb[4] ? mb[4].split('.') : []
  if (preA.length === 0 && preB.length === 0) return false
  if (preA.length === 0) return true
  if (preB.length === 0) return false
  const len = Math.max(preA.length, preB.length)
  for (let i = 0; i < len; i += 1) {
    const ai = preA[i]
    const bi = preB[i]
    if (ai === undefined) return false
    if (bi === undefined) return true
    if (ai === bi) continue
    const an = /^\d+$/.test(ai) ? Number(ai) : null
    const bn = /^\d+$/.test(bi) ? Number(bi) : null
    if (an !== null && bn !== null) return an > bn
    if (an !== null) return false
    if (bn !== null) return true
    return ai > bi
  }
  return false
}

function isVersionAtLeast(current: string, target: string): boolean {
  if (current === target) return true
  const a = parseSemverCore(current)
  const b = parseSemverCore(target)
  if (a === null || b === null) return current >= target
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!
  }
  return true
}

/**
 * 判断一条更新记录是否已因设备当前运行版本而过期：
 * - 失败/回滚/中断/未知告警：设备版本已不再停留在 `update.from`（例如已升级到目标或更高版本）时视为过期；
 * - 进行中记录：设备版本已离开 `update.from` 且达到/超过 `update.to` 时视为已完成。
 */
export function isUpdateStaleForDevice(
  update: UpdateRecord | undefined,
  deviceVersion: string | undefined,
): boolean {
  if (update === undefined || deviceVersion === undefined || deviceVersion.trim() === '') {
    return false
  }
  const current = deviceVersion.trim()
  if (
    update.status === 'failed' ||
    update.status === 'rolled_back' ||
    update.status === 'halted' ||
    update.status === 'unknown'
  ) {
    return current !== update.from
  }
  if (update.status === 'pending' || update.status === 'running') {
    return current !== update.from && isVersionAtLeast(current, update.to)
  }
  return false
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
