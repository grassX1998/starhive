import type { GitBranch, ScmProjectGetResponse } from '../../conn/types'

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
