import type {
  ProjectDeliveryMode,
  TaskDeliveryOverride,
  TaskSetupStage,
} from '@starhive/protocol'
import type { GitBranch, ScmProjectGetResponse, TaskSetupProgress } from '../../conn/types'

export type TaskDeliveryModeChoice = 'inherit' | ProjectDeliveryMode

export function deliveryModeShortLabel(mode: ProjectDeliveryMode): string {
  if (mode === 'autopilot') return '全自动直交'
  if (mode === 'manual') return '仅手动'
  return '提交前确认'
}

export function buildTaskDeliveryOverride(
  mode: TaskDeliveryModeChoice,
  forceDraft: boolean,
): TaskDeliveryOverride | undefined {
  if (mode === 'inherit' && !forceDraft) return undefined
  return {
    ...(mode !== 'inherit' ? { mode } : {}),
    ...(forceDraft ? { draft: true } : {}),
  }
}

export function buildFailedTaskSetupProgress(
  current: TaskSetupProgress | null,
  deviceId: string,
  opId: string,
  terminalPhase: 'failed' | 'cancelled',
  fetchRemote: boolean,
  message: string,
): TaskSetupProgress {
  if (current !== null && (current.phase === 'failed' || current.phase === 'cancelled')) {
    return current
  }
  if (current !== null) {
    return {
      ...current,
      phase: terminalPhase,
      stages: current.stages.map((stage: TaskSetupStage) =>
        stage.status === 'running' ? { ...stage, status: 'failed' } : stage,
      ),
      error: current.error ?? message,
    }
  }
  return {
    deviceId,
    opId,
    phase: terminalPhase,
    stages: [
      fetchRemote
        ? { id: 'fetch', status: 'failed', detail: message }
        : { id: 'fetch', status: 'skipped' },
      fetchRemote
        ? { id: 'checkout', status: 'pending' }
        : { id: 'checkout', status: 'failed', detail: message },
      { id: 'files', status: 'pending' },
      { id: 'setup-script', status: 'skipped' },
      { id: 'agent', status: 'pending' },
    ],
    error: message,
  }
}

export function makeUniqueId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

export function findRemoteDefaultBranch(branches: readonly GitBranch[]): string | undefined {
  const remoteNames = branches.filter(item => item.remote === true).map(item => item.name)
  for (const candidate of ['main', 'master']) {
    if (remoteNames.includes(`origin/${candidate}`)) return candidate
  }
  for (const candidate of ['main', 'master']) {
    const suffix = `/${candidate}`
    if (
      remoteNames.some(
        name => name.endsWith(suffix) && name.indexOf('/') === name.length - suffix.length,
      )
    ) {
      return candidate
    }
  }
  return undefined
}

export function resolveBaseBranchOptions(
  result: { current: string | null; branches: readonly GitBranch[] },
  projectInfo: ScmProjectGetResponse | null,
): { options: GitBranch[]; preferred: string | undefined } {
  const local = result.branches.filter(item => item.remote !== true)
  const baseList: GitBranch[] = local.length > 0 ? [...local] : [...result.branches]

  const configuredDefault = projectInfo?.config.defaultBranch?.trim()
  const detectedDefault = projectInfo?.detected.defaultBranch?.trim()
  const scmDefault =
    configuredDefault !== undefined && configuredDefault !== ''
      ? configuredDefault
      : detectedDefault !== undefined && detectedDefault !== ''
        ? detectedDefault
        : undefined

  const preferred =
    scmDefault ??
    local.find(item => item.name === 'main')?.name ??
    local.find(item => item.name === 'master')?.name ??
    findRemoteDefaultBranch(result.branches) ??
    (result.current !== null && result.current !== '' ? result.current : undefined) ??
    baseList[0]?.name

  const options =
    preferred !== undefined && !baseList.some(item => item.name === preferred)
      ? [{ name: preferred, current: false }, ...baseList]
      : baseList

  return { options, preferred }
}
