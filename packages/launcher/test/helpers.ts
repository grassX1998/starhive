/**
 * Test helpers: isolated roots, fake releases, launcher handles and child
 * cleanup. Every test uses a fresh tmp root and real child processes.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  atomicSymlink,
  atomicWriteFile,
  currentLink,
  stateDir,
  toLinkTarget,
  type UpdateTxn,
} from '../src/txn'

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..')
export const LAUNCHER_BIN = path.join(PACKAGE_ROOT, 'lib', 'launcher.mjs')
export const TXN_BIN = path.join(PACKAGE_ROOT, 'lib', 'txn.mjs')
const TXN_URL = pathToFileURL(TXN_BIN).href

const activeRoots = new Set<string>()
let exitCleanupRegistered = false

function registerActiveRoot(root: string): void {
  activeRoots.add(path.resolve(root))
  if (exitCleanupRegistered) return
  exitCleanupRegistered = true
  process.once('exit', () => {
    for (const tracked of activeRoots) killLingering(tracked)
    activeRoots.clear()
  })
}

export interface EventRecord {
  name: string
  gen: number
  pid: number
  msg: string
  at: number
  [key: string]: unknown
}

/** Build when lib is missing or older than the sources (root `vitest run`). */
export function ensureBuild(): void {
  const sources = [
    path.join(PACKAGE_ROOT, 'src', 'cli.ts'),
    path.join(PACKAGE_ROOT, 'src', 'exitWatch.ts'),
    path.join(PACKAGE_ROOT, 'src', 'launcher.ts'),
    path.join(PACKAGE_ROOT, 'src', 'txn.ts'),
  ]
  const stale =
    !existsSync(LAUNCHER_BIN) ||
    !existsSync(TXN_BIN) ||
    sources.some((source) => statSync(source).mtimeMs > statSync(LAUNCHER_BIN).mtimeMs)
  if (stale) {
    execFileSync('pnpm', ['--filter', '@starhive/launcher', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    })
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for: ${label}`)
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isPathWithinRoot(candidate: string, resolvedRoot: string, prefix: string): boolean {
  const normalized = path.resolve(candidate)
  return normalized === resolvedRoot || normalized.startsWith(prefix)
}

function isPidUnderRootLinux(pid: number, resolvedRoot: string, prefix: string): boolean {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    const matchedCmdline = raw
      .split('\0')
      .filter((part) => part !== '')
      .some((part) => path.isAbsolute(part) && isPathWithinRoot(part, resolvedRoot, prefix))
    if (matchedCmdline) return true
  } catch {
    // 进程可能已退出或不可读，继续尝试 cwd 匹配
  }
  try {
    const cwd = readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, '')
    if (path.isAbsolute(cwd) && isPathWithinRoot(cwd, resolvedRoot, prefix)) return true
  } catch {
    // ignore
  }
  return false
}

function scanProcPidsForRoot(resolvedRoot: string, prefix: string): number[] {
  if (process.platform !== 'linux') return []
  const found: number[] = []
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return []
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid <= 0 || pid === process.pid) continue
    if (isPidUnderRootLinux(pid, resolvedRoot, prefix)) found.push(pid)
  }
  return found
}

function signalPidOrGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0 || pid === process.pid) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
    } catch {
      // 非进程组长或已退出时回退单进程信号
    }
  }
  try {
    process.kill(pid, signal)
  } catch {
    // already gone
  }
}

/** 查找归属于指定测试 root 的全部存活子进程（合并 PID 文件、events.log 与 Linux /proc 扫描）。 */
export function findLingeringRootPids(root: string): number[] {
  const resolvedRoot = path.resolve(root)
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  const tracked = new Set<number>()
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(stateDir(root), 'launcher-child.json'), 'utf8'),
    ) as { pid?: unknown }
    if (typeof parsed.pid === 'number') tracked.add(parsed.pid)
  } catch {
    // no pid file
  }
  for (const event of readEvents(root)) {
    if (typeof event.pid === 'number') tracked.add(event.pid)
  }
  const result = new Set<number>()
  for (const pid of tracked) {
    if (pid <= 0 || pid === process.pid || !isAlive(pid)) continue
    if (process.platform === 'linux' && !isPidUnderRootLinux(pid, resolvedRoot, prefix)) continue
    result.add(pid)
  }
  for (const pid of scanProcPidsForRoot(resolvedRoot, prefix)) {
    if (isAlive(pid)) result.add(pid)
  }
  return [...result].sort((a, b) => a - b)
}

export interface RootHandle {
  root: string
  eventsFile: string
  logFile: string
}

export function makeRoot(): RootHandle {
  const root = mkdtempSync(path.join(tmpdir(), 'starhive-launcher-'))
  registerActiveRoot(root)
  mkdirSync(path.join(root, 'releases'), { recursive: true })
  mkdirSync(stateDir(root), { recursive: true })
  return {
    root,
    eventsFile: path.join(root, 'events.log'),
    logFile: path.join(stateDir(root), 'update-log.jsonl'),
  }
}

export function readEvents(root: string): EventRecord[] {
  const file = path.join(root, 'events.log')
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as EventRecord]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

export function readUpdateLog(root: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path.join(stateDir(root), 'update-log.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

export function logHas(root: string, event: string): boolean {
  return readUpdateLog(root).some((entry) => entry.event === event)
}

export function countEvents(root: string, name: string, msg?: string): number {
  return readEvents(root).filter(
    (event) => event.name === name && (msg === undefined || event.msg === msg),
  ).length
}

export function firstEvent(root: string, name: string, msg: string): EventRecord | undefined {
  return readEvents(root).find((event) => event.name === name && event.msg === msg)
}

const HEADER = (name: string, ref: string): string => `import fs from 'node:fs'
import path from 'node:path'
const txnLib = await import(${JSON.stringify(TXN_URL)})
const gen = Number(process.env.STARHIVE_LAUNCH_GEN)
const root = process.env.STARHIVE_ROOT
const NAME = ${JSON.stringify(name)}
const REF = ${JSON.stringify(ref)}
const eventsFile = path.join(root, 'events.log')
function event(msg, extra = {}) {
  fs.appendFileSync(eventsFile, JSON.stringify({ name: NAME, ref: REF, gen, pid: process.pid, msg, at: Date.now(), ...extra }) + '\\n')
}
function ready(g = gen) { process.send?.({ type: 'ready', gen: g }) }
process.on('SIGTERM', () => { event('sigterm'); process.exit(0) })
process.on('SIGHUP', () => { event('sighup') })
event('start')
`

/** Create releases/<name>/main.mjs from a body appended to the shared header. */
export function writeRelease(root: string, name: string, body: string): string {
  const ref = `releases/${name}`
  const dir = path.join(root, ref)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'main.mjs'), `${HEADER(name, ref)}${body}`)
  return ref
}

export function setCurrent(root: string, ref: string): void {
  atomicSymlink(toLinkTarget(root, ref), currentLink(root))
}

export function writeTxnFile(root: string, txn: UpdateTxn): void {
  atomicWriteFile(
    path.join(stateDir(root), 'update-txn.json'),
    `${JSON.stringify(txn, null, 2)}\n`,
    { mode: 0o600 },
  )
}

export const BEHAVIOR = {
  readyAndStay: `setTimeout(() => { ready(); event('ready_sent') }, 20)
setInterval(() => {}, 1000)
`,
  readyAndReportArgs: `setTimeout(() => { event('child_args', { argv: process.argv.slice(2) }); ready(); event('ready_sent') }, 20)
setInterval(() => {}, 1000)
`,
  neverReady: `setInterval(() => {}, 1000)
`,
  exitBeforeReady: `setTimeout(() => { event('exit_before_ready'); process.exit(1) }, 40)
`,
  wrongGenReady: `setTimeout(() => { ready(gen + 1000); event('wrong_gen_ready') }, 20)
setInterval(() => {}, 1000)
`,
  readyDelayThenStay(ms: number): string {
    return `setTimeout(() => { ready(); event('ready_sent') }, ${ms})
setInterval(() => {}, 1000)
`
  },
  readyThenExit(ms: number): string {
    return `setTimeout(() => { ready(); event('ready_sent') }, 20)
setTimeout(() => { event('exit_after_ready'); process.exit(0) }, ${ms})
`
  },
  exit75AfterSwitch(fromRef: string, toRef: string, delayMs = 100): string {
    return `setTimeout(() => { ready(); event('ready_sent') }, 10)
setTimeout(() => {
  try {
    txnLib.prepareSwitch({ root, from: ${JSON.stringify(fromRef)}, to: ${JSON.stringify(toRef)}, txnId: 'txn-exit75', gen })
    txnLib.switchCurrent({ root, from: ${JSON.stringify(fromRef)}, to: ${JSON.stringify(toRef)}, txnId: 'txn-exit75', gen })
    event('switched')
  } catch (error) {
    event('switch_error', { error: String(error) })
  }
  process.exit(75)
}, ${delayMs})
`
  },
  /** prepareSwitch + stay alive (launcher killed while phase=prepared). */
  prepareOnceThenStay(fromRef: string, toRef: string): string {
    return `ready()
const sentinel = path.join(root, 'prepared-once.flag')
if (!fs.existsSync(sentinel)) {
  fs.writeFileSync(sentinel, '1')
  txnLib.prepareSwitch({ root, from: ${JSON.stringify(fromRef)}, to: ${JSON.stringify(toRef)}, txnId: 'txn-prepared', gen })
  event('prepared')
}
setInterval(() => {}, 1000)
`
  },
  /** prepareSwitch + switchCurrent + stay alive (launcher killed at switched). */
  switchOnceThenStay(fromRef: string, toRef: string): string {
    return `ready()
setTimeout(() => {
  const sentinel = path.join(root, 'switched-once.flag')
  if (!fs.existsSync(sentinel)) {
    fs.writeFileSync(sentinel, '1')
    txnLib.prepareSwitch({ root, from: ${JSON.stringify(fromRef)}, to: ${JSON.stringify(toRef)}, txnId: 'txn-switched', gen })
    txnLib.switchCurrent({ root, from: ${JSON.stringify(fromRef)}, to: ${JSON.stringify(toRef)}, txnId: 'txn-switched', gen })
    event('switched')
  }
}, 30)
setInterval(() => {}, 1000)
`
  },
}

export function writeRollbackHook(
  root: string,
  ref: string,
  mode: 'marker' | 'block-once',
): void {
  const dir = path.join(root, ref)
  mkdirSync(dir, { recursive: true })
  const source =
    mode === 'marker'
      ? `import fs from 'node:fs'
import path from 'node:path'
export default async function onRollback(ctx) {
  fs.writeFileSync(path.join(ctx.root, 'hook-invoked.json'), JSON.stringify({
    txnId: ctx.txn.txnId,
    phase: ctx.txn.phase,
    from: ctx.from,
    to: ctx.to,
  }))
  ctx.log('marker_written', { txnId: ctx.txn.txnId })
}
`
      : `import fs from 'node:fs'
import path from 'node:path'
export default async function onRollback(ctx) {
  fs.appendFileSync(path.join(ctx.root, 'hook-calls.log'), JSON.stringify({ phase: ctx.txn.phase, pid: process.pid }) + '\\n')
  const once = path.join(ctx.root, 'hook-block-once.flag')
  if (!fs.existsSync(once)) {
    fs.writeFileSync(once, '1')
    await new Promise(() => {})
  }
}
`
  writeFileSync(path.join(dir, 'rollback-hook.mjs'), source)
}

export interface LauncherHandle {
  proc: ChildProcess
  root: string
  stdout(): string
  stderr(): string
  exited(): boolean
  waitExit(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stop(): Promise<void>
  killNow(): Promise<void>
}

export interface LauncherOverrides {
  confirmMs?: number
  termGraceMs?: number
  exitGraceMs?: number
  backoffMs?: number
  backoffMaxMs?: number
  hookTimeoutMs?: number
  childArgs?: string[]
  /** 追加/覆盖环境变量（例如 STARHIVE_SUPERVISOR=launchd）。 */
  env?: NodeJS.ProcessEnv
}

export function startLauncher(root: string, overrides: LauncherOverrides = {}): LauncherHandle {
  registerActiveRoot(root)
  const args = [
    LAUNCHER_BIN,
    '--root',
    root,
    '--confirm-ms',
    String(overrides.confirmMs ?? 300),
    '--term-grace-ms',
    String(overrides.termGraceMs ?? 1_000),
    ...(overrides.exitGraceMs !== undefined ? ['--exit-grace-ms', String(overrides.exitGraceMs)] : []),
    '--backoff-ms',
    String(overrides.backoffMs ?? 50),
    '--backoff-max-ms',
    String(overrides.backoffMaxMs ?? 500),
    '--hook-timeout-ms',
    String(overrides.hookTimeoutMs ?? 10_000),
    ...(overrides.childArgs !== undefined && overrides.childArgs.length > 0
      ? ['--', ...overrides.childArgs]
      : []),
  ]
  const proc = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...overrides.env },
  })
  let stdout = ''
  let stderr = ''
  proc.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      proc.once('exit', (code, signal) => {
        exitInfo = { code, signal }
        resolve(exitInfo)
      })
    },
  )
  return {
    proc,
    root,
    stdout: () => stdout,
    stderr: () => stderr,
    exited: () => exitInfo !== null,
    async waitExit(timeoutMs = 8_000) {
      if (exitInfo !== null) return exitInfo
      return Promise.race([
        exitPromise,
        sleep(timeoutMs).then(() => {
          throw new Error(`launcher did not exit within ${timeoutMs}ms`)
        }),
      ])
    },
    async stop() {
      if (exitInfo === null) {
        proc.kill('SIGTERM')
        try {
          await Promise.race([
            exitPromise,
            sleep(3_000).then(() => {
              throw new Error('launcher stop timeout')
            }),
          ])
        } catch {
          proc.kill('SIGKILL')
          await Promise.race([exitPromise, sleep(2_000)])
        }
      }
      await cleanupRootProcesses(root)
    },
    async killNow() {
      if (exitInfo === null) proc.kill('SIGKILL')
      await Promise.race([exitPromise, sleep(2_000)])
    },
  }
}

/** 强制回收指定测试 root 下全部残留子进程（SIGTERM → 短等 → SIGKILL 整组并等待全部退出）。 */
export async function cleanupRootProcesses(
  root: string,
  options: { graceMs?: number; killWaitMs?: number } = {},
): Promise<void> {
  const graceMs = options.graceMs ?? 200
  const killWaitMs = options.killWaitMs ?? 2_000
  const initial = findLingeringRootPids(root)
  if (initial.length > 0) {
    for (const pid of initial) signalPidOrGroup(pid, 'SIGTERM')
    const graceDeadline = Date.now() + graceMs
    while (Date.now() < graceDeadline && findLingeringRootPids(root).length > 0) {
      await sleep(20)
    }
    const killDeadline = Date.now() + killWaitMs
    while (true) {
      const remaining = findLingeringRootPids(root)
      if (remaining.length === 0) break
      for (const pid of remaining) signalPidOrGroup(pid, 'SIGKILL')
      if (Date.now() >= killDeadline) break
      await sleep(20)
    }
  }
  if (findLingeringRootPids(root).length === 0) activeRoots.delete(path.resolve(root))
}

/** 同步兜底：立即向归属 root 的残留进程组发 SIGKILL。 */
export function killLingering(root: string): void {
  for (const pid of findLingeringRootPids(root)) {
    signalPidOrGroup(pid, 'SIGKILL')
  }
}

export async function removeRoot(root: string): Promise<void> {
  await cleanupRootProcesses(root)
  rmSync(root, { recursive: true, force: true })
}

export function appendRootFile(root: string, name: string, data: string): void {
  appendFileSync(path.join(root, name), data)
}
