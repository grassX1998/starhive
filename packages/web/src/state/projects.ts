import type { DeviceSummary, Project, SessionInfo } from '@starhive/protocol'

/**
 * v2 项目工作区的纯函数层（DESIGN.md §8.0 / §8.3 / §8.4 / §8.12）。
 *
 * 项目 = 设备 + 文件夹绝对路径。路径与 session.cwd 使用同一套远端 POSIX 规则：
 * 只做字符串规范化，不访问设备、不做 realpath，保留大小写。`~` 只用可信的
 * `DeviceSummary.home` 展开（不得传 homeForDevice 的回退值），否则延后处理。
 */

export type ProjectPathInvalidReason = 'empty' | 'nul' | 'relative' | 'user_home' | 'parent_segment'

/**
 * 路径规范化结果。`deferred` 表示当前无法判定（缺可信 home），调用方应保留现场、
 * 等设备快照到位后重算，而不是当作非法路径丢弃。
 */
export type NormalizeProjectPathResult =
  | { status: 'ok'; path: string }
  | { status: 'deferred'; reason: 'home_unknown' }
  | { status: 'invalid'; reason: ProjectPathInvalidReason }

type CollapseResult =
  | { ok: true; path: string }
  | { ok: false; reason: Extract<ProjectPathInvalidReason, 'parent_segment'> }

/** 合并重复 `/`、去掉 `.` 段与尾 `/`；`/` 保持 `/`；`..` 段一律拒绝。 */
function collapseAbsolute(path: string): CollapseResult {
  const kept: string[] = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return { ok: false, reason: 'parent_segment' }
    kept.push(segment)
  }
  return { ok: true, path: kept.length === 0 ? '/' : `/${kept.join('/')}` }
}

/** 只接受绝对、无 NUL、无 `..` 段的 home；其余视为未知，不猜测。 */
function trustedHome(home: string | null | undefined): string | undefined {
  if (typeof home !== 'string' || !home.startsWith('/') || home.includes('\0')) return undefined
  const collapsed = collapseAbsolute(home)
  return collapsed.ok ? collapsed.path : undefined
}

/**
 * 规范化项目路径（同样适用于 session.cwd）。
 *
 * - 展开 `~` / `~/…` 需要可信绝对 home；home 未知返回 `deferred`。
 * - 拒绝 `~user`、相对路径、NUL、含 `..` 段的路径。
 * - 合并重复 `/`、去掉 `.` 段与尾 `/`；`/` 保持 `/`。
 */
export function normalizeProjectPath(
  path: string,
  home?: string | null,
): NormalizeProjectPathResult {
  if (path.includes('\0')) return { status: 'invalid', reason: 'nul' }
  if (path === '') return { status: 'invalid', reason: 'empty' }

  let absolute: string
  if (path === '~' || path.startsWith('~/')) {
    const expandedHome = trustedHome(home)
    if (expandedHome === undefined) return { status: 'deferred', reason: 'home_unknown' }
    absolute = path === '~' ? expandedHome : `${expandedHome}${path.slice(1)}`
  } else if (path.startsWith('~')) {
    return { status: 'invalid', reason: 'user_home' }
  } else if (path.startsWith('/')) {
    absolute = path
  } else {
    return { status: 'invalid', reason: 'relative' }
  }

  const collapsed = collapseAbsolute(absolute)
  if (!collapsed.ok) return { status: 'invalid', reason: collapsed.reason }
  return { status: 'ok', path: collapsed.path }
}

export interface ProjectRef {
  deviceId: string
  /** 已规范化的远端绝对路径。 */
  path: string
}

/**
 * 项目键：`<deviceId 长度>:<deviceId><path>`。长度前缀让任意字符（含分隔符、
 * NUL、emoji）都能无歧义还原，适合直接进 localStorage 键。
 */
export function projectKey(deviceId: string, path: string): string {
  return `${deviceId.length}:${deviceId}${path}`
}

/** `projectKey` 的反解析；结构不成立（空 deviceId/路径等）时返回 undefined。 */
export function parseProjectKey(key: string): ProjectRef | undefined {
  const separator = key.indexOf(':')
  if (separator <= 0) return undefined
  const prefix = key.slice(0, separator)
  if (!/^\d+$/.test(prefix)) return undefined
  const length = Number(prefix)
  if (!Number.isSafeInteger(length) || length === 0) return undefined
  const start = separator + 1
  if (key.length <= start + length) return undefined
  return { deviceId: key.slice(start, start + length), path: key.slice(start + length) }
}

interface NormalizedProject<P extends ProjectRef> {
  project: P
  path: string
}

/** 丢弃无法规范化的项目路径（坏数据不阻断其它项目）。 */
function normalizeProjects<P extends ProjectRef>(projects: readonly P[]): NormalizedProject<P>[] {
  const normalized: NormalizedProject<P>[] = []
  for (const project of projects) {
    const result = normalizeProjectPath(project.path)
    if (result.status === 'ok') normalized.push({ project, path: result.path })
  }
  return normalized
}

/** 完整目录段归属：`/a/bc` 不属于 `/a/b`；根 `/` 匹配所有。 */
export function isWithinProject(cwd: string, path: string): boolean {
  return path === '/' || cwd === path || cwd.startsWith(`${path}/`)
}

function longestMatch<P extends ProjectRef>(
  projects: readonly NormalizedProject<P>[],
  cwd: string,
): NormalizedProject<P> | undefined {
  let best: NormalizedProject<P> | undefined
  for (const candidate of projects) {
    if (!isWithinProject(cwd, candidate.path)) continue
    if (best === undefined || candidate.path.length > best.path.length) best = candidate
  }
  return best
}

/** 同设备内按完整目录段最长匹配；cwd 异常或 home 未知且需要展开时返回无归属。 */
export function projectForCwd<P extends ProjectRef>(
  projects: readonly P[],
  deviceId: string,
  cwd: string,
  home?: string | null,
): P | undefined {
  const cwdPath = normalizeProjectPath(cwd, home)
  if (cwdPath.status !== 'ok') return undefined
  const candidates = normalizeProjects(projects.filter(project => project.deviceId === deviceId))
  return longestMatch(candidates, cwdPath.path)?.project
}

/** Task 优先按 `projectPath` 匹配所属项目；普通 Session 或缺省时按 `cwd` 最长匹配。 */
export function chatOwnerProject<P extends ProjectRef>(
  projects: readonly P[],
  deviceId: string,
  chat: { cwd: string; projectPath?: string },
  home?: string | null,
): P | undefined {
  const candidates = normalizeProjects(projects.filter(project => project.deviceId === deviceId))
  if (candidates.length === 0) return undefined
  if (chat.projectPath !== undefined) {
    const projectPath = normalizeProjectPath(chat.projectPath, home)
    if (projectPath.status === 'ok') {
      const exact = candidates.find(candidate => candidate.path === projectPath.path)
      if (exact !== undefined) return exact.project
      const parent = longestMatch(candidates, projectPath.path)
      if (parent !== undefined) return parent.project
    }
  }
  const cwdPath = normalizeProjectPath(chat.cwd, home)
  if (cwdPath.status !== 'ok') return undefined
  return longestMatch(candidates, cwdPath.path)?.project
}

export interface ProjectSessionGroup {
  project: Project
  /** 规范化后的项目路径（hub 存的已是规范值，这里再兜一次底）。 */
  path: string
  /** 等价于 `projectKey(project.deviceId, path)`。 */
  key: string
  /** 归属本项目的会话，按 createdAt、name 升序；没有会话时为空数组。 */
  sessions: SessionInfo[]
}

export interface ProjectSuggestion {
  deviceId: string
  /** 规范化后的 cwd。 */
  path: string
  sessionCount: number
}

export interface SessionGroups {
  /** 本设备的全部有效项目（含暂无会话的项目），按路径升序。 */
  groups: ProjectSessionGroup[]
  /** 不属于任何项目的会话（含异常 cwd），按 createdAt、name 升序。 */
  loose: SessionInfo[]
  /** 「发现项目」建议：按会话数降序、路径升序，最多 `MAX_PROJECT_SUGGESTIONS` 条。 */
  suggestions: ProjectSuggestion[]
}

/** §8.3：每设备最多 3 条建议。 */
export const MAX_PROJECT_SUGGESTIONS = 3

function byCreatedAt(left: SessionInfo, right: SessionInfo): number {
  const created = left.createdAt.localeCompare(right.createdAt)
  return created === 0 ? left.name.localeCompare(right.name) : created
}

/**
 * 把设备的会话快照分成「项目归属」与「其他会话」，并给出「发现项目」建议。
 *
 * 项目移除后直接用它重算剩余项目即可：嵌套项目按最长匹配，父项目自然承接
 * （见 `reassignAfterRemoval`）。
 */
export function groupSessions(
  sessions: readonly SessionInfo[],
  projects: readonly Project[],
  device: Pick<DeviceSummary, 'deviceId' | 'home'>,
): SessionGroups {
  const deviceProjects = projects.filter(project => project.deviceId === device.deviceId)
  const normalized = normalizeProjects(deviceProjects)
  const homePath = trustedHome(device.home)

  const groupsByPath = new Map<string, ProjectSessionGroup>()
  for (const { project, path } of normalized) {
    if (groupsByPath.has(path)) continue
    groupsByPath.set(path, {
      project,
      path,
      key: projectKey(project.deviceId, path),
      sessions: [],
    })
  }

  const loose: SessionInfo[] = []
  for (const session of sessions) {
    const cwd = normalizeProjectPath(session.cwd, device.home)
    if (cwd.status !== 'ok') {
      loose.push(session)
      continue
    }
    const match = longestMatch(normalized, cwd.path)
    if (match === undefined) {
      loose.push(session)
      continue
    }
    groupsByPath.get(match.path)?.sessions.push(session)
  }

  for (const group of groupsByPath.values()) group.sessions.sort(byCreatedAt)
  loose.sort(byCreatedAt)

  // 发现项目：只按能规范化的 cwd 聚合，排除 home 本身与异常 cwd。
  const looseCounts = new Map<string, number>()
  for (const session of loose) {
    const cwd = normalizeProjectPath(session.cwd, device.home)
    if (cwd.status !== 'ok') continue
    if (homePath !== undefined && cwd.path === homePath) continue
    looseCounts.set(cwd.path, (looseCounts.get(cwd.path) ?? 0) + 1)
  }

  const suggestions: ProjectSuggestion[] = [...looseCounts.entries()]
    .map(([path, sessionCount]) => ({ deviceId: device.deviceId, path, sessionCount }))
    .sort((left, right) =>
      left.sessionCount === right.sessionCount
        ? left.path.localeCompare(right.path)
        : right.sessionCount - left.sessionCount,
    )
    .slice(0, MAX_PROJECT_SUGGESTIONS)

  return {
    groups: [...groupsByPath.values()].sort((left, right) => left.path.localeCompare(right.path)),
    loose,
    suggestions,
  }
}

/**
 * 项目移除后的重算。归属是派生结果而非身份，所以移除项目后对剩余项目全量重算：
 * 原本属于被移除项目的会话会进入仍覆盖其 cwd 的父项目，否则回到「其他会话」。
 */
export function reassignAfterRemoval(
  sessions: readonly SessionInfo[],
  remainingProjects: readonly Project[],
  device: Pick<DeviceSummary, 'deviceId' | 'home'>,
): SessionGroups {
  return groupSessions(sessions, remainingProjects, device)
}

export interface ShellIdentity {
  name: string
  /** 同名重建会拿到新的 createdAt；据此区分新旧会话。 */
  createdAt: string
}

export interface ShellVisibilityPrefs {
  /** 用户从标签条收起的会话（会话仍在设备上运行）。 */
  hiddenShells?: readonly ShellIdentity[]
  /** 上次激活的会话；失效时回退到第一个可见项。 */
  activeShell?: ShellIdentity | null
}

export interface VisibleShells {
  /** 归属本项目且未被收起的会话，保持传入顺序。 */
  visible: SessionInfo[]
  /** 当前激活会话；没有可见会话时为 undefined。 */
  active: SessionInfo | undefined
}

export function sameShell(
  session: Pick<SessionInfo, 'name' | 'createdAt'>,
  identity: ShellIdentity,
): boolean {
  return session.name === identity.name && session.createdAt === identity.createdAt
}

export function shellIdentityOf(session: Pick<SessionInfo, 'name' | 'createdAt'>): ShellIdentity {
  return { name: session.name, createdAt: session.createdAt }
}

/** 隐藏指定 shell 标签并计算下一个激活项；调用方可直接传给 workspace-patch。 */
export function hideShellPatch(
  sessions: readonly SessionInfo[],
  prefs: ShellVisibilityPrefs,
  target: SessionInfo,
  active?: SessionInfo,
): { hiddenShells: ShellIdentity[]; activeShell: ShellIdentity | null } {
  const nextHidden = [...(prefs.hiddenShells ?? []), shellIdentityOf(target)]
  const remaining = sessions.filter(
    item => !nextHidden.some(identity => sameShell(item, identity)),
  )
  const activeIdentity = active === undefined ? null : shellIdentityOf(active)
  const nextActive =
    activeIdentity === null || sameShell(target, activeIdentity)
      ? remaining[0] === undefined
        ? null
        : shellIdentityOf(remaining[0])
      : activeIdentity
  return { hiddenShells: nextHidden, activeShell: nextActive }
}

/** 从 hiddenShells 中恢复指定 shell 并将其设为激活项。 */
export function restoreShellPatch(
  prefs: ShellVisibilityPrefs,
  target: SessionInfo,
): { hiddenShells: ShellIdentity[]; activeShell: ShellIdentity } {
  const nextHidden = (prefs.hiddenShells ?? []).filter(identity => !sameShell(target, identity))
  return { hiddenShells: nextHidden, activeShell: shellIdentityOf(target) }
}

/**
 * shell 集合（§8.12）：默认显示所有归属会话，`hiddenShells` 只收起显式条目；
 * 按 `name + createdAt` 识别，所以被隐藏的旧会话同名重建后会重新可见。
 */
export function visibleShells(
  owned: readonly SessionInfo[],
  prefs: ShellVisibilityPrefs = {},
): VisibleShells {
  const hidden = prefs.hiddenShells ?? []
  const visible = owned.filter(session => !hidden.some(identity => sameShell(session, identity)))
  const activeIdentity = prefs.activeShell
  const active =
    (activeIdentity == null
      ? undefined
      : visible.find(session => sameShell(session, activeIdentity))) ?? visible[0]
  return { visible, active }
}

/** 提取已知 Task 的全部 worktree 路径（去重）。 */
export function collectWorktreePaths(
  chats: readonly { worktree?: { path: string } | undefined }[],
): string[] {
  const paths = new Set<string>()
  for (const chat of chats) {
    if (chat.worktree !== undefined && chat.worktree.path !== '') {
      paths.add(chat.worktree.path)
    }
  }
  return [...paths]
}

/**
 * 严格按 `effectiveRoot` 过滤终端会话：
 * - 只保留 cwd 落在 `effectiveRoot` 内的会话；
 * - 排除其他 worktree 路径（除非 `effectiveRoot` 本身位于该 worktree 内），确保主目录与各 Task 完全隔离。
 */
export function filterSessionsForRoot(
  deviceSessions: readonly SessionInfo[],
  effectiveRoot: string,
  home?: string | null,
  excludedWorktreePaths: readonly string[] = [],
): SessionInfo[] {
  const rootNorm = normalizeProjectPath(effectiveRoot, home)
  if (rootNorm.status !== 'ok') return []
  const excluded: string[] = []
  for (const rawPath of excludedWorktreePaths) {
    const norm = normalizeProjectPath(rawPath, home)
    if (norm.status !== 'ok') continue
    if (isWithinProject(rootNorm.path, norm.path)) continue
    excluded.push(norm.path)
  }
  const matched: SessionInfo[] = []
  for (const session of deviceSessions) {
    const cwdNorm = normalizeProjectPath(session.cwd, home)
    if (cwdNorm.status !== 'ok') continue
    if (!isWithinProject(cwdNorm.path, rootNorm.path)) continue
    if (excluded.some(wtPath => isWithinProject(cwdNorm.path, wtPath))) continue
    matched.push(session)
  }
  return matched.sort(byCreatedAt)
}

/**
 * 从侧栏分组的 `loose` 与 `suggestions` 中剥离落在已知 Task worktree 内的终端/目录，
 * 避免独立 worktree 目录暴露成「其他会话」或「发现新项目」建议。
 */
export function stripWorktreeSessionsFromGroups<
  G extends {
    device: { deviceId: string; home?: string }
    loose: SessionInfo[]
    suggestions: ProjectSuggestion[]
  },
>(groups: readonly G[], worktreePathsByDevice: Readonly<Record<string, readonly string[]>>): G[] {
  return groups.map(group => {
    const rawPaths = worktreePathsByDevice[group.device.deviceId]
    if (rawPaths === undefined || rawPaths.length === 0) return group
    const worktrees: string[] = []
    for (const rawPath of rawPaths) {
      const res = normalizeProjectPath(rawPath, group.device.home)
      if (res.status === 'ok') worktrees.push(res.path)
    }
    if (worktrees.length === 0) return group
    const loose = group.loose.filter(session => {
      const cwd = normalizeProjectPath(session.cwd, group.device.home)
      if (cwd.status !== 'ok') return true
      return !worktrees.some(wt => isWithinProject(cwd.path, wt))
    })
    const suggestions = group.suggestions.filter(suggestion => {
      const suggestionPath = normalizeProjectPath(suggestion.path, group.device.home)
      if (suggestionPath.status !== 'ok') return true
      return !worktrees.some(wt => isWithinProject(suggestionPath.path, wt))
    })
    if (loose.length === group.loose.length && suggestions.length === group.suggestions.length) {
      return group
    }
    return { ...group, loose, suggestions }
  })
}
