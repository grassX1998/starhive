import {
  taskTriggerTargetKey,
  type TaskTriggerAction,
  type TaskTriggerBarrierHit,
  type TaskTriggerCategory,
  type TaskTriggerCondition,
  type TaskTriggerEvent,
  type TaskTriggerRecord,
  type TaskTriggerRunRecord,
  type TaskTriggerStatus,
  type TaskTriggerTaskMeta,
} from '@starhive/protocol'

export type TriggerStatusTone = 'waiting' | 'delayed' | 'running' | 'ok' | 'err' | 'warn' | 'muted'

export interface TriggerStatusMeta {
  readonly label: string
  readonly shortLabel: string
  readonly tone: TriggerStatusTone
  readonly active: boolean
  readonly cancellable: boolean
}

export const TRIGGER_STATUS_META: Readonly<Record<TaskTriggerStatus, TriggerStatusMeta>> = {
  pending: { label: '待触发', shortLabel: '等待', tone: 'waiting', active: true, cancellable: true },
  delayed: { label: '延迟等待', shortLabel: '延迟', tone: 'delayed', active: true, cancellable: true },
  firing: { label: '触发中', shortLabel: '执行中', tone: 'running', active: true, cancellable: false },
  fired: { label: '已触发', shortLabel: '已触发', tone: 'ok', active: false, cancellable: false },
  failed: { label: '触发失败', shortLabel: '失败', tone: 'err', active: false, cancellable: false },
  cancelled: { label: '已取消', shortLabel: '已取消', tone: 'muted', active: false, cancellable: false },
  expired: { label: '已过期', shortLabel: '已过期', tone: 'warn', active: false, cancellable: false },
}

export function isSystemTriggerCategory(category?: TaskTriggerCategory): boolean {
  return (
    category === 'subtask_terminal' ||
    category === 'subtask_alert' ||
    category === 'self_wakeup'
  )
}

export function formatTriggerCategoryLabel(category?: TaskTriggerCategory): string {
  switch (category) {
    case 'subtask_terminal':
      return '系统内部（子任务终态）'
    case 'subtask_alert':
      return '系统内部（子任务告警）'
    case 'self_wakeup':
      return '系统内部（自唤醒）'
    case 'orchestrator':
      return '编排联动（orchestrator）'
    default:
      return '业务联动（host）'
  }
}

export const TRIGGER_EVENT_LABELS: Readonly<Record<TaskTriggerEvent, string>> = {
  completed: '完成',
  pr_merged: 'PR 合入',
  ci_passed: 'CI 通过',
  ci_failed: 'CI 失败',
  error: '执行异常',
  decision_needed: '待拍板',
  delivery_paused: '交付暂停',
  copy_applied: '副本已回写',
  archived: '已归档',
}

export const TRIGGER_CONDITION_KIND_LABELS: Readonly<Record<TaskTriggerCondition['kind'], string>> = {
  task_event: '事件联动',
  task_barrier: '多任务汇聚',
  timer: '定时触发',
  node_version: '节点升级',
}

export function isTriggerActiveStatus(status: TaskTriggerStatus): boolean {
  return TRIGGER_STATUS_META[status].active
}

export function isTriggerCancellableStatus(status: TaskTriggerStatus): boolean {
  return TRIGGER_STATUS_META[status].cancellable
}

export function countActiveTriggers(
  triggers: readonly Pick<TaskTriggerRecord, 'status'>[],
): number {
  let count = 0
  for (const item of triggers) {
    if (isTriggerActiveStatus(item.status)) count += 1
  }
  return count
}

export interface ResolvedTriggerTaskInfo {
  readonly label: string
  readonly projectName?: string
  readonly deviceId?: string
  readonly deviceHostname?: string
  readonly archived: boolean
  readonly resolved: boolean
}

export function resolveTriggerTaskInfo(
  chatId: string,
  taskTitles?: Readonly<Record<string, string>>,
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>,
): ResolvedTriggerTaskInfo {
  const meta = taskMeta?.[chatId]
  const metaTitle = meta?.title?.trim()
  if (meta !== undefined && metaTitle !== undefined && metaTitle.length > 0) {
    return {
      label: metaTitle,
      ...(meta.projectName !== undefined && meta.projectName.length > 0
        ? { projectName: meta.projectName }
        : {}),
      ...(meta.deviceId !== undefined && meta.deviceId.length > 0 ? { deviceId: meta.deviceId } : {}),
      ...(meta.deviceHostname !== undefined && meta.deviceHostname.length > 0
        ? { deviceHostname: meta.deviceHostname }
        : {}),
      archived: meta.archived === true,
      resolved: true,
    }
  }
  const title = taskTitles?.[chatId]?.trim()
  if (title !== undefined && title.length > 0) {
    return { label: title, archived: false, resolved: true }
  }
  return {
    label: chatId.length > 10 ? `#${chatId.slice(0, 8)}` : `#${chatId}`,
    archived: false,
    resolved: false,
  }
}

export function resolveTriggerTaskLabel(
  chatId: string,
  taskTitles?: Readonly<Record<string, string>>,
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>,
): string {
  return resolveTriggerTaskInfo(chatId, taskTitles, taskMeta).label
}

export function buildLatestTriggerRunMap(
  runs?: readonly TaskTriggerRunRecord[],
): ReadonlyMap<string, TaskTriggerRunRecord> {
  const map = new Map<string, TaskTriggerRunRecord>()
  if (runs === undefined || runs.length === 0) return map
  for (const run of runs) {
    const prev = map.get(run.triggerId)
    if (prev === undefined || Date.parse(run.at) >= Date.parse(prev.at)) {
      map.set(run.triggerId, run)
    }
  }
  return map
}

export function buildTriggerTaskTitleMap(
  items: readonly { readonly chatId?: string; readonly title?: string | undefined }[],
): Record<string, string> {
  const map: Record<string, string> = {}
  for (const item of items) {
    if (
      item.chatId !== undefined &&
      item.chatId.length > 0 &&
      item.title !== undefined &&
      item.title.trim().length > 0
    ) {
      map[item.chatId] = item.title
    }
  }
  return map
}

export function formatTriggerEvents(events: readonly TaskTriggerEvent[]): string {
  return events.map(ev => TRIGGER_EVENT_LABELS[ev] ?? ev).join(' / ')
}

export function formatTriggerCountdown(iso: string, nowMs: number): string {
  const targetMs = Date.parse(iso)
  if (!Number.isFinite(targetMs)) return iso
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return '已到时'
  const totalSeconds = Math.ceil(diffMs / 1000)
  if (totalSeconds < 60) return `${totalSeconds}秒后`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const remSeconds = totalSeconds % 60
  if (totalMinutes < 60) {
    return remSeconds > 0 ? `${totalMinutes}分${remSeconds}秒后` : `${totalMinutes}分钟后`
  }
  const totalHours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}小时${remMinutes}分后` : `${totalHours}小时后`
  }
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours > 0 ? `${days}天${remHours}小时后` : `${days}天后`
}

export function formatTriggerTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function formatTriggerClock(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function extractActionSnippet(text?: string): string | undefined {
  if (text === undefined) return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 0 ? collapsed : undefined
}

function projectBasename(projectPath: string): string | undefined {
  const trimmed = projectPath.replace(/[\\/]+$/, '')
  if (trimmed.length === 0) return undefined
  const parts = trimmed.split(/[\\/]/)
  const last = parts[parts.length - 1]?.trim()
  return last && last.length > 0 ? last : undefined
}

export interface TriggerActionPresentation {
  readonly kindLabel: string
  readonly verbLabel: string
  readonly targetLabel: string
  readonly targetChatId?: string
  readonly targetDeviceId?: string
  readonly projectName?: string
  readonly snippet?: string
  readonly detail?: string
  readonly meta?: string
}

export function describeTriggerAction(
  action: TaskTriggerAction,
  taskTitles?: Readonly<Record<string, string>>,
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>,
): TriggerActionPresentation {
  switch (action.kind) {
    case 'send_to_task': {
      const snippet = extractActionSnippet(action.text)
      return {
        kindLabel: '发消息',
        verbLabel: action.delivery === 'steer' ? '插话通知' : '发消息给',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles, taskMeta),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
        detail: action.text,
        meta: action.delivery === 'steer' ? '立即插话' : '排队投递',
      }
    }
    case 'create_task': {
      const snippet = extractActionSnippet(action.prompt)
      const projectName = projectBasename(action.projectPath)
      return {
        kindLabel: '建任务',
        verbLabel: '新建任务',
        targetLabel: action.title,
        ...(projectName !== undefined ? { projectName } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
        detail: action.prompt,
        meta: action.projectPath,
      }
    }
    case 'stop_task':
      return {
        kindLabel: '中止任务',
        verbLabel: '中止任务',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles, taskMeta),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
      }
    case 'restart_task': {
      const snippet = extractActionSnippet(action.prompt)
      return {
        kindLabel: '重启任务',
        verbLabel: '重启任务',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles, taskMeta),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
        ...(action.prompt !== undefined ? { detail: action.prompt } : {}),
      }
    }
    case 'archive_task':
      return {
        kindLabel: '归档任务',
        verbLabel: '归档任务',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles, taskMeta),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
      }
    case 'apply_copy':
      return {
        kindLabel: '回写副本',
        verbLabel: '回写副本',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles, taskMeta),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
      }
    case 'promote_task': {
      const snippet = extractActionSnippet(action.message) ?? extractActionSnippet(action.handoffNotes)
      const detailParts: string[] = []
      if (action.message !== undefined && action.message.trim().length > 0) {
        detailParts.push(action.handoffNotes !== undefined ? `开工指令：\n${action.message}` : action.message)
      }
      if (action.handoffNotes !== undefined && action.handoffNotes.trim().length > 0) {
        detailParts.push(action.message !== undefined ? `交接说明：\n${action.handoffNotes}` : action.handoffNotes)
      }
      const metaParts: string[] = []
      if (action.baseRef !== undefined) metaParts.push(`baseRef=${action.baseRef}`)
      if (action.branch !== undefined) metaParts.push(`branch=${action.branch}`)
      if (action.targetMode !== undefined) metaParts.push(`mode=${action.targetMode}`)
      if (action.fetchRemote === false) metaParts.push('fetchRemote=false')
      return {
        kindLabel: '晋升工作区',
        verbLabel: '晋升工作区',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles, taskMeta),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
        ...(detailParts.length > 0 ? { detail: detailParts.join('\n\n') } : {}),
        ...(metaParts.length > 0 ? { meta: metaParts.join(' · ') } : {}),
      }
    }
    case 'wake_bot': {
      const snippet = extractActionSnippet(action.instruction)
      return {
        kindLabel: '唤醒 Bot',
        verbLabel: action.severity === 'high' ? '高优唤醒助手' : '唤醒助手',
        targetLabel: action.severity === 'high' ? '高优唤醒' : '唤醒决策',
        ...(snippet !== undefined ? { snippet } : {}),
        detail: action.instruction,
      }
    }
    case 'wake_orchestrator': {
      const snippet = extractActionSnippet(action.instruction)
      return {
        kindLabel: '唤醒编排',
        verbLabel: '唤醒编排',
        targetLabel: resolveTriggerTaskLabel(action.orchestratorChatId, taskTitles, taskMeta),
        targetChatId: action.orchestratorChatId,
        ...(action.orchestratorDeviceId !== undefined
          ? { targetDeviceId: action.orchestratorDeviceId }
          : {}),
        ...(snippet !== undefined ? { snippet } : {}),
        detail: action.instruction,
      }
    }
    case 'wake_mission': {
      const detail = action.reason ?? `唤醒阶段 ${action.stageId}`
      return {
        kindLabel: '推进编排',
        verbLabel: '0-Token 推进',
        targetLabel: resolveTriggerTaskLabel(action.missionChatId, taskTitles, taskMeta),
        targetChatId: action.missionChatId,
        snippet: `阶段 ${action.stageId}`,
        detail,
      }
    }
  }
}

export interface BarrierTargetStatus {
  readonly key: string
  readonly chatId: string
  readonly deviceId?: string
  readonly label: string
  readonly hit?: TaskTriggerBarrierHit
}

export interface BarrierProgress {
  readonly satisfiedCount: number
  readonly totalCount: number
  readonly mode: 'all' | 'any'
  readonly targets: readonly BarrierTargetStatus[]
}

export function getBarrierProgress(
  condition: Extract<TaskTriggerCondition, { kind: 'task_barrier' }>,
  taskTitles?: Readonly<Record<string, string>>,
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>,
): BarrierProgress {
  const satisfiedMap = condition.satisfied ?? {}
  let satisfiedCount = 0
  const targets: BarrierTargetStatus[] = condition.targets.map(target => {
    const key = taskTriggerTargetKey(target)
    const hit = satisfiedMap[key] ?? satisfiedMap[target.chatId]
    if (hit !== undefined) satisfiedCount += 1
    return {
      key,
      chatId: target.chatId,
      ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
      label: resolveTriggerTaskLabel(target.chatId, taskTitles, taskMeta),
      ...(hit !== undefined ? { hit } : {}),
    }
  })
  return {
    satisfiedCount,
    totalCount: condition.targets.length,
    mode: condition.mode,
    targets,
  }
}
