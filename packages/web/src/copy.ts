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
const AUTO_SESSION_NAME = /^(shell|codex|claude|opencode|agy)-[a-z0-9]{4,}-[a-z0-9]{4,}$/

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
  if (code === 'UNSUPPORTED_BY_DEVICE') return '这台设备需要更新，更新后再试。'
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
  pastedImage: '粘贴的图片',
  removeImage: '移除图片',
  imageUploading: '图片上传中…',
  imageUploadFailed: '图片上传失败，请移除后重试',
  imageTooLarge: '图片太大，无法压缩到可发送的大小',
  imageUnsupported: '不支持这种图片格式（支持 PNG、JPEG、GIF、WebP）',
  imageLimit: (max: number): string => `一条消息最多附带 ${max} 张图片`,
  imageWaitUpload: '图片还在上传，稍等再发送',
  imageUnsupportedDevice: '这台设备版本较旧，不支持发送图片，请先更新设备',
  imageLoadFailed: '图片无法加载',
  modeLabel: '权限模式',
  modeBusy: '对话进行中，先停止或等这一轮结束后再切换模式',
  reconnectBar: '连接已断开，正在重连… 对话仍在设备上运行，恢复后将自动同步',
  syncingBar: '正在同步对话…',
  offlineBar: '设备离线，恢复后可以继续对话',
  historyTruncated: '较早的记录已折叠',
  draftTruncated: '当前回复较长，只显示了最近的内容',
  eventGap: '有一段内容未能同步，正在重新整理…',
  unsupportedEvent: '部分内容来自更新的版本，当前页面无法显示',
  turnRejected: '已拒绝，本轮已停止',
  turnInterrupted: '已停止生成',
  reasoning: '思考过程',
  thinking: '正在思考…',
  /** 思考耗时（协议还没有 reasoning_end 时由前端按增量到达时间估算）。 */
  reasoned: (seconds: number): string => `思考了 ${seconds} 秒`,
  codeCopy: '复制',
  codeCopied: '已复制',
  codeCopyFailed: '复制失败',
  /** 没有语言标注的代码块。 */
  codePlain: 'text',
  toolStarted: '正在处理',
  toolRunning: '处理中',
  toolSucceeded: '已完成',
  toolFailed: '失败',
  toolDone: '完成',
  toolExitCode: (code: number): string => `退出码 ${code}`,
  toolSeconds: (seconds: number): string => `${seconds} 秒`,
  toolRead: '读取',
  toolSearch: '搜索',
  toolShell: '命令',
  toolWrite: '写入',
  toolEdit: '修改',
  toolUnknown: '未识别工具',
  toolGroupSummary: (
    files: number,
    searches: number,
    commands = 0,
    writes = 0,
    edits = 0,
  ): string => {
    const parts: string[] = []
    if (commands > 0) parts.push(`运行 ${commands} 条命令`)
    if (files > 0) parts.push(`读取 ${files} 个文件`)
    if (searches > 0) parts.push(`搜索 ${searches} 次`)
    if (writes > 0) parts.push(`写入 ${writes} 个文件`)
    if (edits > 0) parts.push(`修改 ${edits} 处文件`)
    return parts.length > 0 ? parts.join('，') : '读取 0 个文件'
  },
  toolParams: '参数',
  toolOutput: '输出',
  toolOutputFull: '查看完整输出',
  toolOutputLoading: (percent: number): string => `正在加载 ${percent}%`,
  toolOutputCancel: '取消',
  toolOutputRetry: '重试',
  toolOutputFailed: '完整输出加载失败',
  toolAgent: '子代理',
  toolDetailCommand: '命令',
  toolDetailFile: '文件',
  toolDetailWeb: '网页',
  /** chat.v3：待办条。 */
  todoTitle: (done: number, total: number): string => `待办 ${done}/${total}`,
  todoNow: (text: string): string => `正在：${text}`,
  todoDone: '全部完成',
  /** 运行中后台任务条（子代理 + 后台命令/任务）。 */
  bgTasksTitle: (count: number): string => `后台任务（${count}）`,
  bgTaskAgent: '子代理',
  bgTaskShell: '后台命令',
  bgTaskOther: '后台任务',
  bgTaskView: '查看',
  bgTaskLocate: '定位',
  /** chat.v3：上下文环与详情。 */
  contextTitle: '上下文',
  contextUsage: (percent: number): string => `已用 ${percent}%`,
  contextUsageUnknown: (tokens: string): string => `已用 ${tokens} tokens`,
  contextLimitKnown: (used: string, limit: string): string =>
    `${used} / ${limit} tokens · 接近上限时会自动压缩`,
  contextLimitUnknown: '上限：未知（模型目录里没有填写上下文上限）',
  contextInput: '输入',
  contextOutput: '输出',
  contextThinking: '思考',
  contextCacheRead: '缓存读取',
  contextCacheWrite: '缓存写入',
  contextCost: '本对话费用估算',
  contextCostValue: (cost: number): string => `≈ $${cost.toFixed(2)}`,
  contextCostNote: '费用是引擎按公开价自行估算，经 hub 模型服务时可能与实际不符，仅供参考。',
  /** chat.v3：压缩分隔线。 */
  compactionStarted: '正在压缩上下文…',
  compactionDone: (trigger: 'auto' | 'manual'): string =>
    trigger === 'auto'
      ? '上下文已自动压缩 · 保留摘要，之前的消息仍可回看'
      : '已手动压缩（/compact）· 保留摘要，之前的消息仍可回看',
  compactionFailed: '上下文压缩失败',
  /** chat.v3：catalog 不可用 / 旧 host。 */
  catalogReopen: '这个对话在设备更新前就开始了，重新打开后才能用排队、问题卡等新功能。对话记录不受影响。',
  unsupportedInteraction: '此请求需要更新后的界面处理，当前不会执行',
  /** chat.v3 问题卡。 */
  questionTitle: (engine: string, count: number): string => `${engine} 有 ${count} 个问题想确认`,
  questionProgress: (done: number, total: number): string => `${done}/${total}`,
  questionFallbackTitle: (index: number): string => `问题 ${index}`,
  questionMulti: '可多选',
  questionSingle: '选一项',
  questionOther: '其他',
  questionOtherHint: '自己写答案',
  questionOtherPlaceholder: '写下你的想法',
  questionSubmit: '提交回答',
  questionCancel: '跳过，不回答',
  questionLeft: (count: number): string => `还差 ${count} 题；切换问题不会丢失已选内容`,
  questionReady: '都答好了，可以提交',
  questionCancelled: '你跳过了这些问题，AI 会按自己的判断继续。',
  questionExpired: '这些问题已失效',
  answeredTitle: (count: number): string => `你回答了 ${count} 个问题`,
  answeredSummary: '摘要',
  /** chat.v3 单次提案审阅。 */
  proposalTitle: (engine: string): string => `${engine} 想修改`,
  proposalIntent: (why: string | undefined): string => (why === undefined ? '' : `目的：${why}`),
  proposalAccept: '接受',
  proposalEditAccept: '编辑后接受',
  proposalReject: '拒绝…',
  proposalRejectTitle: '告诉它为什么不行、希望怎么改（可选）',
  proposalRejectPlaceholder: '告诉它为什么不行、希望怎么改（可选）',
  proposalRejectSend: '拒绝并告诉它',
  proposalRejectOnly: '只拒绝',
  proposalBack: '返回',
  proposalCancel: '取消',
  proposalSaveAndAccept: '保存并接受',
  proposalEditHint: '保存后按你改过的内容写入，它会收到「用户修改后接受」及最终内容。',
  proposalWriteWarn: '新建或覆盖文件时，若文件在此期间被外部修改，内容可能被覆盖；提交前会再核对一次底稿。',
  proposalOpenDiff: '在编辑器对比全文',
  proposalLinesMore: (count: number): string => `展开其余 ${count} 行`,
  proposalLinesLess: '收起',
  proposalFileChanged: '文件已变化，旧的修改提案已失效。',
  proposalStale: '这个文件在提案生成后被改过，下面的对比已过期，请重新审阅。',
  proposalExpiredHint: '修改提案已失效，不会再执行',
  proposalSubmitting: '正在提交…',
  /** chat.v3 模型选择器。 */
  modelMenuTitle: '模型 · 来自 hub 模型服务',
  modelUnavailable: '模型目录为空',
  modelRunningHint: '运行中切换：从下一轮开始生效。',
  modelIdleHint: '只列出 Agent 配置 › 模型服务 › 可选模型目录 里的模型。',
  modelNoOptions: '这个模型没有可调的思考或力度。',
  modelNoVariant: '这个模型没有可选 variant。',
  modelThinking: '思考（Thinking）',
  modelThinkingHint: '先想清楚再回答，耗时与用量更多',
  modelEffort: '力度（Effort）',
  modelEffortHint: '越高越仔细，也越慢',
  modelVariant: 'Variant',
  modelVariantHint: '同一模型的不同推理档位',
  modelCapThinking: '思考',
  modelCapEffort: '力度',
  modelCapVariant: 'variant',
  modelCapUnknownLimit: '上限未知',
  modelDefaultVariant: '默认',
  modelFailed: '模型没有切换成功，已恢复原来的设置',
  effortLow: '低',
  effortMedium: '中',
  effortHigh: '高',
  effortMax: '最高',
  /** chat.v3 运行中模式切换。 */
  modeRunningNow: '从下一步开始生效',
  modeRunningNext: '下一条消息生效',
  /** chat.v3 排队与发送策略。 */
  queueTitle: (count: number): string => `排队 ${count} 条 · 这一轮结束后按顺序发送`,
  queueStopped: (count: number): string => `已停止 · 排队的 ${count} 条不会自动发送`,
  queueEmptyPreview: '（图片）',
  queueCancel: '取消',
  queueSteer: '插话',
  queueReplace: '改为排队',
  queueCancelFailed: '取消排队没有完成，请稍后再试',
  queueSteerFailed: '插话没有完成，请稍后再试',
  queueState: {
    queued: '排队中',
    sending: '发送中',
    delivered: '已发送',
    cancelled: '已取消',
    failed: '发送失败',
  },
  sendQueue: '排队',
  sendNow: '立即发送',
  sendSteer: '插话',
  sendMenuTitle: '这一轮还在进行',
  sendQueueDesc: '这一轮结束后发送',
  sendNowDesc: '会停止当前这一轮，然后立刻发送',
  sendSteerDesc: '不打断当前这一轮，AI 在下一步就能看到',
  sendQueued: '已加入排队',
  sendSteerQueued: '已插话，AI 在下一步就能看到',
  sendNowStarted: '已停止当前这一轮，改发你的新消息。',
  /** chat.v3 命令、提及与 shell。 */
  slashTitle: '命令',
  slashNoMatch: '没有匹配的命令',
  slashHint: '↑↓ 选择 · Enter 确认 · Esc 关闭',
  mentionTitle: '引用文件',
  mentionNoMatch: '没有匹配的文件',
  mentionHint: '选中后把文件路径带入消息',
  shellHint: '命令模式：在项目目录直接运行，输出会进入对话 · Esc 退出',
  shellPlaceholder: '输入命令，例如 git status',
  shellBadge: '命令',
  composerHintIdle: 'Enter 发送',
  composerHintRunning: 'Enter 排队',
  composerHintNow: (mod: string): string => `${mod}Enter 立即发送（会停止这一轮）`,
  composerHintSteer: (mod: string): string => `${mod}Enter 插话（不打断）`,
  composerHintModeCycle: 'Shift+Tab 切换模式',
  sheetClose: '关闭',
  sheetMcpTitle: 'MCP 服务 · 本对话',
  sheetSkillsTitle: 'Skills（只读）',
  mcpStateConnected: '已连接',
  mcpStatePending: '连接中',
  mcpStateFailed: '连接失败',
  mcpStateDisabled: '本对话已断开',
  mcpTools: (count: number): string => `${count} 个工具`,
  mcpReadonlyNote: '这里只读。本批不提供断开或重连；管理服务请到 Agent 配置 › MCP 服务。',
  mcpEmpty: '没有 MCP 服务',
  skillsReadonlyNote: '这里只读。新增、停用或按设备覆盖请到 Agent 配置 › Skills。',
  skillsEmpty: '没有可用的 Skills',
  diffOpen: '在编辑器打开',
  diffExpand: '展开全部',
  diffCollapse: '收起',
  approvalTitle: '需要你的确认',
  approvalKinds: {
    command: '运行命令',
    file: '修改文件',
    tool: '调用工具',
    other: '操作',
    edit: '修改文件',
    plan: '计划',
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
  /** 系统引擎（Antigravity）由设备自己安装与登录，界面不提供安装。 */
  systemEngineMissing: '在设备上安装 agy 并登录后可用',
  openEngineSettings: '打开 Agent 配置 › 引擎版本',
  newChat: '新建对话',
  newChatTitle: (engine: string): string => `新建 ${engine} 对话`,
  newChatInProject: (name: string): string => `新建对话（在 ${name} 中）`,
  projectChats: '本项目的对话',
  closeChat: '结束当前对话',
  closeChatConfirm: '结束后这个对话的引擎进程会退出，进行中的回复会停止，历史记录仍保留在设备上。确定结束吗？',
  closeChatFailed: '结束对话没有完成，请稍后再试',
  engineMenu: '对话引擎',
  expand: '展开对话',
  focusInput: '聚焦对话输入框',
  collapse: '收起对话列',
  pendingBadge: '等待确认',
  loadOlder: '加载更早的记录',
  loadOlderLoading: '正在加载更早历史…',
  historyLoadFailed: '加载更早历史失败，请重试',
  loadOlderCount: (count: number): string => `加载更早的记录（还有 ${count} 条）`,
  jumpToBottom: '回到底部',
  terminalModeBadge: '终端',
  terminalChats: '终端模式对话',
  newTerminalChatInProject: (name: string): string => `终端模式（在 ${name} 中）`,
  terminalModeEmptyHint: '或使用终端模式',
  exitTerminalView: '切回图形对话',
  endTerminalSession: '结束当前终端会话',
  /** chat.v3 第三批：计划审阅卡。 */
  planTitle: '计划待审阅',
  planTag: '只做计划',
  planNote: '批准前不会修改任何文件。可选择批准后的执行方式，或直接修改计划正文。',
  planApprove: '批准并执行',
  planEditApprove: '编辑后批准',
  planSaveAndApprove: '保存并批准',
  planExecMenu: '执行方式',
  planExecAcceptEdits: '执行时自动接受编辑',
  planExecDefault: '执行时逐项询问',
  planExecRecommended: '推荐',
  planRevise: '要求修改',
  planRevisePlaceholder: '告诉它还要改什么…',
  planReviseSend: '发送修改意见',
  planLoadFull: '加载完整计划',
  planExpiredHint: '计划审阅已失效，不会再执行',
  /** chat.v3 第三批：消息操作菜单（分叉 / 回退）。 */
  msgActions: '消息操作',
  msgCopy: '复制',
  msgCopied: '已复制这条消息',
  msgFork: '从这里分叉',
  msgForkDesc: '新开一个对话，带上这条消息之前的内容；文件保持现在的样子',
  msgForkOcDesc: '新建会话，带上这条消息之前的内容；这条消息放回输入框，可改写后再发',
  msgRewindFiles: '仅回退代码',
  msgRewindFilesDesc: '对话不变，把文件恢复到发这条消息之前',
  msgForkAndRewind: '分叉并回退代码',
  msgForkAndRewindDesc: '新开对话，同时把文件恢复到发这条消息之前',
  msgRevert: '回退到这里',
  msgRevertDesc: '撤销这条消息及之后的回复和文件改动；下次发送才永久生效',
  msgBashWarn: '只回退用编辑工具改过的文件；命令行（Bash）造成的改动不会回退。',
  msgConfirmRewind: '将把文件恢复到发这条消息之前的样子，当前内容会被覆盖。命令行（Bash）造成的改动不会回退。',
  msgConfirmForkRewind: '将新开一个对话，并把文件恢复到发这条消息之前的样子，当前内容会被覆盖。命令行（Bash）造成的改动不会回退。',
  msgConfirmYes: '确定回退',
  msgConfirmCancel: '取消',
  msgForked: '已从这条消息分叉为新对话',
  msgRewound: (count: number): string =>
    `已恢复 ${count} 个文件。命令行（Bash）造成的改动不会回退。`,
  msgRewoundPartial: (restored: number, failed: number): string =>
    `已恢复 ${restored} 个文件，${failed} 个文件未能回退（命令行 Bash 造成的改动不会回退）：`,
  msgReverted: '已暂存回退到这里，下次发送才永久生效',
  msgActionFailed: '操作没有完成，请稍后再试',
  /** chat.v3 第三批：OpenCode 暂存回退横幅。 */
  revertBanner: (files: number): string =>
    files > 0
      ? `已回退到这里（含 ${files} 个文件改动）· 下次发送将永久提交回退`
      : '已回退到这里 · 下次发送将永久提交回退',
  revertRestore: '恢复',
  revertRestored: '已恢复回退前的内容',
  revertStagedError: '当前处于回退暂存状态，请再次发送以确认提交回退，或先点「恢复」',
  /** chat.v3 第三批：排队项编辑（replace）。 */
  queueEdit: '编辑',
  queueEditSave: '保存',
  queueEditCancel: '取消',
  queueEditFailed: '修改排队内容没有完成，请稍后再试',
  /** chat.v3 第三批：主动压缩。 */
  contextCompact: '立即压缩',
  contextCompactRunning: '正在压缩…',
  contextCompactFailed: '触发上下文压缩失败，请稍后再试',
  /** chat.v3 第三批：MCP 会话级控制。 */
  mcpConnect: '启用',
  mcpDisconnect: '断开',
  mcpReconnect: '重连',
  mcpControlNote: '这里的启停与重连只影响本对话；全局配置请到 Agent 配置 › MCP 服务。',
  mcpControlFailed: 'MCP 操作没有完成，请稍后再试',
  /** chat.v3 第三批：改动抽屉与会话导出。 */
  changesButton: '改动',
  sheetChangesTitle: '改动与导出',
  changesScopeTurn: '最近一轮',
  changesScopeChat: '整个对话',
  changesEmpty: '暂无文件改动',
  changesLoading: '正在读取改动…',
  changesFailed: '读取改动失败，请稍后再试',
  exportMarkdown: '导出 Markdown',
  exportJson: '导出 JSON',
  exportDone: '已导出对话',
  exportFailed: '导出对话失败，请稍后再试',
  /** chat.v3 第三批：子会话只读下钻。 */
  childEnter: '查看子会话',
  childBack: '返回主对话',
  childBanner: (title: string): string => `正在查看子会话（只读）：${title}`,
  childReadonlyPlaceholder: '子会话只能查看，返回主对话继续输入',
  childLoading: '正在加载子会话记录…',
  childEmpty: '子会话暂无消息记录',
  childFailed: '读取子会话失败，请稍后再试',
  /** chat.v3 第三批：历史面板（搜索 / 归档 / 重命名 / 未读）。 */
  historySearchPlaceholder: '搜索对话…',
  historyNoMatch: '没有匹配的对话',
  historyActiveTab: '进行中',
  historyArchivedTab: '已归档',
  historyRename: '重命名',
  historyRenameSave: '保存',
  historyRenameCancel: '取消',
  historyRenameFailed: '重命名没有完成，请稍后再试',
  historyArchive: '归档',
  historyUnarchive: '取消归档',
  historyArchiveNeedClose: '请先结束这个对话，再归档',
  historyArchiveConfirmTitle: '结束会话并归档',
  historyArchiveConfirmBody: (label: string): string =>
    `对话「${label}」尚未结束。归档前需要先结束会话（会停止正在进行的回复，历史记录会保留），确定要结束并归档吗？`,
  historyArchiveConfirmAction: '结束并归档',
  historyArchiveConfirmCancel: '取消',
  historyArchiveFailed: '归档操作没有完成，请稍后再试',
  historyUnread: '有新回复',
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
  agy: {
    default: '默认（逐项确认）',
    'accept-edits': '自动接受编辑',
    plan: '规划',
    bypassPermissions: '全部放行',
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
  notInstalled: '前往「Agent 配置 › 引擎版本」安装',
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
  notInstalled: '前往「Agent 配置 › 引擎版本」安装',
  emptyTitle: '和 AI 一起处理这个项目',
  emptyHint: (path: string): string => `对话在 ${path} 中进行`,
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
  referenceUnavailable: '先打开一个可编辑的文件，再引用到对话',
  referenceNoChat: '这里没有可用的对话，无法引用',
  folderPathCopied: (path: string): string => `已复制 ${path}`,
  copyFolderPath: '复制文件夹路径',
  closeTab: '关闭标签',
  closeOthers: '关闭其他标签',
  terminalEndedNotice: '这个会话已在设备上结束',
  endSession: '在设备上结束会话…',
  operationFailed: '操作没有完成，请稍后再试',
} as const

// ---------------------------------------------------------------------------
// Agent 配置中心（Phase C W2）
// 界面文案单一来源；不得出现 cwd / caps / chatId / rev 等字段名。
// ---------------------------------------------------------------------------

export const AGENT_UI = {
  viewLabel: 'Agent 配置',
  title: 'Agent 配置',
  importFromDevice: '从设备导入…',

  scope: {
    label: '范围',
    global: '全局 · 所有设备',
    menuTitle: '配置范围',
    menuGlobalHint: '默认',
    menuDeviceGroup: '按设备查看与单独设置',
    overrideCount: (count: number): string => `${count} 项单独设置`,
    allInherit: '全部沿用全局',
    offlineSuffix: ' · 离线',
  },

  sync: {
    dirty: '有未保存的更改',
    deviceSynced: (host: string): string => `${host} 已同步`,
    deviceOffline: (host: string): string => `${host} 离线 · 上线后同步`,
    global: (online: number, total: number, offline: readonly string[]): string =>
      offline.length === 0
        ? `已同步到 ${online}/${total} 台`
        : `已同步到 ${online}/${total} 台 · ${offline.join('、')} 上线后同步`,
  },

  sections: {
    model: '模型服务',
    instructions: '全局指令',
    skills: 'Skills',
    mcp: 'MCP 服务',
    agents: 'Subagents',
    engines: '引擎版本',
  },

  sectionGroups: {
    shared: '三引擎共用',
    device: '设备',
  },

  override: {
    onDevice: (host: string): string => `在 ${host} 上`,
    inheritSub: '跟随全局：全局修改后这里自动更新',
    customSub: '标了圆点的字段只在这台设备上不同，其余字段仍跟随全局',
    offSub: (name: string, host: string): string => `${name}不会出现在 ${host} 的图形对话里`,
    inherit: '沿用全局',
    custom: '单独设置',
    off: '在此设备停用',
    reset: '恢复为全局值',
    customTag: '单独设置',
    offTag: '已停用',
    onlyTag: (host: string): string => `仅 ${host}`,
    onlyLead: (host: string): string => `只在 ${host} 上使用`,
    onlySub: '在设备范围里新建的项目，其他设备不会收到。',
    promote: '改为所有设备使用',
  },

  common: {
    add: '新建',
    delete: '删除',
    deleteAll: '删除（所有设备）',
    deleteHint: '在全局范围里删除；设备上请用「在此设备停用」',
    fromDevice: '从设备导入…',
    edit: '编辑',
    preview: '预览',
    charCount: (count: number): string => `${count} 字`,
    loading: '正在读取 Agent 配置…',
    retry: '重试',
    expand: '展开',
    collapse: '收起',
    save: '保存',
    saving: '正在保存…',
    discard: '放弃更改',
    unsaved: (count: number): string => `有 ${count} 处未保存的更改（切换条目或范围不会丢失）`,
    saveHintGlobal: '保存后同步到所有在线设备；进行中的对话不受影响，新对话生效。',
    saveHintDevice: (host: string): string => `这里的修改只影响 ${host}。`,
    saveSuccessGlobal: (online: number): string =>
      `已保存，${online} 台在线设备已更新；离线设备上线后更新`,
    saveSuccessDevice: (host: string): string => `已保存，只影响 ${host}`,
    saveFailed: '没有保存成功，更改还在，可以重试。',
    conflict: '配置已在别处修改，已重新载入，请核对后再保存。',
    changedElsewhere: '配置已在别处修改，已重新载入。',
    leavingDirty: '有未保存的更改，离开会丢失。确定离开吗？',
    savedSecret: '密钥已保存（不会再显示原文）',
    clearedSecret: '密钥已清除',
  },

  model: {
    title: '模型服务',
    lead: '图形对话里三个引擎都通过这个服务调用模型。',
    name: '名称',
    namePlaceholder: '例如 magpie',
    address: '地址',
    addressHint: 'Claude、OpenCode 和 Codex 共用这个地址，接口方式自动适配。',
    addressError: '地址需要以 http:// 或 https:// 开头',
    secret: '密钥',
    secretHintGlobal: '保存后不再显示原文',
    secretHintDevice: '替换后只在这台设备使用',
    test: '连接测试',
    testGlobal: '从 starhive 服务发起',
    testDevice: (host: string): string => `从 ${host} 发起`,
    testNoKey: '还没有密钥，先填写再测试',
    testNoUrl: '先填写地址',
    testOffline: (host: string): string => `${host} 离线，无法从它测试`,
    testOk: (latencyMs: number): string => `连接正常，用时 ${(latencyMs / 1000).toFixed(1)} 秒`,
    testRunning: '正在测试…',
    advancedShow: '高级：查看各引擎实际使用的地址',
    advancedHide: '收起',
    defaults: '默认模型',
    defaultFor: (engine: string): string => `新建 ${engine} 对话时使用`,
    disabledTitle: (host: string): string => `已在 ${host} 停用模型服务`,
    disabledBody: '这台设备上的图形对话将无法开始，终端照常可用。',
    catalogTitle: '可选模型目录',
    catalogLead: '对话输入区从这里选择模型；默认模型仍由上面的「默认模型」决定。只在全局维护。',
    catalogAdd: (engine: string): string => `为 ${engine} 添加模型`,
    catalogEmpty: '还没有可选模型，当前只会显示默认模型。',
    catalogId: '模型 ID',
    catalogIdPlaceholder: '例如 group/main',
    catalogLabel: '显示名',
    catalogLabelPlaceholder: '例如 main',
    catalogVariants: 'Variants',
    catalogVariantsHint: '逗号分隔，例如 默认,high,max',
    catalogEfforts: 'Efforts',
    catalogEffortsHint: '逗号分隔，例如 low,medium,high,max',
    catalogThinking: '支持思考',
    catalogContext: '上下文上限',
    catalogContextPlaceholder: '例如 200000',
    catalogRemove: '移除',
    catalogDuplicate: '模型 ID 重复',
  },

  instructions: {
    title: '全局指令',
    lead: '每次图形对话开始时自动带上的说明。',
    commonTab: '通用',
    engineAppend: (engine: string): string => `${engine} 追加`,
    commonHint: '三个引擎都会带上这段内容。',
    engineHint: (engine: string): string =>
      `只在 ${engine} 对话里、接在通用内容后面追加。可留空。`,
    commonPlaceholder: '例如：用中文回复；改代码前先说明方案。',
    enginePlaceholder: (engine: string): string => `只给 ${engine} 的补充说明`,
    method: '方式',
    append: '在全局指令后追加',
    replace: '完全替换全局指令',
    appendPlaceholder: '只在这台设备上追加的内容',
    replacePlaceholder: '这台设备专用的全局指令',
    globalReference: '全局指令（只读参考）',
    empty: '（空）',
    disabledTitle: (host: string): string => `已在 ${host} 停用全局指令`,
    disabledBody: '这台设备上的对话不会带上全局指令。',
  },

  skills: {
    title: 'Skills',
    lead: 'Skill 是一段可复用的做事方法，引擎会在合适的时候自动使用。',
    emptyTitle: '还没有 Skills',
    emptyBody: 'Skill 是一段可复用的做事方法，引擎会在合适的时候自动使用。',
    newSkill: '新建 Skill',
    name: '名称',
    namePlaceholder: '例如 commit-zh',
    nameErrorEmpty: '名称不能为空',
    nameErrorFormat: '只能用小写字母、数字和连字符，例如 commit-zh',
    nameErrorDuplicate: '已经有同名的项目',
    description: '说明',
    descriptionPlaceholder: '一句话说明什么时候用',
    descriptionHint: '引擎根据这句话判断什么时候使用这个 Skill。',
    body: '正文',
    bodyPlaceholder: '写下具体步骤、约定和注意事项',
    attachments: (count: number): string => `附件 · ${count}`,
    dropHint: '把脚本或参考文件拖到这里；.sh / .py / .mjs 自动设为可执行',
    dropHintLocked: '附件跟随全局，不能在单台设备上单独设置',
    addFile: '添加文件…',
    script: '脚本 · 可执行',
    reference: '参考资料',
    remove: '移除',
  },

  mcp: {
    title: 'MCP 服务',
    lead: 'MCP 服务让引擎能调用外部工具，比如笔记、数据库，或另一个 agent。',
    emptyTitle: '还没有 MCP 服务',
    emptyBody: 'MCP 服务让引擎能调用外部工具，比如笔记、数据库，或另一个 agent。',
    newMcp: '新建 MCP 服务',
    name: '名称',
    type: '类型',
    local: '本地命令',
    remote: '远程地址',
    localHint: '在设备上启动一个程序',
    remoteHint: '连接一个网络服务',
    command: '命令',
    commandPlaceholder: '例如 npx 或 codex',
    commandError: '需要填写启动命令',
    args: '参数',
    argsHint: '每一项单独一个参数，不用操心空格和引号。',
    argsPlaceholder: '输入后按回车添加',
    cwd: '工作目录',
    cwdSub: '服务启动时所在的文件夹',
    cwdPlaceholder: '可留空',
    cwdHint: 'Claude 不支持单独的工作目录：填写后，Claude 对话里会忽略这一项。',
    env: '环境变量',
    envPlaceholder: '例如 API_TOKEN',
    envSub: '令牌请设为「密钥」',
    headers: '请求头',
    headersPlaceholder: '例如 Authorization',
    headersSub: '令牌请设为「密钥」',
    transport: '连接方式',
    http: '流式 HTTP',
    sse: '旧式 SSE',
    transportHint: '大多数服务用流式 HTTP；只有老服务才需要旧式 SSE。',
    sseHint: 'Codex 不支持旧式 SSE：这个服务在 Codex 对话里不可用。',
    timeout: '超时',
    startup: '启动等待',
    startupHint: '超过这个时间没启动好就放弃',
    call: '单次调用',
    callHint: '一次工具调用最长等待',
    seconds: '秒',
    normal: '普通',
    secret: '密钥',
    addRow: '添加一行',
    deleteRow: '删除这一行',
    localTag: '本地命令',
    remoteTag: '远程地址',
  },

  agents: {
    title: 'Subagents',
    lead: 'Subagent 是带着专门指令和工具范围的助手，对话里可以把子任务交给它。',
    emptyTitle: '还没有 Subagents',
    emptyBody: 'Subagent 是带着专门指令和工具范围的助手，对话里可以把子任务交给它。',
    newAgent: '新建 Subagent',
    name: '名称',
    namePlaceholder: '例如 fixer',
    description: '说明',
    descriptionPlaceholder: '什么时候把任务交给它',
    descriptionHint: '主对话根据这句话决定是否交给它。',
    model: '模型',
    modelFollow: '跟随对话的模型',
    modelByEngine: '按引擎设置',
    modelByEngineSet: '（已有单独设置）',
    modelByEngineSame: '同上面的设置',
    tools: '工具与权限',
    toolsSub: '它能做哪些操作',
    toolAll: '全部可用',
    toolSome: '仅限所选',
    toolsLimitHint: 'Codex 无法限制工具。选「仅限所选」后，需要确认它在 Codex 里怎么处理。',
    prompt: '指令',
    promptPlaceholder: '它的角色、做事方式和边界',
  },

  tools: {
    read: '读取文件',
    search: '搜索代码',
    edit: '编辑文件',
    run: '运行命令',
    web: '联网查询',
    mcp: '使用 MCP 服务',
  },

  compat: {
    full: '完全支持',
    partial: '部分生效',
    off: '不可用',
    confirm: '待确认',
    unused: '不使用',
    cardTitle: '按引擎的兼容情况',
    engineHint: (engine: string): string => `点击切换是否在 ${engine} 中使用`,
    codexInstr: '在 Codex 中仅用指令',
    codexOff: '在 Codex 中停用',
    rechoose: '重新选择',
    codexConfirmChosen: 'Codex 里仅指令生效：工具与权限限制无法带过去',
    codexOffChosen: '已选择在 Codex 中停用',
    reasons: {
      'codex.agent.tool-restriction':
        'Codex 无法限制这个 Subagent 能用的工具。限制失效可能让它做超出预期的修改，确认前暂不在 Codex 中提供。',
      'claude.mcp.cwd-ignored': 'Claude 不支持单独的工作目录，Claude 对话里会忽略这一项',
      'codex.mcp.sse-unsupported': 'Codex 不支持旧式 SSE 连接，这个服务在 Codex 对话里不可用',
      'opencode.mcp.sse-unsupported': 'OpenCode 不支持旧式 SSE 连接，这个服务在 OpenCode 对话里不可用',
      'agy.mcp.sse-unsupported': 'Antigravity 不支持旧式 SSE 连接，这个服务在 Antigravity 对话里不可用',
      'agy.unsupported': 'Antigravity 对话暂不使用这一项',
    } as Record<string, string>,
  },

  engines: {
    title: '引擎版本',
    lead: '图形对话用到的引擎由 starhive 统一安装到各设备，只在版本变化或缺失时安装。',
    lockHint: '锁定版本 · 所有设备统一',
    autoInstall: '自动安装',
    autoInstallHint:
      '设备上线、锁定版本变化或发现缺失时自动安装；已就绪的不会重装，进行中的对话不受影响。',
    autoOn: '开',
    autoOff: '关',
    autoOnToast: '已开启自动安装',
    autoOffToast: '已关闭自动安装，缺失的引擎需要手动安装',
    devicePolicy: (host: string): string => `在 ${host} 上`,
    devicePolicyHint: '按锁定版本安装；也可以让这台设备不安装',
    install: '安装',
    installNow: '立即安装',
    manual: '手动安装',
    dontInstall: '在此设备不安装',
    installToast: (host: string, engine: string): string => `正在 ${host} 上安装 ${engine}`,
    dontInstallToast: (host: string, engine: string): string =>
      `${host} 不再安装 ${engine}（已装的保留，不再更新）`,
    installAgainToast: (host: string, engine: string): string =>
      `${host} 将按锁定版本安装 ${engine}`,
    installStatus: '安装状态',
    fails: (count: number): string => `${count} 项失败`,
    tableDevice: '设备',
    statusReady: '已就绪',
    statusInstalling: (progress: number): string => `安装中 ${Math.round(progress * 100)}%`,
    statusMissing: '需安装',
    statusFailed: '失败',
    statusNotInstalled: '未安装',
    statusCurrent: (version: string): string => `当前 ${version}`,
    statusLastReport: '上次报告',
    installingHint: '对话不受影响',
    offlineInstall: '离线，上线后自动安装',
    deviceOutdated: '设备端需要更新',
    deviceOutdatedHint: '更新后才能统一安装',
    notInstallCell: '不安装',
    notInstallHint: '已设置为此设备不用',
    retry: '重试',
    viewReason: '查看原因',
    legend:
      '已就绪 = 版本一致可用 · 安装中 = 正在下载或安装 · 需安装 = 缺失或版本不一致 · 失败 = 可查看原因后重试，原有版本不受影响。',
    sections: '安装状态',
    /** 系统引擎（Antigravity）：设备自己安装与登录，这里只有启停与状态，没有安装/更新。 */
    systemTitle: 'Antigravity（系统安装）',
    systemHint: '使用设备上自己安装并登录的 agy，starhive 不安装也不更新。停用后不能新建 Antigravity 对话。',
    systemOn: '启用',
    systemOff: '停用',
    systemDevice: (host: string): string => `Antigravity（系统安装）在 ${host} 上`,
    systemDeviceHint: '可以只在这台设备上启用或停用',
    systemInherit: (enabled: boolean): string => `跟随全局（${enabled ? '启用' : '停用'}）`,
    systemColumn: '系统安装',
    statusSystem: (version: string | undefined): string =>
      version === undefined ? '系统安装' : `系统安装 · v${version.replace(/^v/i, '')}`,
    statusSystemMissing: '未安装',
    statusSystemMissingHint: '在设备上安装 agy 并登录后可用',
    statusSystemFailed: '检测失败',
    statusSystemDisabled: '已在 Agent 配置中停用',
    systemLegend: 'Antigravity 由设备自己安装与更新，这里只显示检测到的版本。',
  },

  wizard: {
    title: '导入现有配置',
    steps: ['选择设备', '选择内容', '补填密钥', '确认导入'],
    selectDeviceHint:
      '选一台设备，读取它上面现有的 Claude、Codex、OpenCode 配置。只读取，不会改动那台设备。',
    local: '本机',
    offlineCannotRead: '离线，无法读取',
    reading: '正在读取…',
    readConfig: '读取配置',
    cancel: '取消',
    back: '上一步',
    next: '下一步',
    later: '稍后填写，下一步',
    import: '导入',
    scanning: '正在读取…',
    emptyResult: (host: string): string => `${host} 上没有找到可导入的配置`,
    emptyResultHint: '这台设备上没有 Claude、Codex 或 OpenCode 的个人配置。可以换一台设备，或从空白开始。',
    close: '关闭',
    step2Hint: (host: string): string => `在 ${host} 上找到以下内容，取消勾选的不会导入。`,
    groupCount: (count: number): string => `${count}`,
    selected: (count: number): string => `已选 ${count} 项`,
    existingTag: '已存在，勾选则覆盖',
    codexConfirmTag: 'Codex 中需确认',
    modelKeyNeeded: '密钥需要重新填写',
    skippedTitle: '已跳过 · 本期不管理',
    skippedHint: '不导入，设备上的原样保留',
    keyStepHint:
      '导入不会读取设备上的密钥原文。需要的密钥在这里重新填写，也可以稍后在对应页面填写。',
    noSecretNeeded: '所选内容不需要密钥。',
    modelKey: 'magpie 的密钥',
    modelKeyHint: '模型服务必需；不填则图形对话暂时不能用',
    mcpToken: (name: string): string => `${name} 请求头令牌`,
    mcpTokenHint: '如果这个服务需要令牌',
    filled: '已填写',
    refill: '重填',
    pasteSecret: '粘贴密钥',
    saveSecret: '保存',
    valueRequired: '请先粘贴密钥',
    targetTitle: '用在哪里',
    targetGlobal: '作为全局配置（推荐）',
    targetGlobalHint: '所有设备的图形对话都会用上；之后可以按设备单独调整',
    targetDevice: (host: string): string => `只用于 ${host}`,
    targetDeviceHint: '其他设备不会收到',
    willImport: '将导入',
    needConfirm: (count: number): string => `导入后有 ${count} 项需要你确认`,
    needConfirmBody: (names: string): string =>
      `${names} 限制了可用工具，Codex 无法表达这种限制。确认前它们不会出现在 Codex 对话里，Claude 和 OpenCode 不受影响。`,
    keyMissingTitle: '模型服务的密钥还没填',
    keyMissingBody: '导入后到「模型服务」填写，之前图形对话暂时不能用。',
    imported: (count: number, target: string): string => `已导入 ${count} 项${target}`,
    importedGlobalTarget: '，同步到在线设备',
    importedDeviceTarget: (host: string): string => `，只用于 ${host}`,
    scanFailed: '读取配置没有完成，请稍后再试。',
    applyFailed: '导入没有完成，请稍后再试。',
  },

  secrets: {
    configured: (time: string): string => `已配置${time === '' ? '' : ` · ${time}更新`}`,
    needsValue: '需要填写',
    notSet: '未设置',
    fill: '填写',
    replace: '替换',
    clear: '清除',
    clearHint: '清除后，用到这个密钥的对话会连不上。',
    clearOk: '清除',
    save: '保存',
    cancel: '取消',
    pastePlaceholder: '粘贴新的密钥',
    valueRequired: '请先粘贴密钥',
    hintGlobal: '保存后不再显示原文',
    hintDevice: (host: string): string => `替换后只在这台设备使用`,
    justNow: '刚刚',
  },

  empty: {
    welcomeTitle: '统一管理图形对话的 Agent 配置',
    welcomeBody:
      '模型服务、全局指令、Skills、MCP 服务和 Subagents 在这里设置一次，所有设备上的 Claude、Codex、OpenCode 图形对话都会用上；也可以给某台设备单独调整。',
    importFrom: (host: string): string => `从 ${host} 导入现有配置`,
    startBlank: '从空白开始',
    footnote: '导入只读取那台设备上的配置，不会改动它。插件和 Hooks 本期不管理。',
    sectionSkills: '还没有 Skills',
  },

  banner: {
    readOnly: '你当前只能查看，修改需要管理员登录。',
    deviceOffline: (host: string, seen: string): string =>
      `${host} 离线（${seen}在线）。修改会先保存，它上线后自动生效。`,
    deviceOutdated: (host: string): string =>
      `${host} 的设备端版本较旧，更新后才能使用统一的 Agent 配置。`,
    update: '去更新',
    modelKeyMissing: '模型服务还没有密钥，图形对话暂时无法使用。',
    goFill: '去填写',
  },

  errors: {
    loadTitle: '暂时读不到 Agent 配置',
    loadBody: 'starhive 服务没有响应。已保存的配置不受影响，设备上的对话照常可用。',
    saveInvalid: '有需要修正的地方，先处理再保存。',
  },
} as const
