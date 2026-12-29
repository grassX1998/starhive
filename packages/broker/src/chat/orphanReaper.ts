import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { isPathWithin } from '../git/worktree.js'
import { silentLogger, type Logger } from '../log.js'
import { parseLinuxProcStat } from './adapters/shared/process.js'
import { chatPaths, listChatMetas, type ChatMeta } from './log.js'
import {
  collectAncestorPids,
  PROTECTED_COMM_NAMES,
} from './managerParts/worktreeCleanup.js'

/** Broker 启动后延迟多久执行首次孤儿进程对账：2 分钟。 */
export const DEFAULT_ORPHAN_REAPER_INITIAL_DELAY_MS = 2 * 60 * 1000

/** 定期孤儿进程对账间隔：每 10 分钟。 */
export const DEFAULT_ORPHAN_REAPER_INTERVAL_MS = 10 * 60 * 1000

/** 单轮最多回收的孤儿进程上限，避免极端场景下突发批量信号风暴。 */
export const DEFAULT_ORPHAN_REAPER_MAX_KILLS_PER_RUN = 64

/** 明确归属 Starhive 单测临时目录的前缀白名单（仅在目录已被删除时才匹配）。 */
const STARHIVE_DELETED_TEST_TEMP_PREFIXES = [
  'starhive-launcher-',
  'starhive-broker-update-',
  'starhive-broker-exec-',
  'opencode-adapter-test-',
  'agy-adapter-',
  'codex-adapter-',
  'starhive-dsh-',
  'starhive-agy-',
  'starhive-codex-',
] as const

const ALWAYS_PROTECTED_CMDLINE_TOKENS = [
  'starhive-net-front',
  'starhive-net-tunnel',
  'starhive-headscale',
  'gluttonous-agent',
] as const

function isProtectedOrphanCandidate(proc: OrphanProcessSnapshot, tempRoot: string): boolean {
  if (PROTECTED_COMM_NAMES.has(proc.comm.trim())) return true
  const cmdline = proc.cmdline
  for (const token of ALWAYS_PROTECTED_CMDLINE_TOKENS) {
    if (cmdline.includes(token)) return true
  }
  // 保护 broker 主服务（`starhive-broker` 二进制或 `main.mjs run`），
  // 但不因为路径前缀包含 `starhive-broker2/worktrees/...` 或已关闭 `agent-host` 而误放行孤儿。
  if (/(?:^|[\s/])starhive-broker(?:\s|$)/.test(cmdline)) return true
  if (/(?:^|[\s/])main\.mjs\s+run(?:\s|$)/.test(cmdline)) return true
  // 保护生产 `starhive-launcher` 守护进程，但允许回收已删除测试临时目录 `/tmp/starhive-launcher-*` 下的孤儿。
  if (cmdline.includes('starhive-launcher')) {
    const isDeletedTestTemp =
      proc.cwdDeleted && proc.cwd.length > 0 && isDeletedStarhiveTestTempDir(proc.cwd, tempRoot)
    if (!isDeletedTestTemp) return true
  }
  return false
}

export type OrphanMatchReason = 'deleted_worktree' | 'closed_chat' | 'deleted_test_temp'

export interface OrphanProcessSnapshot {
  pid: number
  ppid: number
  uid: number
  startTime: string
  comm: string
  cmdline: string
  cwd: string
  cwdDeleted: boolean
}

export interface ReapedOrphanRecord {
  pid: number
  ppid: number
  comm: string
  reason: OrphanMatchReason
  cwd: string
  chatId?: string
  signal: 'SIGTERM' | 'SIGKILL' | 'dry_run'
  exited: boolean
}

export interface OrphanReconcileResult {
  scannedProcesses: number
  matchedOrphans: number
  terminatedCount: number
  failedCount: number
  skippedProtectedCount: number
  records: ReapedOrphanRecord[]
  durationMs: number
}

export interface OrphanReaperStats {
  runs: number
  totalMatched: number
  totalTerminated: number
  totalFailed: number
  lastRunAt: string | null
  lastResult: OrphanReconcileResult | null
}

export interface OrphanReconcileOptions {
  root: string
  worktreesDir?: string
  logger?: Logger
  /** 判定指定 chatId 当前是否仍活跃（如 host 已连接或 turn 运行中）。 */
  isChatActive?: (chatId: string) => boolean
  /** 仅干跑观测，不发送任何终止信号（默认 false）。 */
  dryRun?: boolean
  /** SIGTERM 后宽限毫秒数（默认 500ms）。 */
  graceMs?: number
  /** SIGKILL 后等待退出毫秒数（默认 500ms）。 */
  killWaitMs?: number
  /** 单轮最大回收数（默认 64）。 */
  maxKillsPerRun?: number
  /** 额外受保护 PID 集合（测试或调用方注入）。 */
  extraProtectedPids?: ReadonlySet<number>
  /** 仅测试注入：当前 UID（默认 `process.getuid()`）。 */
  myUid?: number
  /** 仅测试注入：覆盖 `systemd --user` PID 解析。 */
  systemdUserPid?: number | null
  /** 仅测试注入：覆盖临时目录根路径（默认 `os.tmpdir()`）。 */
  tempRoot?: string
  /** 仅测试注入：替代读取 Linux `/proc`。 */
  scanProcesses?: () => readonly OrphanProcessSnapshot[]
  /** 仅测试注入：替代读取所有 ChatMeta。 */
  loadChatMetas?: () => Promise<readonly ChatMeta[]>
  /** 仅测试注入：替代向目标 PID 发信号。 */
  signalProcess?: (pid: number, signal: NodeJS.Signals) => boolean
  /** 仅测试注入：替代按 `(pid, startTime)` 检查目标是否仍存活。 */
  isProcessStillAlive?: (pid: number, startTime: string) => boolean
}

export interface OrphanReaperControllerOptions extends OrphanReconcileOptions {
  /** 首次对账延迟（默认 2 分钟）。 */
  initialDelayMs?: number
  /** 周期对账间隔（默认 10 分钟）。 */
  intervalMs?: number
  now?: () => number
}

export interface OrphanReaperController {
  start(): void
  stop(): void
  runNow(): Promise<OrphanReconcileResult>
  getStats(): OrphanReaperStats
}

function resolveCanonicalDir(dirPath: string): string {
  try {
    return resolve(realpathSync(dirPath))
  } catch {
    return resolve(dirPath)
  }
}

function resolveSafeScopeDir(dirPath: string): string | null {
  const normalized = resolveCanonicalDir(dirPath)
  const forbidden = new Set([resolve('/'), resolve(homedir()), resolve(tmpdir())])
  if (forbidden.has(normalized)) return null
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length < 2) return null
  return normalized
}

function readLinuxProcStatStartTime(pid: number): string | null {
  try {
    const info = parseLinuxProcStat(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'))
    return info?.startTime ?? null
  } catch {
    return null
  }
}

function defaultScanLinuxProcesses(myUid: number): OrphanProcessSnapshot[] {
  if (process.platform !== 'linux') return []
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return []
  }

  const snapshots: OrphanProcessSnapshot[] = []
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid <= 1) continue
    let uid: number
    try {
      uid = lstatSync(`/proc/${pid}`).uid
    } catch {
      continue
    }
    if (uid !== myUid) continue
    let statRaw: string
    try {
      statRaw = readFileSync(`/proc/${pid}/stat`, 'utf8')
    } catch {
      continue
    }
    const statInfo = parseLinuxProcStat(pid, statRaw)
    if (statInfo === null) continue
    let comm: string
    let cmdline: string
    let rawCwd: string
    try {
      comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
      cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
      rawCwd = readlinkSync(`/proc/${pid}/cwd`)
    } catch {
      continue
    }
    const cwdDeleted = rawCwd.endsWith(' (deleted)')
    const cwd = cwdDeleted ? rawCwd.slice(0, -' (deleted)'.length) : rawCwd
    snapshots.push({
      pid,
      ppid: statInfo.ppid,
      uid,
      startTime: statInfo.startTime,
      comm,
      cmdline,
      cwd,
      cwdDeleted,
    })
  }
  return snapshots
}

/** 从同 UID 进程快照中识别当前用户的 `systemd --user` 进程 PID。 */
export function detectSystemdUserPid(
  processes: readonly OrphanProcessSnapshot[],
  myUid: number,
): number | null {
  for (const proc of processes) {
    if (proc.uid !== myUid) continue
    if (proc.comm !== 'systemd') continue
    if (/(?:^|\s)--user(?:\s|$)/.test(proc.cmdline)) {
      return proc.pid
    }
  }
  return null
}

function defaultIsProcessStillAlive(pid: number, startTime: string): boolean {
  const current = readLinuxProcStatStartTime(pid)
  return current !== null && current === startTime
}

function defaultSignalProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

interface OwnershipIndex {
  normalizedRoot: string
  safeWorktreesDir: string | null
  activeChatIds: Set<string>
  activeWorktreePaths: Set<string>
  closedChatIds: Set<string>
  closedChatDirs: Map<string, string>
  closedWorktreePaths: Map<string, string>
}

function buildOwnershipIndex(
  root: string,
  worktreesDir: string,
  metas: readonly ChatMeta[],
  isChatActive?: (chatId: string) => boolean,
): OwnershipIndex {
  const normalizedRoot = resolveCanonicalDir(root)
  const safeWorktreesDir = resolveSafeScopeDir(worktreesDir)
  const activeChatIds = new Set<string>()
  const activeWorktreePaths = new Set<string>()
  const closedChatIds = new Set<string>()
  const closedChatDirs = new Map<string, string>()
  const rawClosedWorktrees: Array<{ path: string; chatId: string }> = []

  const collectWorktreeCandidate = (rawPath: string | undefined): string | null => {
    if (rawPath === undefined || rawPath.length === 0 || safeWorktreesDir === null) return null
    const resolved = resolveCanonicalDir(rawPath)
    if (resolved === safeWorktreesDir || !isPathWithin(resolved, safeWorktreesDir)) return null
    return resolved
  }

  for (const meta of metas) {
    const active =
      (meta.closedAt === undefined && meta.archived !== true) ||
      isChatActive?.(meta.chatId) === true
    const candidates = new Set<string>()
    for (const raw of [meta.worktree?.path, meta.workspace?.rootPath, meta.cwd]) {
      const wt = collectWorktreeCandidate(raw)
      if (wt !== null) candidates.add(wt)
    }

    if (active) {
      activeChatIds.add(meta.chatId)
      for (const wt of candidates) activeWorktreePaths.add(wt)
    } else {
      closedChatIds.add(meta.chatId)
      closedChatDirs.set(resolveCanonicalDir(chatPaths(root, meta.chatId).dir), meta.chatId)
      for (const wt of candidates) rawClosedWorktrees.push({ path: wt, chatId: meta.chatId })
    }
  }

  const closedWorktreePaths = new Map<string, string>()
  for (const item of rawClosedWorktrees) {
    let overlapsActive = false
    for (const activeWt of activeWorktreePaths) {
      if (isPathWithin(item.path, activeWt) || isPathWithin(activeWt, item.path)) {
        overlapsActive = true
        break
      }
    }
    if (!overlapsActive) closedWorktreePaths.set(item.path, item.chatId)
  }

  return {
    normalizedRoot,
    safeWorktreesDir,
    activeChatIds,
    activeWorktreePaths,
    closedChatIds,
    closedChatDirs,
    closedWorktreePaths,
  }
}

function isDeletedStarhiveTestTempDir(cwd: string, tempRoot: string): boolean {
  const normalizedTemp = resolveCanonicalDir(tempRoot)
  const normalizedCwd = resolve(cwd)
  if (!isPathWithin(normalizedCwd, normalizedTemp) || normalizedCwd === normalizedTemp) return false
  const rel = normalizedCwd.slice(normalizedTemp.length).replace(/^\/+/, '')
  const topSegment = rel.split('/')[0] ?? ''
  return STARHIVE_DELETED_TEST_TEMP_PREFIXES.some(prefix => topSegment.startsWith(prefix))
}

function matchesClosedAgentHostCmdline(
  cmdline: string,
  normalizedRoot: string,
  closedChatIds: ReadonlySet<string>,
  activeChatIds: ReadonlySet<string>,
): string | null {
  if (!cmdline.includes('agent-host') || !cmdline.includes('--root')) return null
  const tokens = cmdline.split(/\s+/).filter(Boolean)
  const hostIdx = tokens.indexOf('agent-host')
  if (hostIdx < 0 || hostIdx + 1 >= tokens.length) return null
  const chatId = tokens[hostIdx + 1]!
  if (!closedChatIds.has(chatId) || activeChatIds.has(chatId)) return null
  const rootIdx = tokens.indexOf('--root')
  if (rootIdx < 0 || rootIdx + 1 >= tokens.length) return null
  const cmdRoot = resolveCanonicalDir(tokens[rootIdx + 1]!)
  if (cmdRoot !== normalizedRoot && basename(cmdRoot) !== basename(normalizedRoot)) return null
  return cmdRoot === normalizedRoot ? chatId : null
}

function classifyOrphanProcess(
  proc: OrphanProcessSnapshot,
  index: OwnershipIndex,
  tempRoot: string,
): { reason: OrphanMatchReason; chatId?: string } | null {
  const normalizedCwd = proc.cwd.length > 0 ? resolve(proc.cwd) : ''

  // 绝不触碰任何活跃工作区内的进程
  if (normalizedCwd.length > 0) {
    for (const activeWt of index.activeWorktreePaths) {
      if (isPathWithin(normalizedCwd, activeWt)) return null
    }
  }

  // 1. 已删除的托管 worktree 目录孤儿
  if (
    proc.cwdDeleted &&
    index.safeWorktreesDir !== null &&
    normalizedCwd.length > 0 &&
    normalizedCwd !== index.safeWorktreesDir &&
    isPathWithin(normalizedCwd, index.safeWorktreesDir)
  ) {
    return { reason: 'deleted_worktree' }
  }

  // 2. 已关闭/归档会话的托管 worktree 或会话目录孤儿
  if (normalizedCwd.length > 0) {
    for (const [closedWt, chatId] of index.closedWorktreePaths) {
      if (isPathWithin(normalizedCwd, closedWt)) {
        return { reason: 'closed_chat', chatId }
      }
    }
    for (const [closedDir, chatId] of index.closedChatDirs) {
      if (isPathWithin(normalizedCwd, closedDir)) {
        return { reason: 'closed_chat', chatId }
      }
    }
  }

  const closedHostChatId = matchesClosedAgentHostCmdline(
    proc.cmdline,
    index.normalizedRoot,
    index.closedChatIds,
    index.activeChatIds,
  )
  if (closedHostChatId !== null) {
    return { reason: 'closed_chat', chatId: closedHostChatId }
  }

  // 3. 已删除的 Starhive 测试临时目录孤儿
  if (proc.cwdDeleted && normalizedCwd.length > 0 && isDeletedStarhiveTestTempDir(normalizedCwd, tempRoot)) {
    return { reason: 'deleted_test_temp' }
  }

  return null
}

async function waitSnapshotsExit(
  targets: readonly OrphanProcessSnapshot[],
  isAlive: (pid: number, startTime: string) => boolean,
  timeoutMs: number,
): Promise<OrphanProcessSnapshot[]> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let remaining = targets.filter(target => isAlive(target.pid, target.startTime))
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise<void>(resolveSleep => {
      const timer = setTimeout(resolveSleep, 25)
      timer.unref?.()
    })
    remaining = remaining.filter(target => isAlive(target.pid, target.startTime))
  }
  return remaining
}

/**
 * 执行一轮轻量孤儿进程只读扫描与安全对账：
 * - 仅匹配同 UID、被 PID 1 或 `systemd --user` 收养、非保护白名单、且明确归属
 *   已删除托管 worktree / 已关闭会话 / 已删除 Starhive 测试临时目录的孤儿进程；
 * - 严格避开宿主机核心服务、当前进程祖先链及任何活跃任务进程；
 * - 按确认 `(pid, startTime)` 执行 `SIGTERM` → `SIGKILL` 并输出结构化审计日志。
 */
function makeEmptyReconcileResult(durationMs = 0): OrphanReconcileResult {
  return {
    scannedProcesses: 0,
    matchedOrphans: 0,
    terminatedCount: 0,
    failedCount: 0,
    skippedProtectedCount: 0,
    records: [],
    durationMs,
  }
}

export async function runOrphanProcessReconcile(
  options: OrphanReconcileOptions,
): Promise<OrphanReconcileResult> {
  const startedAt = Date.now()
  const logger = options.logger ?? silentLogger
  const customScanner = options.scanProcesses !== undefined
  if (!customScanner && (process.platform !== 'linux' || typeof process.getuid !== 'function')) {
    return makeEmptyReconcileResult(Date.now() - startedAt)
  }

  const myUid = options.myUid ?? (typeof process.getuid === 'function' ? process.getuid() : -1)
  const worktreesDir = options.worktreesDir ?? join(options.root, 'worktrees')
  const tempRoot = options.tempRoot ?? tmpdir()
  const maxKills = Math.max(1, options.maxKillsPerRun ?? DEFAULT_ORPHAN_REAPER_MAX_KILLS_PER_RUN)
  const dryRun = options.dryRun === true
  const graceMs = options.graceMs ?? 500
  const killWaitMs = options.killWaitMs ?? 500
  const signalProcess = options.signalProcess ?? defaultSignalProcess
  const isAlive = options.isProcessStillAlive ?? defaultIsProcessStillAlive

  const protectedPids = customScanner ? new Set<number>([process.pid]) : collectAncestorPids(process.pid)
  for (const pid of options.extraProtectedPids ?? []) protectedPids.add(pid)

  const processes = options.scanProcesses ? options.scanProcesses() : defaultScanLinuxProcesses(myUid)
  const systemdUserPid =
    options.systemdUserPid !== undefined ? options.systemdUserPid : detectSystemdUserPid(processes, myUid)
  const metas = options.loadChatMetas ? await options.loadChatMetas() : await listChatMetas(options.root)
  const index = buildOwnershipIndex(options.root, worktreesDir, metas, options.isChatActive)

  interface MatchedCandidate {
    proc: OrphanProcessSnapshot
    reason: OrphanMatchReason
    chatId?: string
  }

  const matched: MatchedCandidate[] = []
  let skippedProtectedCount = 0

  for (const proc of processes) {
    if (proc.uid !== myUid || proc.pid <= 1) continue
    if (protectedPids.has(proc.pid)) { skippedProtectedCount += 1; continue }
    const isOrphanPpid = proc.ppid === 1 || (systemdUserPid !== null && proc.ppid === systemdUserPid)
    if (!isOrphanPpid) continue
    if (isProtectedOrphanCandidate(proc, tempRoot)) { skippedProtectedCount += 1; continue }
    const classified = classifyOrphanProcess(proc, index, tempRoot)
    if (classified === null) continue
    matched.push({
      proc,
      reason: classified.reason,
      ...(classified.chatId !== undefined ? { chatId: classified.chatId } : {}),
    })
    if (matched.length >= maxKills) break
  }

  const records: ReapedOrphanRecord[] = []
  let terminatedCount = 0
  let failedCount = 0

  if (dryRun) {
    for (const item of matched) {
      records.push({
        pid: item.proc.pid, ppid: item.proc.ppid, comm: item.proc.comm,
        reason: item.reason, cwd: item.proc.cwd,
        ...(item.chatId !== undefined ? { chatId: item.chatId } : {}),
        signal: 'dry_run', exited: false,
      })
    }
  } else if (matched.length > 0) {
    const signaled: MatchedCandidate[] = []
    for (const item of matched) {
      if (isAlive(item.proc.pid, item.proc.startTime) && signalProcess(item.proc.pid, 'SIGTERM')) {
        signaled.push(item)
      }
    }
    const survivors = await waitSnapshotsExit(signaled.map(i => i.proc), isAlive, graceMs)
    const survivorPids = new Set(survivors.map(i => i.pid))
    for (const s of survivors) {
      if (isAlive(s.pid, s.startTime)) signalProcess(s.pid, 'SIGKILL')
    }
    if (survivors.length > 0) await waitSnapshotsExit(survivors, isAlive, killWaitMs)
    for (const item of signaled) {
      const exited = !isAlive(item.proc.pid, item.proc.startTime)
      if (exited) terminatedCount += 1
      else failedCount += 1
      records.push({
        pid: item.proc.pid, ppid: item.proc.ppid, comm: item.proc.comm,
        reason: item.reason, cwd: item.proc.cwd,
        ...(item.chatId !== undefined ? { chatId: item.chatId } : {}),
        signal: survivorPids.has(item.proc.pid) ? 'SIGKILL' : 'SIGTERM',
        exited,
      })
    }
  }

  const result: OrphanReconcileResult = {
    scannedProcesses: processes.length,
    matchedOrphans: matched.length,
    terminatedCount,
    failedCount,
    skippedProtectedCount,
    records,
    durationMs: Date.now() - startedAt,
  }

  if (records.length > 0) {
    const summary = records
      .map(r => `pid=${r.pid}(ppid=${r.ppid},comm=${r.comm},reason=${r.reason},sig=${r.signal},exited=${r.exited}${r.chatId !== undefined ? `,chatId=${r.chatId}` : ''})`)
      .join('; ')
    logger.info(
      `orphan reaper reconciled: matched=${result.matchedOrphans} terminated=${result.terminatedCount} failed=${result.failedCount} scanned=${result.scannedProcesses} durationMs=${result.durationMs} [${summary}]`,
    )
  } else {
    logger.debug(
      `orphan reaper scan clean: scanned=${result.scannedProcesses} skippedProtected=${result.skippedProtectedCount} durationMs=${result.durationMs}`,
    )
  }
  return result
}

/** 创建 Broker 周期性孤儿进程对账控制器（默认 2m 首次延迟 + 10m 周期，unref 防阻塞退出）。 */
export function createOrphanReaperController(
  options: OrphanReaperControllerOptions,
): OrphanReaperController {
  const logger = options.logger ?? silentLogger
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_ORPHAN_REAPER_INITIAL_DELAY_MS
  const intervalMs = options.intervalMs ?? DEFAULT_ORPHAN_REAPER_INTERVAL_MS
  const now = options.now ?? (() => Date.now())

  let initialTimer: NodeJS.Timeout | undefined
  let intervalTimer: NodeJS.Timeout | undefined
  let running = false
  let stopped = false

  const stats: OrphanReaperStats = {
    runs: 0, totalMatched: 0, totalTerminated: 0, totalFailed: 0, lastRunAt: null, lastResult: null,
  }

  async function runNow(): Promise<OrphanReconcileResult> {
    if (running) return stats.lastResult ?? makeEmptyReconcileResult()
    running = true
    try {
      const result = await runOrphanProcessReconcile(options)
      stats.runs += 1
      stats.totalMatched += result.matchedOrphans
      stats.totalTerminated += result.terminatedCount
      stats.totalFailed += result.failedCount
      stats.lastRunAt = new Date(now()).toISOString()
      stats.lastResult = result
      return result
    } finally {
      running = false
    }
  }

  const triggerSafe = (): void => {
    if (stopped) return
    void runNow().catch(error => {
      logger.warn(`orphan reaper failed: ${(error as Error).message}`)
    })
  }

  function start(): void {
    stopped = false
    if (initialTimer !== undefined || intervalTimer !== undefined) return
    initialTimer = setTimeout(() => {
      initialTimer = undefined
      triggerSafe()
      if (stopped) return
      intervalTimer = setInterval(triggerSafe, intervalMs)
      intervalTimer.unref?.()
    }, initialDelayMs)
    initialTimer.unref?.()
  }

  function stop(): void {
    stopped = true
    if (initialTimer !== undefined) { clearTimeout(initialTimer); initialTimer = undefined }
    if (intervalTimer !== undefined) { clearInterval(intervalTimer); intervalTimer = undefined }
  }

  return { start, stop, runNow, getStats: () => ({ ...stats }) }
}
