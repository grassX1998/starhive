import { spawn, type ChildProcess } from 'node:child_process'

import type {
  TaskCreateResponse,
  TaskSetupStage,
  TaskSetupStageId,
  TaskSetupStageStatus,
} from '@starhive/protocol'

const MAX_SCRIPT_TAIL_LINES = 4

export interface InFlightCreate {
  promise: Promise<TaskCreateResponse>
  controller: AbortController
  cancelRequested: boolean
  child: ChildProcess | null
}

export function makeInitialStages(hasSetupCommand: boolean): TaskSetupStage[] {
  return [
    { id: 'fetch', status: 'pending' },
    { id: 'checkout', status: 'pending' },
    { id: 'files', status: 'pending' },
    { id: 'setup-script', status: hasSetupCommand ? 'pending' : 'skipped' },
    { id: 'agent', status: 'pending' },
  ]
}

export function updateStageList(
  stages: TaskSetupStage[],
  id: TaskSetupStageId,
  status: TaskSetupStageStatus,
  extra: { detail?: string; tail?: string[] } = {},
): TaskSetupStage[] {
  return stages.map(stage => {
    if (stage.id !== id) return stage
    return {
      id,
      status,
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
      ...(extra.tail !== undefined && extra.tail.length > 0 ? { tail: extra.tail } : {}),
    }
  })
}

export function appendTailLines(current: string[], chunk: string): string[] {
  const next = [...current]
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.trimEnd().slice(0, 1000)
    if (line.trim().length === 0) continue
    next.push(line)
  }
  if (next.length <= MAX_SCRIPT_TAIL_LINES) return next
  return next.slice(-MAX_SCRIPT_TAIL_LINES)
}

const cleanedSetupGroups = new WeakSet<ChildProcess>()

export function killChildGroup(child: ChildProcess | null): void {
  if (child === null || child.pid === undefined || cleanedSetupGroups.has(child)) return
  if (child.exitCode !== null || child.signalCode !== null) {
    // 主进程已被 waitpid 回收：禁止再向可能已复用的 PID 发组信号。
    cleanedSetupGroups.add(child)
    return
  }
  cleanedSetupGroups.add(child)
  if (process.platform !== 'win32' && child.pid > 0 && child.pid !== process.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {
      // fall back to direct child.kill
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // ignore
  }
}

export async function runSetupScript(options: {
  command: string
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  signal: AbortSignal
  onChild: (child: ChildProcess | null) => void
  onTail: (tail: string[]) => void
}): Promise<{ ok: boolean; code: number | null; timedOut: boolean; aborted: boolean; tail: string[] }> {
  const shell =
    options.env.SHELL !== undefined && options.env.SHELL.length > 0 ? options.env.SHELL : '/bin/sh'
  return new Promise(resolvePromise => {
    let tail: string[] = []
    let timedOut = false
    let aborted = false
    let settled = false

    const child = spawn(shell, ['-lc', options.command], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    options.onChild(child)

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      options.onChild(null)
      resolvePromise({
        ok: code === 0 && !timedOut && !aborted,
        code,
        timedOut,
        aborted,
        tail,
      })
    }

    const onAbort = (): void => {
      aborted = true
      killChildGroup(child)
    }
    if (options.signal.aborted) {
      onAbort()
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      timedOut = true
      killChildGroup(child)
    }, Math.max(100, options.timeoutMs))
    timer.unref?.()

    const handleChunk = (buf: Buffer): void => {
      const updated = appendTailLines(tail, buf.toString('utf8'))
      if (updated !== tail) {
        tail = updated
        options.onTail(tail)
      }
    }

    child.stdout?.on('data', handleChunk)
    child.stderr?.on('data', handleChunk)
    child.on('error', error => {
      tail = appendTailLines(tail, error.message)
      finish(1)
    })
    child.on('close', code => {
      finish(code)
    })
  })
}
