import {
  deriveTaskDeliveryMode,
  hasInplaceBranchDrift,
  isHighPriorityTaskConfirmation,
  projectDisplayName,
  type HostAgentStateBoard,
  type InplaceBranchHealth,
  type TaskIntent,
  type TaskTriggerRecord,
} from '@starhive/protocol'

import { safeSliceChars } from './storeHelpers.js'

export interface DeviceWorkspaceStateView {
  allowedRoots: readonly string[]
  deviceWorkspaceReady: boolean
}

export const MAX_COMPACT_ACTIVE_TASKS = 15
export const MAX_COMPACT_CONFIRMATIONS = 15
export const MAX_COMPACT_DECISIONS = 15
export const MAX_COMPACT_TRIGGERS = 10
export const MAX_DELTA_LINES_BEFORE_BASELINE = 12
export const MAX_DELTA_BYTES_BEFORE_BASELINE = 1_200

export interface StaticProjectTopology {
  projectPath: string
  vcsKind?: 'git-remote' | 'git-local' | 'git-empty' | 'non-git'
  remoteProvider?: string
  remoteRepo?: string
  scmBound?: boolean
}

export interface StaticClusterDeviceTopology {
  deviceId: string
  hostname: string
  role: string
  engines?: readonly string[]
}

export interface StaticTopologyInput {
  deviceWorkspace?: DeviceWorkspaceStateView
  projects?: readonly StaticProjectTopology[]
  clusterDevices?: readonly StaticClusterDeviceTopology[]
}

export interface CompactActiveTask {
  key: string
  chatId: string
  projectName: string
  title: string
  turnState: string
  statusTag: string
  ciState?: string
  blockedKind?: string
  blockedSummary?: string
  branchDrift?: string
  recycleStalled?: boolean
  stallLevel?: 'warn' | 'critical'
  activeToolSummary?: string
  remoteTag?: string
  bindingTag?: string
}

export interface CompactPendingConfirmation {
  key: string
  state: string
  category: string
  severity?: string
  chatId: string
  projectName: string
  title: string
  reportSeq?: number
  summary: string
  remoteTag?: string
}

export interface CompactPendingDecision {
  key: string
  kind: string
  chatId: string
  requestId: string
  projectName: string
  taskTitle: string
  questionKey?: string
  summary: string
  options?: string[]
  questionsText?: string
  remoteTag?: string
}

export interface CompactPendingTrigger {
  key: string
  id: string
  name: string
  status: string
  cond: string
  thenKind: string
}

export interface CompactAbnormalDevice {
  key: string
  deviceId: string
  hostname: string
  status: 'offline' | 'needs_upgrade' | 'readonly'
}

export interface CompactLiveBoardSnapshot {
  pendingDecisions: CompactPendingDecision[]
  totalPendingDecisions: number
  pendingConfirmations: CompactPendingConfirmation[]
  lowPriorityPlanApprovals: number
  activeTasks: CompactActiveTask[]
  totalActiveTasks: number
  pendingTriggers: CompactPendingTrigger[]
  abnormalDevices: CompactAbnormalDevice[]
}

function oneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/[\r\n]+/g, ' ').trim()
  return collapsed.length > maxChars ? `${safeSliceChars(collapsed, maxChars - 1)}…` : collapsed
}

function formatStaticProjectVcs(p: StaticProjectTopology): string {
  if (p.vcsKind === 'git-remote') {
    const repo =
      p.remoteProvider !== undefined && p.remoteRepo !== undefined
        ? `${p.remoteProvider}:${oneLine(p.remoteRepo, 80)}`
        : p.remoteRepo !== undefined
          ? oneLine(p.remoteRepo, 80)
          : (p.remoteProvider ?? '远端')
    const scm = p.scmBound === true ? 'PR/CI可用' : '未绑SCM'
    return ` | Git远端(${repo}, ${scm})`
  }
  if (p.vcsKind === 'git-local') return ' | 纯本地Git'
  if (p.vcsKind === 'git-empty') return ' | 空Git'
  if (p.vcsKind === 'non-git') return ' | 非Git'
  return ''
}

/** 从 stateBoard 提取不含动态计数与时间戳的静态拓扑（供 Layer 0 systemPrefix 固化）。 */
export function extractStaticTopologyFromBoard(
  board: HostAgentStateBoard,
  deviceWorkspace?: DeviceWorkspaceStateView,
): StaticTopologyInput {
  const projects =
    board.projectOverviews !== undefined
      ? board.projectOverviews
          .map(p => ({
            projectPath: p.projectPath,
            ...(p.vcsKind !== undefined ? { vcsKind: p.vcsKind } : {}),
            ...(p.remoteProvider !== undefined ? { remoteProvider: p.remoteProvider } : {}),
            ...(p.remoteRepo !== undefined ? { remoteRepo: p.remoteRepo } : {}),
            ...(p.scmBound !== undefined ? { scmBound: p.scmBound } : {}),
          }))
          .sort((a, b) => a.projectPath.localeCompare(b.projectPath))
      : undefined
  const clusterDevices =
    board.clusterDevices !== undefined
      ? board.clusterDevices
          .filter(d => !d.isSelf)
          .map(d => ({
            deviceId: d.deviceId,
            hostname: d.hostname,
            role: d.role,
            ...(d.engines !== undefined && d.engines.length > 0 ? { engines: [...d.engines].sort() } : {}),
          }))
          .sort((a, b) => a.deviceId.localeCompare(b.deviceId))
      : undefined
  return {
    ...(deviceWorkspace !== undefined ? { deviceWorkspace } : {}),
    ...(projects !== undefined ? { projects } : {}),
    ...(clusterDevices !== undefined && clusterDevices.length > 0 ? { clusterDevices } : {}),
  }
}

/** 渲染 Layer 0 静态底座文本（字典序稳定、无时间戳/动态计数，确保 Prompt Cache 恒定）。 */
export function renderLayer0StaticTopology(input: StaticTopologyInput): string {
  const sections: string[] = []
  if (input.deviceWorkspace !== undefined) {
    const roots = [...input.deviceWorkspace.allowedRoots]
      .sort()
      .map(r => oneLine(r, 200))
      .join(', ')
    const wsStatus = input.deviceWorkspace.deviceWorkspaceReady ? '已就绪' : '未启用'
    sections.push(`### 设备工作区白名单\n- 根目录白名单: ${roots} | 设备级隐藏系统工作区: ${wsStatus}`)
  }
  if (input.projects !== undefined) {
    const sorted = [...input.projects].sort((a, b) => a.projectPath.localeCompare(b.projectPath))
    if (sorted.length === 0) {
      sections.push(
        '### 托管项目拓扑 (0)\n- (无托管项目；可 register_project 新建注册或 create_device_task 执行设备任务)',
      )
    } else {
      const lines = sorted.map(p => `- ${oneLine(p.projectPath, 200)}${formatStaticProjectVcs(p)}`)
      sections.push(`### 托管项目拓扑 (${sorted.length})\n${lines.join('\n')}`)
    }
  }
  if (input.clusterDevices !== undefined && input.clusterDevices.length > 0) {
    const sorted = [...input.clusterDevices].sort((a, b) => a.deviceId.localeCompare(b.deviceId))
    const lines = sorted.slice(0, 24).map(d => {
      const eng = d.engines && d.engines.length > 0 ? ` | 引擎:${d.engines.join(',')}` : ''
      return `- [${oneLine(d.hostname, 64)}|${d.deviceId}] 角色:${d.role}${eng}`
    })
    sections.push(`### 集群静态节点表 (${sorted.length})\n${lines.join('\n')}`)
  }
  if (sections.length === 0) return ''
  return `## 集群与工作区静态拓扑（Layer 0 固定底座）\n${sections.join('\n\n')}`
}

function formatCompactBranchDrift(health: InplaceBranchHealth | undefined): string | undefined {
  if (!hasInplaceBranchDrift(health) || health === undefined) return undefined
  const parts: string[] = []
  if (health.isDetached === true) {
    parts.push('detached')
  } else if (
    health.currentBranch !== undefined &&
    health.defaultBranch !== undefined &&
    health.currentBranch !== health.defaultBranch
  ) {
    parts.push(`${oneLine(health.currentBranch, 32)}≠${oneLine(health.defaultBranch, 24)}`)
  }
  if ((health.behindDefaultBranch ?? 0) > 0) parts.push(`-${health.behindDefaultBranch}`)
  return parts.length > 0 ? `主目录漂移(${parts.join(',')})` : undefined
}

/** 提取极简动态状态快照（移除 generatedAt、冷项目、Cron、归档里程碑与分钟级计时器）。 */
export function extractCompactLiveBoardSnapshot(
  board: HostAgentStateBoard,
  pendingTriggers?: readonly TaskTriggerRecord[],
): CompactLiveBoardSnapshot {
  const pendingDecisions: CompactPendingDecision[] = board.pendingDecisions
    .slice(0, MAX_COMPACT_DECISIONS)
    .map(d => {
      const remoteTag =
        d.isRemote === true && d.deviceId !== undefined
          ? `[远端:${oneLine(d.deviceHostname ?? d.deviceId, 32)}|${d.deviceId}]`
          : undefined
      const questionsText =
        d.questions !== undefined && d.questions.length > 1
          ? d.questions
              .map((q, idx) => {
                const opts =
                  q.options.length > 0
                    ? `[${q.options.map(o => `${o.label}=${o.value}`).join('/')}]`
                    : ''
                return `Q${idx + 1}(${q.key}):${oneLine(q.question, 72)}${opts}`
              })
              .join('; ')
          : undefined
      return {
        key: `${d.deviceId ?? 'local'}:${d.chatId}:${d.requestId}`,
        kind: d.kind,
        chatId: d.chatId,
        requestId: d.requestId,
        projectName: projectDisplayName(d.projectPath),
        taskTitle: oneLine(d.taskTitle, 48),
        ...(d.questionKey !== undefined ? { questionKey: d.questionKey } : {}),
        summary: oneLine(d.summary, 120),
        ...(d.options !== undefined && d.options.length > 0
          ? { options: d.options.map(o => oneLine(o, 48)) }
          : {}),
        ...(questionsText !== undefined ? { questionsText } : {}),
        ...(remoteTag !== undefined ? { remoteTag } : {}),
      }
    })
    .sort((a, b) => a.key.localeCompare(b.key))

  const allConfirmations = (board.pendingTaskConfirmations ?? []).filter(c => c.state !== 'resolved')
  const highPriority = allConfirmations.filter(isHighPriorityTaskConfirmation)
  const lowPriorityPlanApprovals = allConfirmations.length - highPriority.length
  const pendingConfirmations: CompactPendingConfirmation[] = highPriority
    .slice(0, MAX_COMPACT_CONFIRMATIONS)
    .map(c => ({
      key: `${c.taskRef.deviceId ?? 'local'}:${c.taskRef.chatId}`,
      state: c.state,
      category: c.category,
      ...(c.severity !== undefined ? { severity: c.severity } : {}),
      chatId: c.taskRef.chatId,
      projectName: projectDisplayName(c.taskRef.projectPath),
      title: oneLine(c.taskRef.title, 48),
      ...(c.reportSeq !== undefined ? { reportSeq: c.reportSeq } : {}),
      summary: oneLine(c.summary, 100),
      ...(c.taskRef.deviceId !== undefined
        ? { remoteTag: `[远端:${oneLine(c.taskRef.deviceHostname ?? c.taskRef.deviceId, 32)}|${c.taskRef.deviceId}]` }
        : {}),
    }))
    .sort((a, b) => a.key.localeCompare(b.key))

  const activeTasks: CompactActiveTask[] = board.activeTasks
    .slice(0, MAX_COMPACT_ACTIVE_TASKS)
    .map(t => {
      const wsMode = t.workspaceMode ?? (t.branch !== undefined ? 'worktree' : 'inplace')
      const intent: TaskIntent = t.taskIntent ?? 'execute'
      const vcsKind = t.vcsKind ?? (wsMode === 'worktree' ? 'git-remote' : 'non-git')
      const deliveryMode =
        t.deliveryMode ?? deriveTaskDeliveryMode({ taskIntent: intent, workspaceMode: wsMode, vcsKind })
      const bgTotal = (t.runningSubagents ?? 0) + (t.runningBgTasks ?? 0)
      const turnState = bgTotal > 0 ? `${t.turnState}(sub:${bgTotal})` : t.turnState
      const prLabel =
        t.prState === 'closed' && t.mergedLocally !== true
          ? t.prNumber !== undefined
            ? `PR#${t.prNumber}(closed)`
            : 'PR已关'
          : t.prNumber !== undefined
            ? `PR#${t.prNumber}(${t.prDraft === true ? 'draft' : (t.prState ?? '?')}${t.autoMerge === true && t.prState !== 'merged' && t.prDraft !== true ? ',auto' : ''})`
            : '无PR'
      const statusTag =
        intent === 'ops'
          ? 'ops'
          : intent === 'explore'
            ? 'explore'
            : intent === 'plan'
              ? 'plan'
              : deliveryMode === 'local-merge'
                ? t.mergedLocally === true
                  ? '本地已合'
                  : t.autoMergeLocal === true
                    ? '本地待合(auto)'
                    : '本地待合'
                : deliveryMode === 'apply-copy'
                  ? t.appliedCopyAt !== undefined && t.hasUnappliedCopyChanges !== true
                    ? '副本已回写'
                    : '副本待回写'
                  : deliveryMode === 'inplace-direct'
                    ? '直写'
                    : deliveryMode === 'none'
                      ? wsMode === 'copy'
                        ? '副本'
                        : '主目录'
                      : prLabel
      const ciState =
        deliveryMode === 'pr' && t.prNumber !== undefined && t.prState !== 'closed' && t.ciState !== undefined
          ? t.ciState
          : undefined
      const branchDrift = wsMode === 'inplace' ? formatCompactBranchDrift(t.inplaceBranchHealth) : undefined
      const stallLevel =
        t.turnState === 'running' && (t.stallLevel === 'warn' || t.stallLevel === 'critical')
          ? t.stallLevel
          : undefined
      const bindingParts = [
        ...(t.managedMissionId !== undefined ? [`M:${t.managedMissionId}`] : []),
        ...(t.ownerPlanChatId !== undefined ? [`P:${t.ownerPlanChatId}`] : []),
      ]
      return {
        key: `${t.deviceId ?? 'local'}:${t.chatId}`,
        chatId: t.chatId,
        projectName: projectDisplayName(t.projectPath),
        title: oneLine(t.title, 44),
        turnState,
        statusTag,
        ...(ciState !== undefined ? { ciState } : {}),
        ...(t.blockedKind !== undefined ? { blockedKind: t.blockedKind } : {}),
        ...(t.blockedSummary !== undefined ? { blockedSummary: oneLine(t.blockedSummary, 72) } : {}),
        ...(branchDrift !== undefined ? { branchDrift } : {}),
        ...(t.recycleStalled === true ? { recycleStalled: true } : {}),
        ...(stallLevel !== undefined ? { stallLevel } : {}),
        ...(stallLevel !== undefined && t.activeToolSummary
          ? { activeToolSummary: oneLine(t.activeToolSummary, 48) }
          : {}),
        ...(t.isRemote === true && t.deviceId !== undefined
          ? { remoteTag: `[远端:${oneLine(t.deviceHostname ?? t.deviceId, 32)}|${t.deviceId}]` }
          : {}),
        ...(bindingParts.length > 0 ? { bindingTag: bindingParts.join(',') } : {}),
      }
    })
    .sort((a, b) => a.key.localeCompare(b.key))

  const triggers: CompactPendingTrigger[] = (pendingTriggers ?? [])
    .slice(0, MAX_COMPACT_TRIGGERS)
    .map(tr => {
      const cond =
        tr.when.kind === 'timer'
          ? `timer@${tr.when.fireAt}`
          : tr.when.kind === 'task_event'
            ? `ev:${tr.when.target.chatId}[${tr.when.on.join(',')}]`
            : tr.when.kind === 'node_version'
              ? `ver:${tr.when.nodeId ?? 'local'}>${tr.when.baselineVersion}`
              : `barrier:${Object.keys(tr.when.satisfied).length}/${tr.when.targets.length}`
      const status =
        tr.status === 'delayed' && tr.delayedUntil !== undefined
          ? `delayed@${tr.delayedUntil}`
          : tr.status
      return {
        key: tr.id,
        id: tr.id,
        name: oneLine(tr.name, 48),
        status,
        cond,
        thenKind: tr.then.kind,
      }
    })
    .sort((a, b) => a.key.localeCompare(b.key))

  const abnormalDevices: CompactAbnormalDevice[] = (board.clusterDevices ?? [])
    .filter(d => !d.isSelf && (!d.online || !d.supportsRemoteHost || !d.canDispatch))
    .map(d => ({
      key: d.deviceId,
      deviceId: d.deviceId,
      hostname: oneLine(d.hostname, 32),
      status: !d.online ? ('offline' as const) : !d.supportsRemoteHost ? ('needs_upgrade' as const) : ('readonly' as const),
    }))
    .sort((a, b) => a.key.localeCompare(b.key))

  return {
    pendingDecisions,
    totalPendingDecisions: board.pendingDecisions.length,
    pendingConfirmations,
    lowPriorityPlanApprovals,
    activeTasks,
    totalActiveTasks: board.activeTasks.length,
    pendingTriggers: triggers,
    abnormalDevices,
  }
}

function formatDecisionLine(d: CompactPendingDecision): string {
  const remote = d.remoteTag ? `${d.remoteTag} ` : ''
  if (d.questionsText !== undefined) {
    return `[${d.kind}] ${remote}[${d.projectName}] task=${d.chatId} req=${d.requestId} (${d.taskTitle}): ${d.questionsText}`
  }
  const keyHint = d.questionKey !== undefined ? ` key=${d.questionKey}` : ''
  const opts = d.options !== undefined && d.options.length > 0 ? ` 选项:[${d.options.join('/')}]` : ''
  return `[${d.kind}] ${remote}[${d.projectName}] task=${d.chatId} req=${d.requestId}${keyHint} (${d.taskTitle}): ${d.summary}${opts}`
}

function formatConfirmationLine(c: CompactPendingConfirmation): string {
  const remote = c.remoteTag ? `${c.remoteTag} ` : ''
  const st = c.state === 'replied' ? '处理中' : '待确认'
  const sev = c.severity !== undefined ? `/${c.severity}` : ''
  const seq = c.reportSeq !== undefined ? ` #${c.reportSeq}` : ''
  return `[${st}/${c.category}${sev}] ${remote}[${c.projectName}] ${c.chatId}「${c.title}」${seq}: ${c.summary}`
}

function formatTaskLine(t: CompactActiveTask): string {
  const remote = t.remoteTag ? `${t.remoteTag} ` : ''
  const ci = t.ciState !== undefined ? ` CI:${t.ciState}` : ''
  const drift = t.branchDrift !== undefined ? ` ⚠️${t.branchDrift}` : ''
  const stalled = t.recycleStalled === true ? ' ⏳>24h' : ''
  const stall =
    t.stallLevel !== undefined
      ? ` [疑似卡死:${t.stallLevel}${t.activeToolSummary ? `·${t.activeToolSummary}` : ''}]`
      : ''
  const blocked =
    t.blockedKind !== undefined ? ` ⚠️阻塞[${t.blockedKind}]:${t.blockedSummary ?? ''}` : ''
  const binding = t.bindingTag !== undefined ? ` (${t.bindingTag})` : ''
  return `${remote}${t.chatId} | [${t.projectName}] | ${t.title} | ${t.turnState} | ${t.statusTag}${ci}${binding}${drift}${stalled}${stall}${blocked}`
}

function formatTriggerLine(tr: CompactPendingTrigger): string {
  return `${tr.id} | ${tr.name} (${tr.status}, ${tr.cond} -> ${tr.thenKind})`
}

function formatDeviceLine(d: CompactAbnormalDevice): string {
  const label = d.status === 'offline' ? '离线' : d.status === 'needs_upgrade' ? '需升级' : '仅只读'
  return `[${d.hostname}|${d.deviceId}] ${label}`
}

/** 渲染新 Epoch 首轮紧凑状态基线（目标 ≤1.2KB，彻底无时间戳与冷数据）。 */
export function renderCompactLiveBoardBaseline(snapshot: CompactLiveBoardSnapshot): string {
  const lines: string[] = ['【状态基线】']
  if (snapshot.pendingDecisions.length > 0) {
    lines.push(`待拍板(${snapshot.totalPendingDecisions}):`)
    for (const d of snapshot.pendingDecisions) lines.push(`- ${formatDecisionLine(d)}`)
  }
  if (snapshot.pendingConfirmations.length > 0) {
    lines.push(`待确认(${snapshot.pendingConfirmations.length}):`)
    for (const c of snapshot.pendingConfirmations) lines.push(`- ${formatConfirmationLine(c)}`)
  }
  if (snapshot.lowPriorityPlanApprovals > 0) {
    lines.push(`- （另有 ${snapshot.lowPriorityPlanApprovals} 条低/中危巡检 Plan 待审）`)
  }
  if (snapshot.activeTasks.length > 0) {
    lines.push(`活跃任务(${snapshot.totalActiveTasks}):`)
    for (const t of snapshot.activeTasks) lines.push(`- ${formatTaskLine(t)}`)
    if (snapshot.totalActiveTasks > snapshot.activeTasks.length) {
      lines.push(
        `- …其余 ${snapshot.totalActiveTasks - snapshot.activeTasks.length} 个任务用 get_state_snapshot(section="tasks") 查询`,
      )
    }
  }
  if (snapshot.pendingTriggers.length > 0) {
    lines.push(`挂起触发器(${snapshot.pendingTriggers.length}):`)
    for (const tr of snapshot.pendingTriggers) lines.push(`- ${formatTriggerLine(tr)}`)
  }
  if (snapshot.abnormalDevices.length > 0) {
    lines.push(`节点异常: ${snapshot.abnormalDevices.map(formatDeviceLine).join(' ; ')}`)
  }
  if (lines.length === 1) {
    return '【状态基线】当前无活跃任务、无待确认或待拍板事项。'
  }
  return lines.join('\n')
}

function diffKeyedItems<T extends { key: string }>(
  prev: readonly T[],
  curr: readonly T[],
  label: string,
  format: (item: T) => string,
  formatRemoved: (item: T) => string,
  out: string[],
): void {
  const prevMap = new Map(prev.map(item => [item.key, item]))
  const currMap = new Map(curr.map(item => [item.key, item]))
  for (const item of curr) {
    const old = prevMap.get(item.key)
    if (old === undefined) {
      out.push(`+ [${label}] ${format(item)}`)
    } else if (format(old) !== format(item)) {
      out.push(`~ [${label}] ${format(item)}`)
    }
  }
  for (const old of prev) {
    if (!currMap.has(old.key)) {
      out.push(`- [${label}] ${formatRemoved(old)}`)
    }
  }
}

/** 计算同 Epoch 增量状态 Delta；无实质变化返回空串（0 字节），大变更自动回退为紧凑基线。 */
export function renderCompactLiveBoardDelta(
  prev: CompactLiveBoardSnapshot,
  curr: CompactLiveBoardSnapshot,
): { text: string; isBaseline: boolean } {
  const diffLines: string[] = []
  diffKeyedItems(
    prev.pendingDecisions,
    curr.pendingDecisions,
    '待拍板',
    formatDecisionLine,
    d => `task=${d.chatId} req=${d.requestId} 已解决`,
    diffLines,
  )
  diffKeyedItems(
    prev.pendingConfirmations,
    curr.pendingConfirmations,
    '待确认',
    formatConfirmationLine,
    c => `${c.chatId}「${c.title}」已解除`,
    diffLines,
  )
  if (prev.lowPriorityPlanApprovals !== curr.lowPriorityPlanApprovals) {
    diffLines.push(
      `~ [巡检待审] ${prev.lowPriorityPlanApprovals} -> ${curr.lowPriorityPlanApprovals}`,
    )
  }
  diffKeyedItems(
    prev.activeTasks,
    curr.activeTasks,
    '任务',
    formatTaskLine,
    t => `${t.chatId} [${t.projectName}] ${t.title} 已归档/移除`,
    diffLines,
  )
  if (
    prev.totalActiveTasks !== curr.totalActiveTasks &&
    (prev.totalActiveTasks > MAX_COMPACT_ACTIVE_TASKS || curr.totalActiveTasks > MAX_COMPACT_ACTIVE_TASKS)
  ) {
    diffLines.push(`~ [活跃总数] ${prev.totalActiveTasks} -> ${curr.totalActiveTasks}`)
  }
  diffKeyedItems(
    prev.pendingTriggers,
    curr.pendingTriggers,
    '触发器',
    formatTriggerLine,
    tr => `${tr.id} (${tr.name}) 已触发/取消`,
    diffLines,
  )
  diffKeyedItems(
    prev.abnormalDevices,
    curr.abnormalDevices,
    '节点',
    formatDeviceLine,
    d => `[${d.hostname}|${d.deviceId}] 已恢复正常`,
    diffLines,
  )

  if (diffLines.length === 0) {
    return { text: '', isBaseline: false }
  }
  const deltaText = `【状态变更】\n${diffLines.join('\n')}`
  if (
    diffLines.length > MAX_DELTA_LINES_BEFORE_BASELINE ||
    Buffer.byteLength(deltaText, 'utf8') > MAX_DELTA_BYTES_BEFORE_BASELINE
  ) {
    return { text: renderCompactLiveBoardBaseline(curr), isBaseline: true }
  }
  return { text: deltaText, isBaseline: false }
}

/** 装配本轮不可变 user 载荷（Append-Only 持久留痕，无变化 0 字节注入）。 */
export function composeImmutableTurnPayload(input: {
  effectivePayload: string
  snapshot: CompactLiveBoardSnapshot
  prevSnapshot?: CompactLiveBoardSnapshot
}): { payload: string; stateBlock: string; isBaseline: boolean } {
  const { effectivePayload, snapshot, prevSnapshot } = input
  if (prevSnapshot === undefined) {
    const baseline = renderCompactLiveBoardBaseline(snapshot)
    return {
      payload: `${effectivePayload}\n\n---\n${baseline}`,
      stateBlock: baseline,
      isBaseline: true,
    }
  }
  const delta = renderCompactLiveBoardDelta(prevSnapshot, snapshot)
  if (delta.text.length === 0) {
    return { payload: effectivePayload, stateBlock: '', isBaseline: false }
  }
  return {
    payload: `${effectivePayload}\n\n---\n${delta.text}`,
    stateBlock: delta.text,
    isBaseline: delta.isBaseline,
  }
}
