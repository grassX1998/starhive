import { areProjectPathsEqual } from './pathUtils.js'

export interface MissionDagStageLike {
  id: string
  dependsOn: readonly string[]
  kind?: 'execute' | 'verify' | 'time_gate'
  title?: string
  workspaceTarget?: 'project' | 'device_workspace' | 'bot_ui'
  projectPath?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy'
  allowParallelRoot?: boolean
  deliveryOverride?: { autoMerge?: boolean }
}

export interface ValidateMissionStagesDagOptions {
  /** Mission 级默认交付策略覆盖（用于识别隐式继承 autoMerge=true 的敏感并行根阶段）。 */
  missionDeliveryOverride?: { autoMerge?: boolean }
}

export type ValidateMissionStagesDagResult =
  | { ok: true; warnings?: string[] }
  | { ok: false; error: string }

function isImplementationStage(stage: MissionDagStageLike): boolean {
  return stage.kind !== 'verify' && stage.kind !== 'time_gate'
}

/**
 * 校验多阶段 DAG 定义与静态风险护栏：
 * 1. 基础拓扑：ID 唯一、禁止自依赖、上游存在、无循环依赖；
 * 2. 护栏 1（硬拦截）：同项目（`areProjectPathsEqual`）互无先后依赖关系的并发 `inplace` 写阶段直接返回失败；
 * 3. 护栏 2（多阶段并行根门禁）：实施阶段数 ≥ 2 时，对除首个根实施阶段外 `dependsOn` 为空且未显式声明
 *    `allowParallelRoot: true` 的阶段：若包含 `autoMerge=true`（阶段级或 Mission 级继承）或 `workspaceMode === 'inplace'`
 *    则硬拦截；其余普通非首根阶段返回明确静态风险告警 `warnings`。
 */
export function validateMissionStagesDag(
  stages: readonly MissionDagStageLike[],
  options?: ValidateMissionStagesDagOptions,
): ValidateMissionStagesDagResult {
  const byId = new Map<string, MissionDagStageLike>()
  for (const stage of stages) {
    if (byId.has(stage.id)) {
      return { ok: false, error: `存在重复的阶段 ID：${stage.id}` }
    }
    byId.set(stage.id, stage)
  }
  for (const stage of stages) {
    for (const dep of stage.dependsOn) {
      if (dep === stage.id) {
        return { ok: false, error: `阶段 ${stage.id} 不能依赖自身` }
      }
      if (!byId.has(dep)) {
        return { ok: false, error: `阶段 ${stage.id} 依赖不存在的上游阶段：${dep}` }
      }
    }
  }

  // 0 = 未访问，1 = 访问中，2 = 已完成
  const color = new Map<string, number>()
  const dfs = (id: string): boolean => {
    const state = color.get(id) ?? 0
    if (state === 1) return false
    if (state === 2) return true
    color.set(id, 1)
    const node = byId.get(id)
    if (node !== undefined) {
      for (const dep of node.dependsOn) {
        if (!dfs(dep)) return false
      }
    }
    color.set(id, 2)
    return true
  }
  for (const stage of stages) {
    if (!dfs(stage.id)) {
      return { ok: false, error: `阶段 DAG 存在循环依赖（涉及阶段 ${stage.id}）` }
    }
  }

  // 构造 DAG 祖先传递闭包，用于判定任意两阶段之间是否存在先后依赖关系
  const ancestorsById = new Map<string, Set<string>>()
  const collectAncestors = (id: string): Set<string> => {
    const cached = ancestorsById.get(id)
    if (cached !== undefined) return cached
    const set = new Set<string>()
    const node = byId.get(id)
    if (node !== undefined) {
      for (const dep of node.dependsOn) {
        set.add(dep)
        for (const anc of collectAncestors(dep)) {
          set.add(anc)
        }
      }
    }
    ancestorsById.set(id, set)
    return set
  }
  for (const stage of stages) {
    collectAncestors(stage.id)
  }

  // 护栏 1：同项目无先后依赖关系的并发 inplace 写阶段硬拦截
  const inplaceWriteStages = stages.filter(
    stage =>
      stage.workspaceMode === 'inplace' &&
      isImplementationStage(stage) &&
      stage.projectPath !== undefined,
  )
  for (let i = 0; i < inplaceWriteStages.length; i += 1) {
    const a = inplaceWriteStages[i]!
    const ancA = ancestorsById.get(a.id)!
    for (let j = i + 1; j < inplaceWriteStages.length; j += 1) {
      const b = inplaceWriteStages[j]!
      if (!areProjectPathsEqual(a.projectPath!, b.projectPath!)) continue
      const ancB = ancestorsById.get(b.id)!
      if (!ancA.has(b.id) && !ancB.has(a.id)) {
        return {
          ok: false,
          error: `同项目（${a.projectPath}）存在无先后依赖关系的并发 inplace 写阶段：「${a.id}」与「${b.id}」。请在 dependsOn 中补充先后依赖，或改用隔离 worktree/copy 工作区`,
        }
      }
    }
  }

  // 护栏 2：多阶段并行根风险门禁与静态告警
  const warnings: string[] = []
  const implStages = stages.filter(isImplementationStage)
  if (implStages.length >= 2) {
    const rootImplStages = implStages.filter(stage => stage.dependsOn.length === 0)
    const missionAutoMerge = options?.missionDeliveryOverride?.autoMerge === true
    for (let idx = 1; idx < rootImplStages.length; idx += 1) {
      const stage = rootImplStages[idx]!
      if (stage.allowParallelRoot === true) continue
      const effectiveAutoMerge =
        stage.deliveryOverride?.autoMerge !== undefined
          ? stage.deliveryOverride.autoMerge
          : missionAutoMerge
      const isInplace = stage.workspaceMode === 'inplace'
      if (effectiveAutoMerge || isInplace) {
        const riskTags: string[] = []
        if (effectiveAutoMerge) riskTags.push('autoMerge=true')
        if (isInplace) riskTags.push('workspaceMode="inplace"')
        return {
          ok: false,
          error: `多阶段 Mission 中非首根阶段「${stage.id}」未声明 dependsOn 且命中高危并发护栏（${riskTags.join('、')}）。请补充 dependsOn 串行依赖，或如确需并行请显式声明 allowParallelRoot: true`,
        }
      }
      warnings.push(
        `多阶段 Mission 中非首根阶段「${stage.id}」未声明 dependsOn 且未显式设置 allowParallelRoot: true，将与首个根阶段并行启动；请确认是否遗漏上游依赖`,
      )
    }
  }

  return warnings.length > 0 ? { ok: true, warnings } : { ok: true }
}
