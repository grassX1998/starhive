import type { DeviceSummary, Project } from '@starhive/protocol'

import { editorTabKey } from './appState'
import {
  clampDockWidth,
  type DockPrefs,
  type PersistedTab,
} from './persistence'
import { normalizeProjectPath, projectForCwd, projectKey } from './projects'
import {
  applyWorkspacePatch,
  createWorkspaceState,
  keyForProject,
  toSerializableWorkspace,
  type ActiveSelection,
  type SerializableWorkspace,
} from './workspaceState'

/**
 * v1 → v2 数据迁移（DESIGN.md §8.12 阻断项 2）。
 *
 * 纯函数 `planMigration` 只根据调用方给的快照算计划；`runMigration` 是可重试执行器：
 * - 等鉴权、设备快照、hub 项目快照都到位后才调用；
 * - 先合并所有合法 editor 根目录，再按 cwd 归类 chat/terminal；
 * - 只对缺失项目幂等 POST，按项记录；
 * - 不覆盖已有 v2 现场与已有 active；
 * - hub 确认且现场写入成功后才写本窗口完成标记；
 * - 旧 `starhive.tabs` / `starhive.editorDock` 只读保留，不删除。
 */

export type HubProjectsInput = readonly Project[] | 'unsupported' | null | undefined

export interface ExistingV2State {
  /** projectKey → 已有现场；迁移不覆盖这些键。 */
  workspaces?: Record<string, SerializableWorkspace>
  /** 本窗口已有选中项；优先保留。 */
  active?: ActiveSelection
}

export interface MigrationProject {
  deviceId: string
  path: string
}

export interface MigrationWorkspace {
  key: string
  workspace: SerializableWorkspace
}

export type MigrationSkipReason =
  | 'device-unknown'
  | 'home-unknown'
  | 'invalid-path'
  | 'invalid-tab'
  | 'preview-chat'

export interface MigrationSkip {
  /** 在 v1Tabs 中的下标，便于排查。 */
  index: number
  tab: 'editor' | 'chat' | 'terminal'
  reason: MigrationSkipReason
}

export type MigrationPlan =
  | { ready: false; reason: 'awaiting-hub' | 'unsupported' }
  | {
      ready: true
      /** 需要 POST 的缺失项目（已存在的 hub 项目不在其中）。 */
      projects: MigrationProject[]
      /** 需要写入的 v2 现场；已有现场的项目不在其中。 */
      workspaces: MigrationWorkspace[]
      active: ActiveSelection
      skipped: MigrationSkip[]
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function skipReasonFor(result: ReturnType<typeof normalizeProjectPath>): MigrationSkipReason {
  return result.status === 'deferred' ? 'home-unknown' : 'invalid-path'
}

function normalizeHubProjects(
  hubProjects: readonly Project[],
  deviceById: ReadonlyMap<string, DeviceSummary>,
): MigrationProject[] {
  const projects: MigrationProject[] = []
  const seen = new Set<string>()
  for (const project of hubProjects) {
    if (!deviceById.has(project.deviceId)) continue
    const normalized = normalizeProjectPath(project.path)
    if (normalized.status !== 'ok') continue
    const key = projectKey(project.deviceId, normalized.path)
    if (seen.has(key)) continue
    seen.add(key)
    projects.push({ deviceId: project.deviceId, path: normalized.path })
  }
  return projects
}

function isValidActive(
  active: ActiveSelection,
  projectKeys: ReadonlySet<string>,
  existingWorkspaces: Readonly<Record<string, SerializableWorkspace>>,
  deviceById: ReadonlyMap<string, DeviceSummary>,
): boolean {
  if (active === null) return false
  if (
    active.type === 'agent-config' ||
    active.type === 'network-policy' ||
    active.type === 'session-review' ||
    active.type === 'bot'
  ) {
    return true
  }
  if (active.type === 'project') {
    return projectKeys.has(active.key) || existingWorkspaces[active.key] !== undefined
  }
  return deviceById.has(active.deviceId)
}

/**
 * 计算迁移计划。`hubProjects` 为 `null` 表示快照尚未到位；`'unsupported'`
 * 表示旧 hub 没有 /api/projects，两者都不迁移。
 */
export function planMigration(
  v1Tabs: readonly PersistedTab[],
  editorDock: Record<string, DockPrefs>,
  devices: readonly DeviceSummary[],
  hubProjects: HubProjectsInput,
  existingV2: ExistingV2State = {},
): MigrationPlan {
  if (hubProjects === undefined || hubProjects === null) {
    return { ready: false, reason: 'awaiting-hub' }
  }
  if (hubProjects === 'unsupported') {
    return { ready: false, reason: 'unsupported' }
  }

  const deviceById = new Map(devices.map(device => [device.deviceId, device]))
  const skipped: MigrationSkip[] = []

  const hub = normalizeHubProjects(hubProjects, deviceById)
  const hubKeys = new Set(hub.map(project => projectKey(project.deviceId, project.path)))
  const allProjects: MigrationProject[] = [...hub]
  const known = new Map<string, MigrationProject>(
    hub.map(project => [projectKey(project.deviceId, project.path), project]),
  )

  const addProject = (deviceId: string, path: string): MigrationProject => {
    const key = projectKey(deviceId, path)
    const existing = known.get(key)
    if (existing !== undefined) return existing
    const project: MigrationProject = { deviceId, path }
    known.set(key, project)
    allProjects.push(project)
    return project
  }

  const dockWidths = new Map<string, number>()
  const editorTargets = new Map<number, string>()
  const chatTargets = new Map<number, { key: string; chatId: string; preview: boolean }>()
  const terminalTargets = new Map<number, { key?: string; deviceId: string; session: string }>()

  // 1) 先合并所有合法 editor 根目录为项目。
  for (const [index, raw] of v1Tabs.entries()) {
    if (!isRecord(raw) || raw.type !== 'editor') continue
    const deviceId = raw.deviceId
    const rootPath = raw.rootPath
    if (typeof deviceId !== 'string' || typeof rootPath !== 'string') {
      skipped.push({ index, tab: 'editor', reason: 'invalid-tab' })
      continue
    }
    const device = deviceById.get(deviceId)
    if (device === undefined) {
      skipped.push({ index, tab: 'editor', reason: 'device-unknown' })
      continue
    }
    const normalized = normalizeProjectPath(rootPath, device.home)
    if (normalized.status !== 'ok') {
      skipped.push({ index, tab: 'editor', reason: skipReasonFor(normalized) })
      continue
    }
    const project = addProject(deviceId, normalized.path)
    const key = projectKey(project.deviceId, project.path)
    editorTargets.set(index, key)
    const prefs = editorDock[editorTabKey(deviceId, rootPath)]
    if (prefs?.open === true) {
      const width = clampDockWidth(prefs.width)
      if (!dockWidths.has(key)) dockWidths.set(key, width)
    }
  }

  // 2) chat 先按 cwd 归类；没有任何项目覆盖时按 §8.7 加为项目。
  for (const [index, raw] of v1Tabs.entries()) {
    if (!isRecord(raw) || raw.type !== 'chat') continue
    const deviceId = raw.deviceId
    const cwd = raw.cwd
    const chatId = raw.chatId
    if (
      typeof deviceId !== 'string' ||
      typeof cwd !== 'string' ||
      typeof chatId !== 'string'
    ) {
      skipped.push({ index, tab: 'chat', reason: 'invalid-tab' })
      continue
    }
    const device = deviceById.get(deviceId)
    if (device === undefined) {
      skipped.push({ index, tab: 'chat', reason: 'device-unknown' })
      continue
    }
    const normalized = normalizeProjectPath(cwd, device.home)
    if (normalized.status !== 'ok') {
      skipped.push({ index, tab: 'chat', reason: skipReasonFor(normalized) })
      continue
    }
    if (projectForCwd(allProjects, deviceId, cwd, device.home) === undefined) {
      addProject(deviceId, normalized.path)
    }
  }

  // 3) 项目集合稳定后，按 cwd 归类 chat / terminal。
  for (const [index, raw] of v1Tabs.entries()) {
    if (!isRecord(raw)) continue
    const deviceId = raw.deviceId
    if (typeof deviceId !== 'string') continue
    const device = deviceById.get(deviceId)
    if (device === undefined) continue

    if (raw.type === 'chat') {
      const cwd = raw.cwd
      const chatId = raw.chatId
      if (typeof cwd !== 'string' || typeof chatId !== 'string') continue
      const match = projectForCwd(allProjects, deviceId, cwd, device.home)
      if (match === undefined) continue
      chatTargets.set(index, {
        key: projectKey(match.deviceId, match.path),
        chatId,
        preview: chatId.startsWith('preview'),
      })
      continue
    }

    if (raw.type === 'terminal' || raw.type === undefined) {
      const cwd = raw.cwd
      const session = raw.session
      if (typeof cwd !== 'string' || typeof session !== 'string') {
        skipped.push({ index, tab: 'terminal', reason: 'invalid-tab' })
        continue
      }
      const normalized = normalizeProjectPath(cwd, device.home)
      if (normalized.status !== 'ok') {
        skipped.push({ index, tab: 'terminal', reason: skipReasonFor(normalized) })
        continue
      }
      const match = projectForCwd(allProjects, deviceId, cwd, device.home)
      terminalTargets.set(index, {
        key: match === undefined ? undefined : projectKey(match.deviceId, match.path),
        deviceId,
        session,
      })
    }
  }

  // 4) 生成 v2 现场；已有现场的项目跳过，绝不覆盖。
  const existingWorkspaces = existingV2.workspaces ?? {}
  const drafts = new Map<string, SerializableWorkspace>()
  const ensureDraft = (key: string): boolean => {
    if (existingWorkspaces[key] !== undefined) return false
    if (!drafts.has(key)) {
      drafts.set(key, toSerializableWorkspace(createWorkspaceState()))
    }
    return true
  }

  for (const key of editorTargets.values()) ensureDraft(key)

  for (const target of chatTargets.values()) {
    if (!ensureDraft(target.key)) continue
    if (target.preview) continue
    const current = drafts.get(target.key)
    if (current === undefined || current.activeChatId !== null) continue
    drafts.set(
      target.key,
      toSerializableWorkspace(
        applyWorkspacePatch(
          { ...current, dirty: false },
          { activeChatId: target.chatId },
        ),
      ),
    )
  }

  for (const target of terminalTargets.values()) {
    if (target.key !== undefined) ensureDraft(target.key)
  }

  for (const [key, width] of dockWidths) {
    const current = drafts.get(key)
    if (current === undefined) continue
    drafts.set(
      key,
      toSerializableWorkspace(
        applyWorkspacePatch({ ...current, dirty: false }, { layout: { chatWidth: width } }),
      ),
    )
  }

  // 5) active：优先保留已有 v2，否则按 v1 标签顺序取首个可恢复目标。
  const projectKeys = new Set(allProjects.map(project => projectKey(project.deviceId, project.path)))
  const candidates: ActiveSelection[] = []
  for (const [index, raw] of v1Tabs.entries()) {
    if (!isRecord(raw)) continue
    const editorKey = editorTargets.get(index)
    if (editorKey !== undefined) {
      candidates.push({ type: 'project', key: editorKey })
      continue
    }
    const chat = chatTargets.get(index)
    if (chat !== undefined) {
      candidates.push({ type: 'project', key: chat.key })
      continue
    }
    const terminal = terminalTargets.get(index)
    if (terminal !== undefined) {
      candidates.push(
        terminal.key === undefined
          ? { type: 'loose', deviceId: terminal.deviceId, session: terminal.session }
          : { type: 'project', key: terminal.key },
      )
    }
  }

  const existingActive = existingV2.active ?? null
  const active = isValidActive(existingActive, projectKeys, existingWorkspaces, deviceById)
    ? existingActive
    : (candidates[0] ?? (allProjects[0] === undefined
        ? null
        : { type: 'project', key: projectKey(allProjects[0].deviceId, allProjects[0].path) }))

  const workspaces: MigrationWorkspace[] = [...drafts.entries()].map(([key, workspace]) => ({
    key,
    workspace,
  }))

  return {
    ready: true,
    projects: allProjects.filter(
      project => !hubKeys.has(projectKey(project.deviceId, project.path)),
    ),
    workspaces,
    active,
    skipped,
  }
}

// ---------------------------------------------------------------------------
// 可重试执行器
// ---------------------------------------------------------------------------

export interface MigrationApi {
  listProjects(): Promise<{ supported: true; projects: Project[] } | { supported: false }>
  addProject(deviceId: string, path: string): Promise<Project>
}

export interface MigrationStorage {
  readWorkspace(key: string): SerializableWorkspace | undefined
  writeWorkspace(key: string, workspace: SerializableWorkspace): void
  readActive(): ActiveSelection
  writeActive(active: ActiveSelection): void
  readMigrationMarker(): boolean
  writeMigrationMarker(): void
}

export type MigrationStep = 'marker' | 'list' | 'add' | 'workspace' | 'active'

export interface MigrationFailure {
  step: MigrationStep
  key?: string
  error: unknown
}

export interface MigrationOutcome {
  status: 'done' | 'partial' | 'skipped' | 'already-done'
  /** 本次新增到 hub 的项目键。 */
  added: string[]
  /** 本次写入的现场键。 */
  written: string[]
  failures: MigrationFailure[]
  reason?: 'awaiting-hub' | 'unsupported'
}

/**
 * 执行迁移。每一步按项记录；任何失败都不写完成标记，下次运行从头幂等重试。
 * 多窗口并行时：POST 幂等、已有现场与 active 不覆盖，各自写自己的 sessionStorage 标记。
 */
export async function runMigration(
  plan: MigrationPlan,
  api: MigrationApi,
  storage: MigrationStorage,
): Promise<MigrationOutcome> {
  const outcome: MigrationOutcome = {
    status: 'skipped',
    added: [],
    written: [],
    failures: [],
  }

  try {
    if (storage.readMigrationMarker()) {
      return { ...outcome, status: 'already-done' }
    }
  } catch (error) {
    return { ...outcome, status: 'partial', failures: [{ step: 'marker', error }] }
  }

  if (!plan.ready) {
    return { ...outcome, status: 'skipped', reason: plan.reason }
  }

  const outcomeFailures = outcome.failures
  let hub: Project[]
  try {
    const listed = await api.listProjects()
    if (!listed.supported) {
      return { ...outcome, status: 'skipped', reason: 'unsupported' }
    }
    hub = listed.projects
  } catch (error) {
    return { ...outcome, status: 'partial', failures: [{ step: 'list', error }] }
  }

  const present = new Set(hub.map(project => keyForProject(project)))
  for (const project of plan.projects) {
    const key = keyForProject(project)
    if (present.has(key)) continue
    try {
      const created = await api.addProject(project.deviceId, project.path)
      present.add(keyForProject(created))
      outcome.added.push(key)
    } catch (error) {
      outcomeFailures.push({ step: 'add', key, error })
    }
  }

  for (const workspace of plan.workspaces) {
    // 项目没建成（POST 失败）时不要先落一个指向不存在项目的现场。
    if (!present.has(workspace.key)) continue
    try {
      if (storage.readWorkspace(workspace.key) !== undefined) continue
      storage.writeWorkspace(workspace.key, workspace.workspace)
      outcome.written.push(workspace.key)
    } catch (error) {
      outcomeFailures.push({ step: 'workspace', key: workspace.key, error })
    }
  }

  if (plan.active !== null) {
    try {
      if (storage.readActive() === null) storage.writeActive(plan.active)
    } catch (error) {
      outcomeFailures.push({ step: 'active', error })
    }
  }

  if (outcomeFailures.length > 0) {
    return { ...outcome, status: 'partial' }
  }

  try {
    storage.writeMigrationMarker()
  } catch (error) {
    return { ...outcome, status: 'partial', failures: [{ step: 'marker', error }] }
  }

  return { ...outcome, status: 'done' }
}
