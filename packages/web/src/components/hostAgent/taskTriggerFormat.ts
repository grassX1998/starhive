import {
  taskTriggerTargetKey,
  type TaskTriggerAction,
  type TaskTriggerBarrierHit,
  type TaskTriggerCondition,
  type TaskTriggerEvent,
  type TaskTriggerRecord,
  type TaskTriggerStatus,
} from '@starhive/protocol'

export type TriggerStatusTone = 'waiting' | 'delayed' | 'running' | 'ok' | 'err' | 'warn' | 'muted'

export interface TriggerStatusMeta {
  readonly label: string
  readonly tone: TriggerStatusTone
  readonly active: boolean
  readonly cancellable: boolean
}

export const TRIGGER_STATUS_META: Readonly<Record<TaskTriggerStatus, TriggerStatusMeta>> = {
  pending: { label: '待触发', tone: 'waiting', active: true, cancellable: true },
  delayed: { label: '延迟等待', tone: 'delayed', active: true, cancellable: true },
  firing: { label: '触发中', tone: 'running', active: true, cancellable: false },
  fired: { label: '已触发', tone: 'ok', active: false, cancellable: false },
  failed: { label: '触发失败', tone: 'err', active: false, cancellable: false },
  cancelled: { label: '已取消', tone: 'muted', active: false, cancellable: false },
  expired: { label: '已过期', tone: 'warn', active: false, cancellable: false },
}

export const TRIGGER_EVENT_LABELS: Readonly<Record<TaskTriggerEvent, string>> = {
  completed: '完成',
  pr_merged: 'PR 合入',
  ci_passed: 'CI 通过',
  ci_failed: 'CI 失败',
  error: '执行异常',
  decision_needed: '待拍板',
  delivery_paused: '交付暂停',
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

export function resolveTriggerTaskLabel(
  chatId: string,
  taskTitles?: Readonly<Record<string, string>>,
): string {
  const title = taskTitles?.[chatId]?.trim()
  if (title !== undefined && title.length > 0) return title
  return chatId.length > 10 ? `#${chatId.slice(0, 8)}` : `#${chatId}`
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

export interface TriggerActionPresentation {
  readonly kindLabel: string
  readonly targetLabel: string
  readonly targetChatId?: string
  readonly targetDeviceId?: string
  readonly detail?: string
  readonly meta?: string
}

export function describeTriggerAction(
  action: TaskTriggerAction,
  taskTitles?: Readonly<Record<string, string>>,
): TriggerActionPresentation {
  switch (action.kind) {
    case 'send_to_task':
      return {
        kindLabel: '发消息',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
        detail: action.text,
        meta: action.delivery === 'steer' ? '立即插话' : '排队投递',
      }
    case 'create_task':
      return {
        kindLabel: '建任务',
        targetLabel: action.title,
        detail: action.prompt,
        meta: action.projectPath,
      }
    case 'stop_task':
      return {
        kindLabel: '中止任务',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
      }
    case 'restart_task':
      return {
        kindLabel: '重启任务',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
        ...(action.prompt !== undefined ? { detail: action.prompt } : {}),
      }
    case 'archive_task':
      return {
        kindLabel: '归档任务',
        targetLabel: resolveTriggerTaskLabel(action.target.chatId, taskTitles),
        targetChatId: action.target.chatId,
        ...(action.target.deviceId !== undefined ? { targetDeviceId: action.target.deviceId } : {}),
      }
    case 'wake_bot':
      return {
        kindLabel: '唤醒 Bot',
        targetLabel: action.severity === 'high' ? '高优唤醒' : '唤醒决策',
        detail: action.instruction,
      }
    case 'wake_orchestrator':
      return {
        kindLabel: '唤醒编排',
        targetLabel: resolveTriggerTaskLabel(action.orchestratorChatId, taskTitles),
        targetChatId: action.orchestratorChatId,
        ...(action.orchestratorDeviceId !== undefined
          ? { targetDeviceId: action.orchestratorDeviceId }
          : {}),
        detail: action.instruction,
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
      label: resolveTriggerTaskLabel(target.chatId, taskTitles),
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
