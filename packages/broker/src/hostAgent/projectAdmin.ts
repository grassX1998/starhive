import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'

import { projectDisplayName } from '@starhive/protocol'

import type { HostAgentStateBoard, ProjectVcsKind } from '@starhive/protocol'
import { deriveProjectDeliveryMode, type ProjectDeliveryMode } from './taskBridgeHelpers.js'

import type { GitManager } from '../git/runner.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import { expandHome } from '../shared/paths.js'
import { writeBasicScaffold } from './deviceWorkspace.js'
import {
  hostIdForScope,
  normalizeProjectPath,
  safeSliceChars,
  type HostAgentStore,
} from './store.js'

const POSIX_SENSITIVE_SYSTEM_ROOTS = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/var',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/run',
  '/System',
  '/Library',
  '/private/etc',
  '/private/var',
] as const

const HOME_SENSITIVE_SUBDIRS = [
  '.ssh',
  '.gnupg',
  '.gpg',
  '.config',
  '.aws',
  '.kube',
  '.docker',
  '.pki',
  '.local/share/keyrings',
  '.local/share/starhive-broker2',
  '.local/share/starhive-net',
] as const

const HOST_TITLE_SUFFIX = ' · Host Agent'

export interface ValidateProjectPathOptions {
  homeDir?: string
  brokerRoot: string
  extraAllowedRoots?: readonly string[]
  allowMissing?: boolean
}

export type ValidateProjectPathResult =
  | { ok: true; realPath: string; exists: boolean }
  | { ok: false; error: string }

export interface ManagedProjectDetail {
  path: string
  name: string
  addedAt?: string
  isGitRepo: boolean
  vcsKind?: ProjectVcsKind
  hasRemotes?: boolean
  remoteProvider?: 'github' | 'gitlab'
  remoteRepo?: string
  scmBound?: boolean
  deliveryMode?: ProjectDeliveryMode
  activeTasks: number
  blockedDecisions: number
  pendingProposals: number
  enabledCrons: number
}

export interface RegisterProjectInput {
  projectPath: string
  name?: string
  createDir?: boolean
  initGit?: boolean
  scaffold?: boolean
  description?: string
}

export interface RegisterProjectResult {
  ok: true
  project: {
    path: string
    name: string
    addedAt: string
    alreadyRegistered: boolean
    createdDir: boolean
    createdFiles: string[]
    isGitRepo: boolean
    gitInitialized: boolean
    createdInitialCommit: boolean
    branch?: string
  }
}

function isRootPath(p: string): boolean {
  return p === '/' || /^[a-zA-Z]:[\\/]?$/.test(p)
}

function normalizeForCompare(p: string): string {
  const norm = normalizeProjectPath(p)
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function isStrictSubpath(parent: string, child: string): boolean {
  const rel = relative(normalizeForCompare(parent), normalizeForCompare(child))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function isSameOrSubpath(parent: string, child: string): boolean {
  const rel = relative(normalizeForCompare(parent), normalizeForCompare(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function tryRealpath(p: string): string {
  try {
    return normalizeProjectPath(realpathSync(p))
  } catch {
    return normalizeProjectPath(resolve(p))
  }
}

export function parseEnvAllowedProjectRoots(raw = process.env.STARHIVE_ALLOWED_PROJECT_ROOTS): string[] {
  if (raw === undefined || raw.trim() === '') return []
  return raw
    .split(delimiter)
    .map(item => item.trim())
    .filter(item => item.length > 0 && isAbsolute(item))
}

/** 解析当前设备允许创建/注册托管项目的根目录白名单（去重、已归一化）。 */
export function resolveAllowedProjectRoots(options: {
  homeDir?: string
  extraAllowedRoots?: readonly string[]
} = {}): string[] {
  const effectiveHome =
    options.homeDir && options.homeDir.trim().length > 0 ? options.homeDir.trim() : homedir()
  const realHome = tryRealpath(effectiveHome)
  const out: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string): void => {
    const canon = tryRealpath(candidate)
    if (isRootPath(canon)) return
    const key = normalizeForCompare(canon)
    if (seen.has(key)) return
    seen.add(key)
    out.push(canon)
  }
  add(realHome)
  const extra = options.extraAllowedRoots ?? parseEnvAllowedProjectRoots()
  for (const candidate of extra) {
    add(candidate)
  }
  return out
}

function findNearestExistingAncestor(target: string): string {
  let cur = target
  while (!existsSync(cur)) {
    const parent = resolve(cur, '..')
    if (parent === cur) break
    cur = parent
  }
  return cur
}

/**
 * 校验 `register_project` 目标目录是否满足安全与白名单边界：
 * - 支持展开 `~/...`，拒绝相对路径、NUL/控制字符、`.`/`..` 穿越段；
 * - 经 `realpath` 解析真实路径，要求目录真实存在且为目录（防符号链接逃逸）；
 * - 必须严格位于 `$HOME`（或显式注入的允许工作区根目录）之内，拒绝根 `/` 与 `$HOME` 本身；
 * - 显式拦截系统敏感目录、`$HOME` 凭据/配置目录以及 `<brokerRoot>` 自身及父目录。
 */
export function validateRegisterProjectPath(
  rawPath: string,
  options: ValidateProjectPathOptions,
): ValidateProjectPathResult {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    return { ok: false, error: '项目路径不能为空' }
  }
  if (/[\r\n\0]/.test(trimmed)) {
    return { ok: false, error: '项目路径包含非法控制字符或 NUL' }
  }
  const rawSegments = trimmed.split(/[\\/]+/)
  if (rawSegments.some(seg => seg === '.' || seg === '..')) {
    return { ok: false, error: '项目路径不允许包含 "." 或 ".." 相对段' }
  }

  const effectiveHome = options.homeDir && options.homeDir.trim().length > 0
    ? options.homeDir.trim()
    : homedir()
  const expanded = expandHome(trimmed, effectiveHome)
  if (!isAbsolute(expanded)) {
    return { ok: false, error: `项目路径必须为绝对路径或以 "~/" 开头：${trimmed}` }
  }

  let exists = false
  let realTarget: string
  if (existsSync(expanded)) {
    let stats
    try {
      stats = statSync(expanded)
    } catch {
      return { ok: false, error: `目标目录无法访问：${expanded}` }
    }
    if (!stats.isDirectory()) {
      return { ok: false, error: `目标路径不是目录：${expanded}` }
    }
    try {
      realTarget = normalizeProjectPath(realpathSync(expanded))
    } catch {
      return { ok: false, error: `无法解析目标目录真实路径：${expanded}` }
    }
    exists = true
  } else {
    if (options.allowMissing !== true) {
      return {
        ok: false,
        error: `目标目录不存在或无法访问：${expanded}（如需在工作区白名单内自动新建目录，请显式传入 createDir=true）`,
      }
    }
    const resolved = resolve(expanded)
    const ancestor = findNearestExistingAncestor(resolved)
    if (!existsSync(ancestor)) {
      return { ok: false, error: `无法解析目标路径的父目录：${resolved}` }
    }
    let realAncestor: string
    try {
      realAncestor = normalizeProjectPath(realpathSync(ancestor))
    } catch {
      return { ok: false, error: `无法解析目标父目录真实路径：${ancestor}` }
    }
    const tail = relative(ancestor, resolved)
    realTarget = normalizeProjectPath(tail === '' ? realAncestor : resolve(realAncestor, tail))
  }

  if (isRootPath(realTarget)) {
    return { ok: false, error: '拒绝注册：不允许注册文件系统根目录' }
  }

  const realHome = tryRealpath(effectiveHome)
  if (normalizeForCompare(realTarget) === normalizeForCompare(realHome)) {
    return { ok: false, error: '拒绝注册：不允许直接注册用户主目录本身，请指定具体项目子目录' }
  }

  const allowedRoots = resolveAllowedProjectRoots({
    homeDir: effectiveHome,
    ...(options.extraAllowedRoots !== undefined
      ? { extraAllowedRoots: options.extraAllowedRoots }
      : {}),
  })

  const inAllowedRoot = allowedRoots.some(root => isStrictSubpath(root, realTarget))
  if (!inAllowedRoot) {
    return {
      ok: false,
      error: `拒绝注册：路径 "${realTarget}" 不在允许的工作区白名单内（允许根目录：${allowedRoots.join(', ') || realHome}）`,
    }
  }

  for (const sysRoot of POSIX_SENSITIVE_SYSTEM_ROOTS) {
    if (isSameOrSubpath(sysRoot, realTarget)) {
      return { ok: false, error: `拒绝注册：禁止注册系统敏感目录 "${realTarget}"` }
    }
  }

  for (const relSub of HOME_SENSITIVE_SUBDIRS) {
    const blocked = tryRealpath(join(realHome, relSub))
    if (isSameOrSubpath(blocked, realTarget)) {
      return {
        ok: false,
        error: `拒绝注册：禁止注册敏感凭据或系统配置目录 "${realTarget}"`,
      }
    }
  }

  const realBrokerRoot = tryRealpath(options.brokerRoot)
  if (!isRootPath(realBrokerRoot)) {
    if (isSameOrSubpath(realBrokerRoot, realTarget) || isSameOrSubpath(realTarget, realBrokerRoot)) {
      return {
        ok: false,
        error: `拒绝注册：禁止注册 Starhive Broker 运行状态目录或其祖先目录 "${realTarget}"`,
      }
    }
  }

  return { ok: true, realPath: realTarget, exists }
}

export function extractProjectDisplayName(store: HostAgentStore, projectPath: string): string {
  const norm = normalizeProjectPath(projectPath)
  const hostId = hostIdForScope({ kind: 'project', projectPath: norm })
  const meta = store.readMeta(hostId)
  if (meta !== null) {
    const trimmed = meta.title.trim()
    if (trimmed.endsWith(HOST_TITLE_SUFFIX)) {
      const stripped = trimmed.slice(0, -HOST_TITLE_SUFFIX.length).trim()
      if (stripped.length > 0) return stripped
    } else if (trimmed.length > 0) {
      return trimmed
    }
  }
  return projectDisplayName(norm)
}

async function detectIsGitRepo(git: GitManager | undefined, projectPath: string): Promise<boolean> {
  if (git?.resolveMainRepoRoot !== undefined) {
    try {
      const repoRoot = await git.resolveMainRepoRoot(projectPath)
      if (repoRoot !== null) return true
    } catch {
      // 回退检查 .git
    }
  }
  return existsSync(join(projectPath, '.git'))
}

export async function listManagedProjectDetails(deps: {
  store: HostAgentStore
  listManagedProjects: () => string[]
  localProjects?: LocalProjectsStore | null
  git?: GitManager
  getDeviceStateBoard: () => Promise<HostAgentStateBoard>
}): Promise<ManagedProjectDetail[]> {
  const board = await deps.getDeviceStateBoard()
  const overviewByPath = new Map(
    (board.projectOverviews ?? []).map(item => [normalizeProjectPath(item.projectPath), item]),
  )

  const addedAtByPath = new Map<string, string>()
  const orderedPaths: string[] = []
  const seen = new Set<string>()

  if (deps.localProjects !== null && deps.localProjects !== undefined) {
    for (const item of deps.localProjects.list()) {
      const norm = normalizeProjectPath(item.path)
      if (seen.has(norm)) continue
      seen.add(norm)
      orderedPaths.push(norm)
      addedAtByPath.set(norm, item.addedAt)
    }
  }
  for (const raw of deps.listManagedProjects()) {
    const norm = normalizeProjectPath(raw)
    if (seen.has(norm)) continue
    seen.add(norm)
    orderedPaths.push(norm)
  }

  const results: ManagedProjectDetail[] = []
  for (const projectPath of orderedPaths) {
    const stats = overviewByPath.get(projectPath)
    const vcsKind = stats?.vcsKind
    const isGitRepo =
      vcsKind !== undefined
        ? vcsKind !== 'non-git'
        : await detectIsGitRepo(deps.git, projectPath)
    const addedAt = addedAtByPath.get(projectPath)
    const deliveryMode =
      vcsKind !== undefined ? deriveProjectDeliveryMode(vcsKind, stats?.scmBound) : undefined
    results.push({
      path: projectPath,
      name: extractProjectDisplayName(deps.store, projectPath),
      ...(addedAt !== undefined ? { addedAt } : {}),
      isGitRepo,
      ...(vcsKind !== undefined ? { vcsKind, hasRemotes: vcsKind === 'git-remote' } : {}),
      ...(stats?.remoteProvider !== undefined ? { remoteProvider: stats.remoteProvider } : {}),
      ...(stats?.remoteRepo !== undefined ? { remoteRepo: stats.remoteRepo } : {}),
      ...(stats?.scmBound !== undefined ? { scmBound: stats.scmBound } : {}),
      ...(deliveryMode !== undefined ? { deliveryMode } : {}),
      activeTasks: stats?.activeTasks ?? 0,
      blockedDecisions: stats?.blockedDecisions ?? 0,
      pendingProposals: stats?.pendingProposals ?? 0,
      enabledCrons: stats?.enabledCrons ?? 0,
    })
  }
  return results
}

export async function registerManagedProject(
  deps: {
    brokerRoot: string
    homeDir?: string
    extraAllowedRoots?: readonly string[]
    store: HostAgentStore
    localProjects?: LocalProjectsStore | null
    git?: GitManager
    now: () => Date
    onRegistered?: (projectPath: string) => Promise<void> | void
  },
  input: RegisterProjectInput,
): Promise<RegisterProjectResult> {
  if (deps.localProjects === null || deps.localProjects === undefined) {
    throw new Error('当前设备未启用本地托管项目存储，无法注册项目')
  }

  const validation = validateRegisterProjectPath(input.projectPath, {
    brokerRoot: deps.brokerRoot,
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.extraAllowedRoots !== undefined ? { extraAllowedRoots: deps.extraAllowedRoots } : {}),
    allowMissing: input.createDir === true,
  })
  if (!validation.ok) {
    throw new Error(validation.error)
  }

  const realPath = validation.realPath
  let createdDir = false
  if (!validation.exists) {
    mkdirSync(realPath, { recursive: true })
    createdDir = true
  }

  const cleanName =
    input.name !== undefined
      ? safeSliceChars(input.name.replace(/[\r\n]+/g, ' ').trim(), 120)
      : ''

  const createdFiles =
    input.scaffold === true
      ? await writeBasicScaffold(realPath, {
          ...(cleanName.length > 0 ? { title: cleanName } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
        })
      : []

  let gitInitialized = false
  let createdInitialCommit = false
  let branch: string | undefined

  if (input.initGit === true) {
    if (deps.git?.initRepo === undefined) {
      throw new Error('当前设备 Git 服务不支持 initRepo 初始化')
    }
    const initRes = await deps.git.initRepo(realPath)
    gitInitialized = initRes.initialized
    createdInitialCommit = initRes.createdInitialCommit
    branch = initRes.branch
  }

  const isGitRepo = gitInitialized || (await detectIsGitRepo(deps.git, realPath))
  const nowIso = deps.now().toISOString()
  const { project, changed } = deps.localProjects.add(realPath, nowIso)

  const projectScope = { kind: 'project' as const, projectPath: realPath }

  if (cleanName.length > 0) {
    deps.store.updateMeta(projectScope, nowIso, cur => ({
      ...cur,
      title: `${cleanName}${HOST_TITLE_SUFFIX}`,
    }))
  } else {
    deps.store.ensureMeta(projectScope, nowIso)
  }

  await deps.onRegistered?.(realPath)

  return {
    ok: true,
    project: {
      path: realPath,
      name: cleanName.length > 0 ? cleanName : extractProjectDisplayName(deps.store, realPath),
      addedAt: project.addedAt,
      alreadyRegistered: !changed,
      createdDir,
      createdFiles,
      isGitRepo,
      gitInitialized,
      createdInitialCommit,
      ...(branch !== undefined ? { branch } : {}),
    },
  }
}
