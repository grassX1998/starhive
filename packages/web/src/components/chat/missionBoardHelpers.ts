import type {
  MissionPhase,
  MissionProgress,
  MissionStage,
  MissionStageStatus,
  TaskTriggerRecord,
} from '@starhive/protocol'

export function missionPhaseLabel(phase: MissionPhase): string {
  switch (phase) {
    case 'planning':
      return '规划中'
    case 'running':
      return '执行中'
    case 'waiting_trigger':
      return '等待推进'
    case 'waiting_decision':
      return '待决策'
    case 'paused':
      return '已暂停'
    case 'completed':
      return '已完成'
    case 'cancelled':
      return '已取消'
  }
}

export function missionStageStatusLabel(status: MissionStageStatus): string {
  switch (status) {
    case 'pending':
      return '待派发'
    case 'running':
      return '执行中'
    case 'pr_open':
      return 'PR 已开'
    case 'merged':
      return '已合并'
    case 'completed':
      return '已完成'
    case 'paused':
      return '已暂停'
    case 'failed':
      return '失败'
    case 'skipped':
      return '已跳过'
  }
}

/** 格式化侧栏/列表用的 Mission 轻量进度徽标。 */
export function formatMissionBadge(progress: MissionProgress): {
  label: string
  tone: 'run' | 'ok' | 'warn' | 'err' | 'neutral'
} {
  const done = progress.doneStages ?? progress.doneMilestones
  const total = progress.totalStages ?? progress.totalMilestones
  const ratio = total > 0 ? `${done}/${total}` : ''
  if (progress.phase === 'completed') {
    return { label: ratio ? `Mission 完成 ${ratio}` : 'Mission 完成', tone: 'ok' }
  }
  if (progress.phase === 'cancelled') {
    return { label: 'Mission 已取消', tone: 'neutral' }
  }
  if ((progress.failedStages ?? 0) > 0) {
    return { label: ratio ? `Mission 失败 ${ratio}` : 'Mission 失败', tone: 'err' }
  }
  if (progress.phase === 'paused' || (progress.pausedStages ?? 0) > 0) {
    return { label: ratio ? `Mission 暂停 ${ratio}` : 'Mission 暂停', tone: 'warn' }
  }
  if (progress.phase === 'running' || progress.phase === 'waiting_trigger') {
    return { label: ratio ? `Mission ${ratio}` : 'Mission 执行中', tone: 'run' }
  }
  return { label: ratio ? `Mission ${ratio}` : 'Mission', tone: 'neutral' }
}

/** 按依赖关系对阶段做拓扑分层（Level 0 = 入口阶段，Level k = max(上游层级) + 1）。 */
export function computeMissionStageLevels(stages: readonly MissionStage[]): MissionStage[][] {
  if (stages.length === 0) return []
  const byId = new Map<string, MissionStage>()
  for (const s of stages) byId.set(s.id, s)
  const memo = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    const stage = byId.get(id)
    let depth = 0
    if (stage !== undefined) {
      for (const depId of stage.dependsOn) {
        if (byId.has(depId)) {
          depth = Math.max(depth, depthOf(depId) + 1)
        }
      }
    }
    visiting.delete(id)
    memo.set(id, depth)
    return depth
  }
  const layers = new Map<number, MissionStage[]>()
  for (const stage of stages) {
    const level = depthOf(stage.id)
    const bucket = layers.get(level) ?? []
    bucket.push(stage)
    layers.set(level, bucket)
  }
  return [...layers.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list)
}

export function describeMissionTrigger(t: TaskTriggerRecord): string {
  if (t.when.kind === 'timer') {
    return `定时触发 · 动作 ${t.then.kind}`
  }
  if (t.when.kind === 'task_event') {
    return `监听 ${t.when.target.chatId} (${t.when.on.join('/')}) → ${t.then.kind}`
  }
  if (t.when.kind === 'task_barrier') {
    return `汇聚 ${t.when.targets.length} 个任务 (${t.when.mode}) → ${t.then.kind}`
  }
  return `版本监听 (${t.when.kind}) → ${t.then.kind}`
}
