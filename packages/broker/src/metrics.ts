import { execFile } from 'node:child_process'
import { readFile, statfs } from 'node:fs/promises'
import { cpus, freemem, homedir, loadavg, totalmem, uptime, type CpuInfo } from 'node:os'

import type { DiskMetric, Metrics } from '@starhive/protocol'

export const DEFAULT_METRICS_INTERVAL_MS = 10_000
export const DEFAULT_DISK_CACHE_TTL_MS = 60_000
const DISK_PROBE_TIMEOUT_MS = 2_000
const VM_STAT_TIMEOUT_MS = 1_500
const MAX_DISKS = 8

const PSEUDO_FS_PREFIXES = [
  'tmpfs',
  'devtmpfs',
  'overlay',
  'squashfs',
  'proc',
  'sysfs',
  'cgroup',
  'udev',
  'devfs',
  'map ',
  'none',
  'shm',
  'nsfs',
  'fuse.lxcfs',
  'fuse.portal',
  'drvfs',
  'rootfs',
  'efivarfs',
  'tracefs',
  'debugfs',
  'securityfs',
  'pstore',
  'mqueue',
  'hugetlbfs',
  'autofs',
  'rpc_pipefs',
  'binfmt_misc',
] as const

const IGNORED_MOUNT_PREFIXES = [
  '/dev',
  '/proc',
  '/sys',
  '/run',
  '/snap',
  '/var/lib/docker',
  '/var/lib/containerd',
  '/rootfs',
  '/ugreen',
  '/mnt/factory',
  '/usr/lib/wsl',
  '/System/Volumes/VM',
  '/System/Volumes/Preboot',
  '/System/Volumes/Update',
  '/System/Volumes/xarts',
  '/System/Volumes/iSCPreboot',
  '/System/Volumes/Hardware',
  '/private/var/vm',
] as const

const LOOP_DEVICE_RE = /^\/dev\/loop\d*(?:p\d+)?$/i
const WSL_DRIVE_MOUNT_RE = /^\/mnt\/[a-z]$/i
const DARWIN_VOLUMES_RE = /^\/Volumes\/.+/

const WINDOWS_DRIVE_LETTERS = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('')

export interface MetricsOptions {
  /** 磁盘统计路径，默认用户 home（与 gateway 的磁盘口径一致）。 */
  diskPath?: string
  /** 上一次 os.cpus() 采样快照（用于计算跨平台 cpuPercent 差分）。 */
  prevCpus?: readonly CpuInfo[]
  /** 是否采集多分区/多盘符 disks[]（默认 true）。 */
  includeDisks?: boolean
  /** 多分区磁盘采集超时时间（毫秒，默认 2000）。 */
  diskProbeTimeoutMs?: number
  /** 测试可注入依赖。 */
  deps?: MetricsCollectorDeps
}

export interface MetricsCollectorDeps {
  platform?: NodeJS.Platform
  readCpus?: () => CpuInfo[]
  readLoadavg?: () => number[]
  readMeminfo?: () => Promise<string>
  execVmStat?: (timeoutMs: number) => Promise<string>
  readTotalmem?: () => number
  readFreemem?: () => number
  readUptime?: () => number
  statfsFn?: typeof statfs
  execDf?: (timeoutMs: number) => Promise<string>
  now?: () => Date
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value)
}

/** 根据两次 os.cpus() 快照差分计算 CPU 综合利用率（0..100，保留 1 位小数）。 */
export function computeCpuPercent(
  prev: readonly CpuInfo[] | undefined,
  next: readonly CpuInfo[],
): number | undefined {
  if (prev === undefined || prev.length === 0 || next.length === 0) return undefined
  const count = Math.min(prev.length, next.length)
  let idleDelta = 0
  let totalDelta = 0
  for (let i = 0; i < count; i += 1) {
    const a = prev[i]!.times
    const b = next[i]!.times
    const prevTotal = a.user + a.nice + a.sys + a.idle + a.irq
    const nextTotal = b.user + b.nice + b.sys + b.idle + b.irq
    const dTotal = nextTotal - prevTotal
    const dIdle = b.idle - a.idle
    if (dTotal > 0) {
      totalDelta += dTotal
      idleDelta += Math.max(0, dIdle)
    }
  }
  if (totalDelta <= 0) return undefined
  const pct = ((totalDelta - idleDelta) / totalDelta) * 100
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10))
}

/** 解析 Linux `/proc/meminfo`，使用 MemTotal 与 MemAvailable 计算真实内存占用。 */
export function parseLinuxMeminfo(
  content: string,
): { totalBytes: number; usedBytes: number } | null {
  let totalKb: number | undefined
  let availableKb: number | undefined
  for (const line of content.split('\n')) {
    if (totalKb === undefined && line.startsWith('MemTotal:')) {
      const m = /^MemTotal:\s+(\d+)\s+kB/i.exec(line.trim())
      if (m !== null) totalKb = Number(m[1])
    } else if (availableKb === undefined && line.startsWith('MemAvailable:')) {
      const m = /^MemAvailable:\s+(\d+)\s+kB/i.exec(line.trim())
      if (m !== null) availableKb = Number(m[1])
    }
    if (totalKb !== undefined && availableKb !== undefined) break
  }
  if (
    totalKb === undefined ||
    availableKb === undefined ||
    !Number.isFinite(totalKb) ||
    !Number.isFinite(availableKb) ||
    totalKb <= 0
  ) {
    return null
  }
  const totalBytes = nonNegativeInt(totalKb * 1024)
  const availBytes = nonNegativeInt(availableKb * 1024)
  return {
    totalBytes,
    usedBytes: Math.max(0, totalBytes - availBytes),
  }
}

/**
 * 解析 macOS `vm_stat` 输出，对齐 Activity Monitor「Memory Used」与 Linux `MemTotal - MemAvailable` 口径：
 * - 动态从首行提取 page size（Apple Silicon 为 16384B、Intel 为 4096B，严禁硬编码）；
 * - 主公式：`(max(0, anonymous - purgeable) + wired + occupiedByCompressor) * pageSize`，排除可随时回收的文件页缓存；
 * - 次级回退：缺少 `Anonymous pages` 但存在 `Pages free` 与 `Pages inactive` 时按 `totalBytes - availPages * pageSize` 估算；
 * - 残缺或非法输入返回 `null`，由调用方回退 `os.totalmem() - os.freemem()`。
 */
export function parseDarwinVmStat(
  stdout: string,
  totalBytes: number,
): { totalBytes: number; usedBytes: number } | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null
  const normTotal = nonNegativeInt(totalBytes)
  const pageSizeMatch = /page size of\s+(\d+)\s+bytes/i.exec(stdout)
  const pageSize = pageSizeMatch !== null ? Number(pageSizeMatch[1]) : Number.NaN
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null

  const fields = new Map<string, number>()
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*"?([^":]+)"?\s*:\s*(\d+)\.?\s*$/.exec(line)
    if (m === null) continue
    const key = m[1]!.trim().toLowerCase()
    const val = Number(m[2])
    if (Number.isFinite(val) && val >= 0) fields.set(key, val)
  }

  const anonymous = fields.get('anonymous pages')
  const wired = fields.get('pages wired down')
  const purgeable = fields.get('pages purgeable') ?? 0
  const compressor = fields.get('pages occupied by compressor') ?? 0
  if (anonymous !== undefined && wired !== undefined) {
    const appPages = Math.max(0, anonymous - purgeable)
    const usedPages = appPages + wired + compressor
    return {
      totalBytes: normTotal,
      usedBytes: Math.min(normTotal, nonNegativeInt(usedPages * pageSize)),
    }
  }

  const free = fields.get('pages free')
  const inactive = fields.get('pages inactive')
  if (free !== undefined && inactive !== undefined) {
    const speculative = fields.get('pages speculative') ?? 0
    const availPages = free + inactive + speculative + purgeable
    const availBytes = nonNegativeInt(availPages * pageSize)
    return {
      totalBytes: normTotal,
      usedBytes: Math.min(normTotal, Math.max(0, normTotal - availBytes)),
    }
  }

  return null
}

function isIgnoredPseudoFs(
  filesystem: string,
  mount: string,
  platform: NodeJS.Platform,
): boolean {
  const fsLower = filesystem.trim().toLowerCase()
  const normMount = mount.trim()
  if (fsLower === '' || normMount === '') return true
  if (LOOP_DEVICE_RE.test(fsLower)) return true
  const isRootOverlay =
    normMount === '/' && (fsLower === 'overlay' || fsLower === 'overlayfs')
  if (
    !isRootOverlay &&
    (fsLower === '9p' || PSEUDO_FS_PREFIXES.some(p => fsLower === p || fsLower.startsWith(p)))
  ) {
    return true
  }
  if (
    IGNORED_MOUNT_PREFIXES.some(
      prefix => normMount === prefix || normMount.startsWith(`${prefix}/`),
    )
  ) {
    return true
  }
  if (WSL_DRIVE_MOUNT_RE.test(normMount)) return true
  if (platform === 'darwin' && DARWIN_VOLUMES_RE.test(normMount)) return true
  return false
}

/** 解析 POSIX `df -kP` 输出，去重、过滤伪文件系统与噪声卷，按 `/` 优先与容量降序取前 8 个。 */
export function parsePosixDfOutput(
  stdout: string,
  platform: NodeJS.Platform = process.platform,
): DiskMetric[] {
  const lines = stdout.split(/\r?\n/)
  const byMount = new Map<string, DiskMetric>()
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 6) continue
    const filesystem = parts[0]!
    const blocks1k = Number(parts[1])
    const used1k = Number(parts[2])
    const mount = parts.slice(5).join(' ').trim()
    if (!Number.isFinite(blocks1k) || !Number.isFinite(used1k) || blocks1k <= 0) continue
    if (isIgnoredPseudoFs(filesystem, mount, platform)) continue
    const totalBytes = nonNegativeInt(blocks1k * 1024)
    const usedBytes = Math.min(totalBytes, nonNegativeInt(used1k * 1024))
    if (totalBytes <= 0) continue
    const existing = byMount.get(mount)
    if (existing === undefined || totalBytes > existing.totalBytes) {
      byMount.set(mount, { mount, totalBytes, usedBytes })
    }
  }
  return [...byMount.values()]
    .sort((a, b) => {
      if (a.mount === '/' && b.mount !== '/') return -1
      if (b.mount === '/' && a.mount !== '/') return 1
      return b.totalBytes - a.totalBytes || a.mount.localeCompare(b.mount)
    })
    .slice(0, MAX_DISKS)
}

function defaultExecDf(timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      'df',
      ['-kP'],
      { timeout: timeoutMs, maxBuffer: 512 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolve(stdout)
      },
    )
  })
}

function defaultExecVmStat(timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      'vm_stat',
      [],
      { timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolve(stdout)
      },
    )
  })
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label = 'probe timeout',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function probeWindowsDisks(
  statfsFn: typeof statfs,
  timeoutMs: number,
): Promise<DiskMetric[]> {
  const probeAll = Promise.all(
    WINDOWS_DRIVE_LETTERS.map(async letter => {
      const mount = `${letter}:`
      try {
        const st = await statfsFn(`${mount}\\`)
        const blockSize = Number(st.bsize)
        const totalBytes = nonNegativeInt(blockSize * Number(st.blocks))
        if (totalBytes <= 0) return null
        const availBytes = nonNegativeInt(blockSize * Number(st.bavail))
        const usedBytes = Math.min(totalBytes, Math.max(0, totalBytes - availBytes))
        return { mount, totalBytes, usedBytes } satisfies DiskMetric
      } catch {
        return null
      }
    }),
  )
  const results = await withTimeout(probeAll, timeoutMs)
  return results
    .filter((item): item is DiskMetric => item !== null)
    .sort((a, b) => {
      if (a.mount === 'C:' && b.mount !== 'C:') return -1
      if (b.mount === 'C:' && a.mount !== 'C:') return 1
      return b.totalBytes - a.totalBytes || a.mount.localeCompare(b.mount)
    })
    .slice(0, MAX_DISKS)
}

/** 采集跨平台多分区/多盘符容量明细（失败静默降级返回 undefined）。 */
export async function collectDisks(
  options: { timeoutMs?: number; deps?: MetricsCollectorDeps } = {},
): Promise<DiskMetric[] | undefined> {
  const platform = options.deps?.platform ?? process.platform
  const timeoutMs = options.timeoutMs ?? DISK_PROBE_TIMEOUT_MS
  try {
    if (platform === 'win32') {
      const disks = await probeWindowsDisks(options.deps?.statfsFn ?? statfs, timeoutMs)
      return disks.length > 0 ? disks : undefined
    }
    const execDf = options.deps?.execDf ?? defaultExecDf
    const stdout = await withTimeout(execDf(timeoutMs), timeoutMs, 'disk probe timeout')
    const disks = parsePosixDfOutput(stdout, platform)
    return disks.length > 0 ? disks : undefined
  } catch {
    return undefined
  }
}

/**
 * 采集单次设备 metrics：
 * - CPU：保留 loadavg，并基于 prevCpus 差分计算跨平台 cpuPercent（0..100）与 cpuCores；
 * - 内存：Linux 优先解析 `/proc/meminfo` 的 MemAvailable，macOS 优先解析 `vm_stat`，失败回退 os.totalmem/freemem；
 * - 磁盘：主分区 statfs(homedir) + 可选多分区 disks[]；
 * - sampledAt：ISO 8601 采样时间戳。
 */
export async function collectMetrics(options: MetricsOptions = {}): Promise<Metrics> {
  const deps = options.deps ?? {}
  const platform = deps.platform ?? process.platform
  const statfsFn = deps.statfsFn ?? statfs

  let disk = { totalBytes: 0, usedBytes: 0 }
  try {
    const fsStats = await statfsFn(options.diskPath ?? homedir())
    const blockSize = Number(fsStats.bsize)
    const totalBytes = blockSize * Number(fsStats.blocks)
    const availableBytes = blockSize * Number(fsStats.bavail)
    disk = {
      totalBytes: nonNegativeInt(totalBytes),
      usedBytes: nonNegativeInt(totalBytes - availableBytes),
    }
  } catch {
    // 磁盘不可读不应阻断心跳。
  }

  let mem: { totalBytes: number; usedBytes: number } | null = null
  if (platform === 'linux') {
    try {
      const raw =
        deps.readMeminfo !== undefined
          ? await deps.readMeminfo()
          : await readFile('/proc/meminfo', 'utf8')
      mem = parseLinuxMeminfo(raw)
    } catch {
      // 回退到 os.totalmem / os.freemem
    }
  } else if (platform === 'darwin') {
    try {
      const memTotal = nonNegativeInt((deps.readTotalmem ?? totalmem)())
      const execVmStat = deps.execVmStat ?? defaultExecVmStat
      const raw = await withTimeout(execVmStat(VM_STAT_TIMEOUT_MS), VM_STAT_TIMEOUT_MS, 'vm_stat timeout')
      mem = parseDarwinVmStat(raw, memTotal)
    } catch {
      // 回退到 os.totalmem / os.freemem
    }
  }
  if (mem === null) {
    const memTotal = nonNegativeInt((deps.readTotalmem ?? totalmem)())
    const memFree = nonNegativeInt((deps.readFreemem ?? freemem)())
    mem = {
      totalBytes: memTotal,
      usedBytes: Math.max(0, memTotal - memFree),
    }
  }

  const [load1, load5, load15] = (deps.readLoadavg ?? loadavg)()
  const currentCpus = (deps.readCpus ?? cpus)()
  const cpuPercent = computeCpuPercent(options.prevCpus, currentCpus)
  const cpuCores = currentCpus.length > 0 ? currentCpus.length : undefined
  const disks =
    options.includeDisks === false
      ? undefined
      : await collectDisks({
          ...(options.diskProbeTimeoutMs !== undefined
            ? { timeoutMs: options.diskProbeTimeoutMs }
            : {}),
          deps,
        })

  return {
    cpuLoad: {
      load1: load1 ?? 0,
      load5: load5 ?? 0,
      load15: load15 ?? 0,
    },
    mem,
    disk,
    uptimeSec: Math.max(0, (deps.readUptime ?? uptime)()),
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    sampledAt: (deps.now ?? (() => new Date()))().toISOString(),
    ...(disks !== undefined ? { disks } : {}),
  }
}

export interface MetricsSamplerOptions {
  /** 主采样周期（毫秒，默认 15_000）。 */
  intervalMs?: number
  /** 多分区磁盘低频缓存周期（毫秒，默认 60_000）。 */
  diskCacheTtlMs?: number
  /** 首次采样延迟（毫秒，默认 200ms，用于给 os.cpus() 留出初始差分窗口）。 */
  initialDelayMs?: number
  diskPath?: string
  diskProbeTimeoutMs?: number
  deps?: MetricsCollectorDeps
  onSampled?: (metrics: Metrics) => void
}

/**
 * 内存缓存资源指标采样器：
 * - 默认每 15s 采样一次 CPU/内存/主分区，多分区 disks[] 独立按 60s 低频缓存；
 * - `latest()` 纯内存读取零阻塞；
 * - 支持 `start()` / `stop()` 完整定时器生命周期清理。
 */
export class MetricsSampler {
  private readonly intervalMs: number
  private readonly diskCacheTtlMs: number
  private readonly initialDelayMs: number
  private readonly diskPath?: string
  private readonly diskProbeTimeoutMs?: number
  private readonly deps: MetricsCollectorDeps
  private readonly onSampled?: (metrics: Metrics) => void

  private prevCpus: CpuInfo[] | undefined
  private cachedMetrics: Metrics | undefined
  private cachedDisks: DiskMetric[] | undefined
  private lastDiskProbeMs = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private initialTimer: ReturnType<typeof setTimeout> | null = null
  private inflight: Promise<Metrics> | null = null
  private stopped = false

  constructor(options: MetricsSamplerOptions = {}) {
    this.intervalMs = options.intervalMs ?? DEFAULT_METRICS_INTERVAL_MS
    this.diskCacheTtlMs = options.diskCacheTtlMs ?? DEFAULT_DISK_CACHE_TTL_MS
    this.initialDelayMs = options.initialDelayMs ?? 200
    this.diskPath = options.diskPath
    this.diskProbeTimeoutMs = options.diskProbeTimeoutMs
    this.deps = options.deps ?? {}
    this.onSampled = options.onSampled
    try {
      this.prevCpus = (this.deps.readCpus ?? cpus)()
    } catch {
      this.prevCpus = undefined
    }
  }

  latest(): Metrics | undefined {
    return this.cachedMetrics
  }

  async sampleNow(): Promise<Metrics> {
    if (this.inflight !== null) return this.inflight
    const task = this.doSample().finally(() => {
      if (this.inflight === task) this.inflight = null
    })
    this.inflight = task
    return task
  }

  start(): void {
    if (this.timer !== null || this.initialTimer !== null) return
    this.stopped = false
    if (this.initialDelayMs <= 0) {
      void this.sampleNow().catch(() => undefined)
    } else {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = null
        if (!this.stopped) void this.sampleNow().catch(() => undefined)
      }, this.initialDelayMs)
      this.initialTimer.unref?.()
    }
    this.timer = setInterval(() => {
      if (!this.stopped) void this.sampleNow().catch(() => undefined)
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.initialTimer !== null) {
      clearTimeout(this.initialTimer)
      this.initialTimer = null
    }
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async doSample(): Promise<Metrics> {
    const nowMs = (this.deps.now ?? (() => new Date()))().getTime()
    const shouldRefreshDisks =
      this.lastDiskProbeMs === 0 || nowMs - this.lastDiskProbeMs >= this.diskCacheTtlMs
    if (shouldRefreshDisks) {
      this.lastDiskProbeMs = nowMs
      const disks = await collectDisks({
        ...(this.diskProbeTimeoutMs !== undefined
          ? { timeoutMs: this.diskProbeTimeoutMs }
          : {}),
        deps: this.deps,
      })
      if (disks !== undefined) {
        this.cachedDisks = disks
      }
    }

    const prevCpus = this.prevCpus
    let currentCpus: CpuInfo[] = []
    try {
      currentCpus = (this.deps.readCpus ?? cpus)()
    } catch {
      currentCpus = []
    }
    if (currentCpus.length > 0) this.prevCpus = currentCpus

    const base = await collectMetrics({
      ...(this.diskPath !== undefined ? { diskPath: this.diskPath } : {}),
      ...(prevCpus !== undefined ? { prevCpus } : {}),
      includeDisks: false,
      deps: {
        ...this.deps,
        readCpus: () => currentCpus,
      },
    })
    const metrics: Metrics = {
      ...base,
      ...(this.cachedDisks !== undefined ? { disks: this.cachedDisks } : {}),
    }
    this.cachedMetrics = metrics
    if (!this.stopped) {
      this.onSampled?.(metrics)
    }
    return metrics
  }
}
