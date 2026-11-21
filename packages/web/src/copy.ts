import type {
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

export const KIND_LABEL: Record<SessionKind, string> = {
  shell: 'Shell',
  codex: 'Codex',
  claude: 'Claude',
  opencode: 'OpenCode',
}

export const KIND_DESCRIPTION: Record<SessionKind, string> = {
  shell: '普通终端，适合日常命令',
  codex: '在目录里启动 Codex',
  claude: '在目录里启动 Claude',
  opencode: '在目录里启动 OpenCode',
}

export const SESSION_KIND_ORDER: readonly SessionKind[] = ['shell', 'codex', 'claude']

/** 新会话类型是否可用：broker 未上报 tools 时按可用处理（向后兼容）。 */
export function sessionKindAvailable(
  device: Pick<DeviceSummary, 'tools'> | undefined,
  kind: SessionKind,
): boolean {
  if (kind === 'shell') return true
  const tools = device?.tools
  if (tools === undefined) return true
  // opencode 在协议里是可选字段：旧 broker 不上报时视为不可用。
  return tools[kind] ?? false
}

/** 类型不可用时的人话说明；shell 永远可用。 */
export function sessionKindMissingText(kind: SessionKind): string | undefined {
  if (kind === 'shell') return undefined
  return `这台设备上没有安装 ${KIND_LABEL[kind]}`
}

// ---------------------------------------------------------------------------
// 文件夹 / 编辑器 / 对话（Phase B）
// ---------------------------------------------------------------------------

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
export const CHAT_PLACEHOLDER_TEXT = '图形对话即将上线'
export const CHAT_DEVICE_OUTDATED_TEXT = '这台设备需要更新以使用图形对话'
export const GIT_INDEX_LOCK_TEXT = '另一个 Git 操作正在进行，请稍候再试'
export const GIT_COMMIT_EMPTY_TEXT = '请先填写提交说明'
export const GIT_COMMIT_NO_STAGED_TEXT = '先暂存需要提交的文件，或全部暂存'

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


// ---------------------------------------------------------------------------
// Phase B 界面文案（组件里不再直接写中文）
// ---------------------------------------------------------------------------

export const DEVICE_NEEDS_UPDATE_TEXT = '这台设备需要更新'

export const EDITOR_PANE_UI = {
  paneLabel: (label: string): string => `文件夹 ${label}`,
  sideLabel: '文件与更改',
  viewLabel: '编辑器视图',
  files: '文件',
  changes: (count: number): string => `更改 (${count})`,
  deviceCompare: (name: string): string => `${name}（与设备对比）`,
} as const

export const EDITOR_UI = {
  areaLabel: '代码编辑区',
  openFiles: '打开的文件',
  diffBadge: '对比',
  unsavedMark: '未保存',
  close: '关闭',
  diffMode: '对比方式',
  save: '保存',
  revert: '还原为已保存版本',
  unsaved: '有未保存的更改',
  closeDirtyLabel: '未保存的更改',
  reference: '引用此文件',
  noFile: '未打开文件',
  pickFile: '从左侧选择一个文件开始编辑',
  loading: '正在加载编辑器…',
  inlineDiff: '行内对比',
  sideDiff: '并排对比',
  conflictView: '查看对比',
  conflictMine: '采用我的修改并保存',
  conflictTheirs: '采用设备上的版本',
  externalView: '查看对比',
  externalReload: '重新加载',
  externalKeep: '保留当前',
  cancel: '取消',
  noSave: '不保存',
  saveAndClose: '保存并关闭',
  closeDirtyTitle: (name: string): string => `「${name}」有未保存的更改`,
  closeDirtyBody: '关闭前可以先保存，或放弃这次修改。',
  closeTabBody: '关闭前可以保存全部改动，或放弃这次修改。',
  dockTitle: '对话面板',
  referenceHint: '在左侧对话中引用当前文件',
  showTree: '显示文件树',
  hideTree: '隐藏文件树',
} as const

export const FILE_TREE_UI = {
  label: '文件',
  treeLabel: (name: string): string => `${name} 文件`,
  loading: '加载中…',
  empty: '空文件夹',
  newFile: '新建文件',
  newDir: '新建文件夹',
  refresh: '刷新文件列表',
  rename: '重命名',
  remove: '删除',
  removeConfirm: (name: string): string => `删除「${name}」？`,
  renameInput: '新名称',
  newFilePlaceholder: '新文件名，如 src/app.ts',
  newDirPlaceholder: '新文件夹名',
  newFilePath: '新文件路径',
  newDirPath: '新文件夹路径',
  cancel: '取消',
  renameFailed: '重命名没有完成',
  deleteFailed: '删除没有完成',
  createFailed: '新建没有完成',
  containsChanges: '包含更改',
  changeMark: (letter: string): string => `变更：${letter}`,
} as const

export const SCM_UI = {
  label: '源代码管理',
  branchDialog: '分支',
  branchSwitch: '切换分支',
  branchSearch: '搜索分支',
  noBranchMatch: '没有匹配的分支',
  noRepo: '未在 Git 仓库中',
  remote: '远端',
  commitMessage: '提交说明',
  commitPlaceholder: '输入本次更改的说明…',
  commit: (count: number): string => `提交（${count} 个已暂存）`,
  stageAll: '全部暂存',
  stagedTitle: (count: number): string => `已暂存的更改 (${count})`,
  changesTitle: (count: number): string => `更改 (${count})`,
  noStaged: '没有已暂存的更改',
  noChanges: '没有未暂存的更改',
  stage: '暂存',
  unstage: '取消暂存',
  discard: '放弃修改',
  discardConfirm: (name: string): string => `确认放弃对「${name}」的修改？`,
  discardYes: '确认放弃',
  cancel: '取消',
  staged: '已暂存',
  unstaged: '已取消暂存',
  discarded: '已放弃修改',
  committed: '已提交',
  checkoutDone: (branch: string): string => `已切换到 ${branch}`,
  refresh: '刷新 Git 状态',
  failed: '操作没有完成，请稍后再试',
} as const

export const FOLDER_UI = {
  title: '打开文件夹',
  device: '设备',
  pathLabel: '文件夹路径 · 默认为上次使用的目录',
  pathAria: '文件夹路径',
  submit: '打开文件夹',
  submitRoot: '打开 /',
  submitNamed: (name: string): string => `打开 ${name}`,
  cancel: '取消',
  hint: '点文件夹逐级进入，也可以直接输入路径。',
  noDevice: '没有可用的设备',
  close: '关闭',
  outdated: '这台设备需要更新，更新后即可使用文件夹',
  browseAria: '目录浏览',
  breadcrumbAria: '路径层级',
  parent: '上一级',
  home: '主目录',
  showHidden: '显示隐藏文件夹',
  loading: '读取中…',
  empty: '没有子文件夹',
  notFound: '找不到这个文件夹',
  noPermission: '没有权限读取这个文件夹',
  readFailed: '读取失败',
} as const

export const DOCK_UI = {
  title: '对话',
  widthHandle: '调整对话面板宽度',
  collapse: '收起对话',
  upcoming: 'Phase C 接通后，写代码时可以和 Claude、Codex、OpenCode 并排对话。',
  outdatedHint: '更新这台设备后，就能在这里直接和 AI 对话。',
} as const

export const CHAT_UI = {
  upcomingHint: '对话界面正在准备中。上线后可以在这里阅读分析、审查改动，并把建议一键应用到编辑器。',
  outdatedHint: '更新这台设备后，就能使用图形化对话。',
  label: '对话',
  untitled: '新对话',
  placeholder: (engine: string): string =>
    `向 ${engine} 提问，或描述想修改的内容…（Enter 发送，Shift+Enter 换行）`,
  send: '发送',
  stop: '停止',
  stopTitle: '停止这一轮生成',
  attachCurrent: '引用当前文件',
  attachSelection: '引用选区',
  attachHint: '把编辑器里的文件或选中内容附加到这条消息',
  noAttachment: '先在右侧编辑器打开一个文件',
  removeAttachment: '移除引用',
  fileAttachment: (name: string): string => name,
  selectionAttachment: (name: string, start: number, end: number): string =>
    `${name} · L${start}–${end}`,
  modeLabel: '权限模式',
  modeBusy: '对话进行中，先停止或等这一轮结束后再切换模式',
  reconnectBar: '连接已断开，正在重连… 对话仍在设备上运行，恢复后将自动同步',
  syncingBar: '正在同步对话…',
  offlineBar: '设备离线，恢复后可以继续对话',
  historyTruncated: '较早的记录已折叠',
  draftTruncated: '当前回复较长，只显示了最近的内容',
  eventGap: '有一段内容未能同步，正在重新整理…',
  turnRejected: '已拒绝，本轮已停止',
  turnInterrupted: '已停止生成',
  reasoning: '思考过程',
  thinking: '正在思考…',
  toolStarted: '正在处理',
  toolRunning: '处理中',
  toolSucceeded: '已完成',
  toolFailed: '失败',
  toolParams: '参数',
  toolOutput: '输出',
  diffOpen: '在编辑器打开',
  diffExpand: '展开全部',
  diffCollapse: '收起',
  approvalTitle: '需要你的确认',
  approvalKinds: {
    command: '运行命令',
    file: '修改文件',
    tool: '调用工具',
    other: '操作',
  },
  approvalChoices: {
    once: '允许一次',
    session: '本对话都允许',
    reject: '拒绝',
  },
  approvalExpired: '已失效',
  approvalExpiredHint: '这个确认请求已失效，不会再执行',
  approvalStale: '已在其他窗口处理',
  approvalOffline: '连接已断开，此操作保持等待，不会自动执行',
  approvalReconnected: '重连后等待确认',
  approvalWaiting: '等待你的确认',
  approvalSubmitting: '正在提交…',
  errorAuth: '模型服务凭据无效，请在 Agent 配置里检查',
  errorNetwork: '模型服务暂时连不上，请稍后再试',
  errorEngine: '引擎进程异常，已停止本轮',
  errorUnsupported: '当前引擎暂不支持这个操作',
  errorInternal: '对话没有完成，请稍后再试',
  sendFailed: '消息没有发出去，请稍后再试',
  interruptFailed: '停止没有完成，请稍后再试',
  approveFailed: '确认没有完成，请稍后再试',
  modeFailed: '模式没有切换成功，请稍后再试',
  createFailed: '新建对话没有完成，请稍后再试',
  listFailed: '对话列表读取失败，稍后会重试',
  busy: '对话正在生成，等这一轮结束再发送',
  oldDeviceTitle: '这台设备需要更新',
  oldDeviceBody: '更新后就能在这里和 Claude、Codex、OpenCode 对话。文件、编辑和终端照常可用。',
  updateTo: (version: string): string => `更新到 ${version}`,
  viewUpdates: '查看版本与更新',
  engineInstalling: '引擎准备中…',
  engineInstallingHint: '这台设备正在安装引擎，装好后就能开始对话',
  engineFailed: '引擎安装失败',
  engineFailedHint: '引擎没有装好，去「Agent 配置 › 引擎版本」看看原因',
  engineMissing: '未安装',
  engineNotReady: '引擎还没有准备好',
  openEngineSettings: '打开 Agent 配置 › 引擎版本',
  newChat: '新建对话',
  newChatTitle: (engine: string): string => `新建 ${engine} 对话`,
  newChatInProject: (name: string): string => `新建对话（在 ${name} 中）`,
  projectChats: '本项目的对话',
  engineMenu: '对话引擎',
  expand: '展开对话',
  focusInput: '聚焦对话输入框',
  collapse: '收起对话列',
  pendingBadge: '等待确认',
  loadOlder: '加载更早的记录',
} as const

/** 每个引擎原生权限模式的人话文案（值域来自 protocol `CHAT_ENGINE_MODES`）。 */
export const CHAT_MODE_LABELS: Record<string, Record<string, string>> = {
  claude: {
    default: '询问',
    acceptEdits: '自动接受编辑',
    plan: '只规划',
    bypassPermissions: '全部放行',
  },
  codex: {
    'read-only': '只读',
    auto: '自动',
    'full-access': '完全访问',
  },
  opencode: {
    build: '构建',
    plan: '规划',
  },
}

export const APPEARANCE_UI = {
  label: '外观',
  hint: '整个界面的配色。浅色是默认外观，深色适合光线较暗的环境。',
  optionsLabel: '选择外观',
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
} as const

export const TABS_UI = {
  tablist: '工作区标签',
  newMenu: '新建',
  newTitle: (alt: string): string => `新建（${alt}T）`,
  terminalCloseSuffix: ' · 会话会继续在设备上运行',
  closeTab: (label: string): string => `关闭标签 ${label}`,
  closeTerminal: (alt: string, label: string): string =>
    `关闭标签（${alt}W）· 会话会继续在设备上运行`,
  dirty: '有未保存的更改',
} as const

export const SIDEBAR_UI = {
  quickGroup: (hostname: string): string => `${hostname} 的快捷新建`,
  folder: '文件夹',
  chat: '对话',
  terminal: '终端',
  folderTitle: '打开文件夹',
  chatTitle: '新建对话',
  terminalTitle: '新建终端',
  engineMenu: '对话引擎',
  notInstalled: '未安装',
  opened: '已在标签中打开',
  noSessions: '还没有会话',
  offline: '设备离线',
} as const

// ---------------------------------------------------------------------------
// v2 项目工作区（DESIGN.md §8）
// ---------------------------------------------------------------------------

export const PROJECT_UI = {
  deviceTreeLabel: '设备',
  noProjects: '还没有项目',
  openFolder: '打开文件夹',
  folderTooltip: '打开文件夹并加为项目',
  projectRowHint: '单击进入项目',
  discover: (count: number, path: string): string => `发现 ${count} 个会话位于 ${path}`,
  addAsProject: '加为项目',
  dismissSuggestion: '忽略这条建议',
  otherSessions: (count: number): string => `其他会话 (${count})`,
  notInProject: '这个会话不属于任何项目',
  openAsProject: (path: string): string => `在 ${path} 打开为项目`,
  homeNotProject: '工作目录是主目录，不建议作为项目',
  orphanGroup: '本地未保存',
  orphanHint: (path: string): string => `项目已从列表移除，本地修改仍保留：${path}`,
  orphanDeletedHint: (path: string): string => `设备已移除，仍可复制这里的文本：${path}`,
  statusPending: '有对话等待你的确认',
  statusDisconnected: '终端已断开',
  statusDirty: '有未保存的更改',
  statusRunning: '对话进行中',
  projectMenu: '项目操作',
  copyPath: '复制路径',
  copiedPath: (path: string): string => `已复制 ${path}`,
  removeProject: '从列表移除',
  openTerminal: '在此打开新终端',
  removeTitle: (name: string): string => `从列表移除「${name}」？`,
  removeBody: '只会从项目列表移除，不会结束设备上的会话，也不会删除对话或文件。',
  removeDirtyBody: '这个项目还有未保存的修改。可以先保存、放弃修改，或取消。',
  removeSave: '保存并移除',
  removeDiscard: '放弃修改并移除',
  removeCancel: '取消',
  addProjectFailed: '添加项目没有完成，请稍后再试',
  removeProjectFailed: '移除项目没有完成，请稍后再试',
  projectUnsupported: '这台 starhive 服务还不支持项目列表，请更新后再试',
  removedBanner: '项目已从列表移除，你的未保存修改仍保留在这里',
  deviceDeletedBanner: '设备已移除，仍可复制这里的文本',
  deviceOfflineBanner: '设备离线，恢复后可以继续保存',
  sameNameHint: (parent: string): string => parent,
} as const

export const WORKSPACE_UI = {
  sidebarShow: '显示侧栏',
  noFile: '从左侧文件树打开文件',
  placeholder: '从左侧文件树打开文件开始编辑',
} as const

export const SHELL_UI = {
  label: '终端',
  tablist: '项目终端',
  newShell: '新建终端',
  newShellTitle: (alt: string): string => `新建终端（${alt}T）`,
  more: (count: number): string => `更多 ${count}`,
  moreTitle: '收起过的终端，会话仍在运行',
  collapse: '收起终端',
  expand: '展开终端',
  closeTab: (label: string): string => `收起终端 ${label}`,
  closeTabTitle: '收起标签，会话会继续在设备上运行',
  ended: '会话已结束',
  reopen: (label: string): string => `打开 ${label}`,
  engineMenu: '新建终端会话',
  emptyTitle: (name: string): string => `在 ${name} 中打开终端`,
  emptyHint: '这个项目还没有终端',
  hiddenEmpty: '终端标签都已收起，会话仍在运行',
  create: (kind: string): string => `新建 ${kind} 终端`,
  endSession: '在设备上结束会话…',
  endedNotice: '这个会话已在设备上结束',
} as const

export const CHAT_COLUMN_UI = {
  label: '对话',
  title: '对话',
  switchTitle: '切换或新建对话',
  newChat: '新建对话',
  collapse: '收起对话列',
  expand: '展开对话',
  focusInput: '聚焦对话输入框',
  projectChats: '本项目的对话',
  newInProject: (name: string): string => `新建对话（在 ${name} 中）`,
  notInstalled: '未安装',
  needsUpdateGroup: '图形对话即将上线，暂时可以在底部终端里运行',
  emptyTitle: '和 AI 一起处理这个项目',
  emptyHint: (path: string): string => `对话在 ${path} 中进行`,
  comingSoon: '图形对话即将上线',
  comingSoonBody: '上线后可以在这里阅读分析、审查改动，并把建议一键应用到编辑器。',
  unavailableBody: '暂时可以在底部终端里运行 Claude、Codex 或 OpenCode，文件和编辑照常可用。',
  agentRunning: '对话进行中',
  pendingApproval: '有对话等待你的确认',
} as const

export const APP_UI = {
  reconnectWait: '正在重新连接，稍候…',
  deviceOffline: '设备离线，恢复后再试',
  deviceOutdatedFolder: (hostname: string): string =>
    `${hostname} 版本较旧，更新后即可使用文件夹`,
  deviceOutdatedChat: (hostname: string): string =>
    `${hostname} 版本较旧，更新后即可使用图形对话`,
  noOnlineDevice: '当前没有在线设备，先添加一台吧',
  cannotCreateChat: '这台设备上无法创建对话',
  closeOthersDirty: '其他标签里有未保存的修改，先处理后再关闭',
  editorCloseTitle: '关闭文件夹',
  editorCloseHeading: (label: string): string => `「${label}」还有未保存的更改`,
  editorCloseBody: '关闭前可以保存全部改动，或放弃这次修改。',
  cancel: '取消',
  noSave: '不保存',
  saveAndClose: '保存并关闭',
  openFolderMenu: '打开文件夹…',
  newChatMenu: (label: string): string => `新建 ${label} 对话`,
  newChatMenuShort: '新建对话…',
  newTerminalMenu: '新建终端…',
  newMenu: '新建',
  newTitle: (alt: string): string => `新建（${alt}T）`,
  terminalCloseSuffix: ' · 会话会继续在设备上运行',
  saveFailed: '保存未完成：文件已被修改',
  saved: '已保存',
  remoteShaUnknown: '设备上的版本暂时无法确认，请重新加载后再试',
  adoptedRemote: '已采用设备上的版本',
  reloadedRemote: '已重新加载设备上的版本',
  watchUnavailable: '文件变化提醒暂时不可用，保存时仍会检查冲突',
  deleteDirty: '先保存或关闭正在编辑的文件，再删除',
  referenceHint: '图形对话即将上线，引用会随对话一起上线',
  folderPathCopied: (path: string): string => `已复制 ${path}`,
  copyFolderPath: '复制文件夹路径',
  closeTab: '关闭标签',
  closeOthers: '关闭其他标签',
  terminalEndedNotice: '这个会话已在设备上结束',
  endSession: '在设备上结束会话…',
  operationFailed: '操作没有完成，请稍后再试',
} as const
