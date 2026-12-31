import { stat } from 'node:fs/promises'

import {
  defaultChatModeFor,
  deriveTaskDeliveryMode,
  isChatModeFor,
  type ChatStreamEvent,
  type ChatSummary,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { readTaskRemoteStatus } from '../../scm/remoteStatusStore.js'
import {
  HISTORY_PAGE_DEFAULT_BYTES,
  HISTORY_PAGE_DEFAULT_TURNS,
  buildChatSnapshot,
  buildChatSummary,
  chatLogSize,
  chatPaths,
  loadChatState,
  readChatLogPage,
  readMissionLedger,
  unsupportedEventGap,
  type ChatLogReadResult,
  type ChatMeta,
} from '../log.js'
import { resolveSummaryTitle } from '../storage/snapshot-store.js'
import type { ChatHostOp, ChatReplayEvent, ChatSnapshotInput, ChatSnapshotResult } from '../wire.js'
import { applyRuntimeActivityToSummary } from './stallWatchdog.js'
import type { CachedListSummary, ChatRuntime } from './types.js'

export async function listSummarySignature(root: string, meta: ChatMeta): Promise<string> {
  const paths = chatPaths(root, meta.chatId)
  const [eventsInfo, snapshotInfo, remoteInfo, missionInfo] = await Promise.all([
    stat(paths.eventsPath).catch(() => null),
    stat(paths.snapshotPath).catch(() => null),
    meta.kind === 'task' ? stat(paths.remoteStatusPath).catch(() => null) : Promise.resolve(null),
    meta.taskKind === 'orchestrator' ? stat(paths.missionPath).catch(() => null) : Promise.resolve(null),
  ])
  const ev = eventsInfo === null ? '-' : `${eventsInfo.size}:${Math.trunc(eventsInfo.mtimeMs)}`
  const sn =
    snapshotInfo === null ? '-' : `${snapshotInfo.size}:${Math.trunc(snapshotInfo.mtimeMs)}`
  const rm = remoteInfo === null ? '-' : `${remoteInfo.size}:${Math.trunc(remoteInfo.mtimeMs)}`
  const ms = missionInfo === null ? '-' : `${missionInfo.size}:${Math.trunc(missionInfo.mtimeMs)}`
  return `${meta.updatedAt}|${meta.title ?? ''}|${meta.baseSeq}|${meta.mode}|${meta.closedAt ?? ''}|${meta.archived === true ? 1 : 0}|${meta.worktree?.branch ?? ''}|${meta.worktree?.cleanedAt ?? ''}|${meta.workspace?.mode ?? ''}|${meta.workspace?.mergedLocallyAt ?? ''}|${meta.workspace?.cleanedAt ?? ''}|${ev}|${sn}|${rm}|${ms}`
}

const CHAT_RECYCLE_STALL_THRESHOLD_MS = 24 * 60 * 60 * 1000

function isAutoRecyclableSummaryMeta(meta: ChatMeta): boolean {
  if (meta.kind !== 'task' || meta.taskKind === 'orchestrator') return false
  if (meta.archived === true || meta.closedAt !== undefined) return false
  if (meta.recyclePolicy === 'manual') return false
  return (
    meta.recyclePolicy === 'on_idle_grace' ||
    meta.recyclePolicy === 'on_stage_done' ||
    (meta.cronScout === true && meta.cronActionMode !== 'task') ||
    meta.taskIntent === 'ops' ||
    meta.taskIntent === 'explore' ||
    meta.taskIntent === 'plan'
  )
}

export function buildSummaryFromCached(
  meta: ChatMeta,
  cached: CachedListSummary,
  hostAlive: boolean,
  options?: { autoRecycleAt?: string; nowMs?: number; runtime?: ChatRuntime },
): ChatSummary {
  const turnState =
    meta.retiredEngine !== undefined
      ? 'idle'
      : !hostAlive && meta.closedAt === undefined
        ? 'unknown'
        : cached.turnState
  const mode = isChatModeFor(meta.engine, cached.mode)
    ? cached.mode
    : isChatModeFor(meta.engine, meta.mode)
      ? meta.mode
      : defaultChatModeFor(meta.engine)
  const summary: ChatSummary = {
    chatId: meta.chatId,
    engine: meta.engine,
    ...(meta.retiredEngine !== undefined ? { retiredEngine: meta.retiredEngine } : {}),
    cwd: meta.cwd,
    mode,
    turnState,
    pendingApprovals: cached.pendingApprovals,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    lastSeq: cached.lastSeq,
  }
  const resolvedTitle = resolveSummaryTitle(meta, cached.fallbackTitle)
  if (resolvedTitle !== undefined) summary.title = resolvedTitle
  if (meta.engineVersion !== undefined) summary.engineVersion = meta.engineVersion
  if (meta.closedAt !== undefined) summary.closedAt = meta.closedAt
  if (meta.archived !== undefined) summary.archived = meta.archived
  if (meta.kind !== undefined) summary.kind = meta.kind
  if (meta.taskKind !== undefined) summary.taskKind = meta.taskKind
  if (meta.taskIntent !== undefined) summary.taskIntent = meta.taskIntent
  if (meta.recyclePolicy !== undefined) summary.recyclePolicy = meta.recyclePolicy
  if (options?.autoRecycleAt !== undefined && meta.archived !== true && meta.closedAt === undefined) {
    summary.autoRecycleAt = options.autoRecycleAt
  }
  const isRunningNow =
    turnState === 'running' ||
    (hostAlive && meta.closedAt === undefined && (cached.runningSubagents > 0 || cached.runningBgTasks > 0))
  if (
    options?.nowMs !== undefined &&
    !isRunningNow &&
    cached.remoteStatus?.pr === undefined &&
    isAutoRecyclableSummaryMeta(meta)
  ) {
    const updatedMs = Date.parse(meta.updatedAt)
    if (Number.isFinite(updatedMs) && options.nowMs - updatedMs >= CHAT_RECYCLE_STALL_THRESHOLD_MS) {
      summary.recycleStalled = true
    }
  }
  if (meta.kind === 'task') {
    summary.deliveryMode = deriveTaskDeliveryMode({
      ...(meta.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
      workspaceMode: meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace'),
      vcsKind: meta.workspace?.vcsKind ?? (meta.worktree !== undefined ? 'git-remote' : 'non-git'),
    })
  }
  if (meta.projectPath !== undefined) summary.projectPath = meta.projectPath
  if (meta.worktree !== undefined) summary.worktree = meta.worktree
  if (meta.workspace !== undefined) summary.workspace = meta.workspace
  if (meta.archiveReason !== undefined) summary.archiveReason = meta.archiveReason
  if (meta.parentTask !== undefined) summary.parentTask = meta.parentTask
  if (meta.subtasks !== undefined && meta.subtasks.length > 0) summary.subtasks = meta.subtasks
  if (meta.orchestrator !== undefined) summary.orchestrator = meta.orchestrator
  if (cached.remoteStatus !== undefined) summary.remoteStatus = cached.remoteStatus
  if (cached.missionProgress !== undefined) summary.missionProgress = cached.missionProgress
  if (cached.ownerPlanChatId !== undefined) summary.ownerPlanChatId = cached.ownerPlanChatId
  if (meta.managedMissionId !== undefined) summary.managedMissionId = meta.managedMissionId
  if (meta.missionId !== undefined) summary.missionId = meta.missionId
  if (meta.findingMeta !== undefined) summary.findingMeta = meta.findingMeta
  if (meta.sourceTrust !== undefined) summary.sourceTrust = meta.sourceTrust
  if (meta.taintSources !== undefined && meta.taintSources.length > 0) summary.taintSources = meta.taintSources
  if (meta.stagingDrafts !== undefined && meta.stagingDrafts.length > 0) summary.stagingDrafts = meta.stagingDrafts
  if (hostAlive && meta.closedAt === undefined) {
    if (cached.runningSubagents > 0) summary.runningSubagents = cached.runningSubagents
    if (cached.runningBgTasks > 0) summary.runningBgTasks = cached.runningBgTasks
    applyRuntimeActivityToSummary(summary, options?.runtime, options?.nowMs ?? Date.now())
  }
  return summary
}

/** 从日志读取回放帧：顺带把未来格式事件投影为同 seq 的 gap。 */
export function eventsFromLog(
  log: Pick<ChatLogReadResult, 'events' | 'unknownSeqs'>,
  fromSeq: number,
  replayTo: number,
): ChatReplayEvent[] {
  const frames: ChatReplayEvent[] = []
  for (const entry of log.events) {
    if (entry.seq > fromSeq && entry.seq <= replayTo) frames.push(entry)
  }
  for (const seq of log.unknownSeqs) {
    if (seq > fromSeq && seq <= replayTo) frames.push({ seq, event: unsupportedEventGap(seq) })
  }
  frames.sort((left, right) => left.seq - right.seq)
  return frames
}

/**
 * 捕获回放数据与屏障。返回的快照/尾部事件在订阅回执前已经确定；
 * scheduleReplay 只按序发送，不再读盘——host 在这之后压缩也不会造成缺帧。
 */
export async function collectSnapshot(
  deps: {
    root: string
    logger: Logger
    requestHost: (runtime: ChatRuntime, op: ChatHostOp, body: unknown) => Promise<unknown>
    waitForAttach?: (runtime: ChatRuntime, meta: ChatMeta) => Promise<void>
  },
  runtime: ChatRuntime,
  meta: ChatMeta,
  fromSeq: number,
): Promise<ChatSnapshotResult> {
  if (!runtime.connected && meta.closedAt === undefined) {
    await deps.waitForAttach?.(runtime, meta)
  }
  if (runtime.connected) {
    try {
      const input: ChatSnapshotInput = { fromSeq }
      const result = (await deps.requestHost(runtime, 'snapshot', input)) as ChatSnapshotResult
      const brokerSummaryPatch: Partial<ChatSummary> = {
        ...(meta.archived !== undefined ? { archived: meta.archived } : {}),
        ...(meta.archiveReason !== undefined ? { archiveReason: meta.archiveReason } : {}),
        ...(meta.worktree !== undefined ? { worktree: meta.worktree } : {}),
        ...(meta.workspace !== undefined ? { workspace: meta.workspace } : {}),
        ...(meta.parentTask !== undefined ? { parentTask: meta.parentTask } : {}),
        ...(meta.subtasks !== undefined && meta.subtasks.length > 0
          ? { subtasks: meta.subtasks }
          : {}),
        ...(meta.orchestrator !== undefined ? { orchestrator: meta.orchestrator } : {}),
        ...(meta.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
        ...(meta.managedMissionId !== undefined ? { managedMissionId: meta.managedMissionId } : {}),
        ...(meta.missionId !== undefined ? { missionId: meta.missionId } : {}),
      }
      if (Object.keys(brokerSummaryPatch).length > 0) {
        result.summary = { ...result.summary, ...brokerSummaryPatch }
      }
      if (meta.kind === 'task') {
        const [remoteStatus, missionLedger] = await Promise.all([
          readTaskRemoteStatus(deps.root, meta.chatId),
          meta.taskKind === 'orchestrator'
            ? readMissionLedger(deps.root, meta.chatId).catch(() => null)
            : Promise.resolve(null),
        ])
        if (remoteStatus !== null || missionLedger?.ownerPlanChatId !== undefined) {
          result.summary = {
            ...result.summary,
            ...(remoteStatus !== null ? { remoteStatus } : {}),
            ...(missionLedger?.ownerPlanChatId !== undefined
              ? { ownerPlanChatId: missionLedger.ownerPlanChatId }
              : {}),
          }
        }
      }
      applyRuntimeActivityToSummary(result.summary, runtime, Date.now())
      return result
    } catch (error) {
      deps.logger.warn(`host snapshot failed, falling back to log: ${(error as Error).message}`)
    }
  }
  const [loaded, remoteStatus, missionLedger] = await Promise.all([
    loadChatState(deps.root, meta),
    meta.kind === 'task' ? readTaskRemoteStatus(deps.root, meta.chatId) : Promise.resolve(null),
    meta.taskKind === 'orchestrator'
      ? readMissionLedger(deps.root, meta.chatId).catch(() => null)
      : Promise.resolve(null),
  ])
  const state = loaded.state
  const summary = buildChatSummary(meta, state, {
    hostAlive: false,
    ...(missionLedger?.ownerPlanChatId !== undefined
      ? { ownerPlanChatId: missionLedger.ownerPlanChatId }
      : {}),
  })
  if (remoteStatus !== null) summary.remoteStatus = remoteStatus
  const replayTo = state.lastSeq
  if (fromSeq < loaded.baseSeq) {
    const stored =
      loaded.base.snapshot !== null && loaded.base.snapshot.baseSeq >= meta.baseSeq
        ? loaded.base.snapshot
        : null
    const snapshot = stored ?? buildChatSnapshot(meta, state, { baseSeq: state.lastSeq })
    return {
      summary,
      replayTo,
      snapshot,
      events: eventsFromLog(loaded.log, snapshot.baseSeq, replayTo),
    }
  }
  if (fromSeq === 0) {
    const size = await chatLogSize(deps.root, meta.chatId)
    if (size > HISTORY_PAGE_DEFAULT_BYTES) {
      const page = await readChatLogPage(deps.root, meta.chatId, {
        beforeSeq: replayTo + 1,
        minSeq: meta.baseSeq + 1,
        maxTurns: HISTORY_PAGE_DEFAULT_TURNS,
        maxBytes: HISTORY_PAGE_DEFAULT_BYTES,
      })
      const events: ChatReplayEvent[] = [
        ...page.events,
        ...page.unknownSeqs.map(seq => ({ seq, event: unsupportedEventGap(seq) })),
      ]
      events.sort((left, right) => left.seq - right.seq)
      if (page.hasMore && page.oldestSeq !== undefined && page.oldestSeq > meta.baseSeq + 1) {
        const pageToolIds = new Set<string>()
        for (const entry of events) {
          if (entry.event.type === 'tool_call') pageToolIds.add(entry.event.id)
        }
        return {
          summary,
          replayTo,
          snapshot: buildChatSnapshot(meta, state, {
            baseSeq: page.oldestSeq - 1,
            omitMessages: true,
            excludeToolIds: pageToolIds,
          }),
          events,
        }
      }
      return { summary, replayTo, events }
    }
  }
  return { summary, replayTo, events: eventsFromLog(loaded.log, fromSeq, replayTo) }
}

/** 把捕获结果展开成不可变帧列表：快照在前，尾部事件按 seq 升序。 */
export function replayFrames(fromSeq: number, result: ChatSnapshotResult): ChatReplayEvent[] {
  const frames: ChatReplayEvent[] = []
  const snapshot = result.snapshot
  if (snapshot !== undefined) frames.push({ seq: snapshot.baseSeq, event: snapshot })
  const covered = snapshot === undefined ? fromSeq : Math.max(fromSeq, snapshot.baseSeq)
  for (const entry of result.events ?? []) {
    if (entry.seq > covered && entry.seq <= result.replayTo) frames.push(entry)
  }
  frames.sort((left, right) => left.seq - right.seq)
  return frames
}

export function flushLiveBuffer(
  runtime: ChatRuntime,
  onLiveEvent: (seq: number, event: ChatStreamEvent) => void,
): void {
  const buffered = runtime.liveBuffer
  runtime.liveBuffer = []
  for (const entry of buffered) {
    onLiveEvent(entry.seq, entry.event)
  }
}

const REPLAY_BATCH_SIZE = 32

export function scheduleReplay(
  runtime: ChatRuntime,
  subscriptionId: string,
  frames: readonly ChatReplayEvent[],
  replayTo: number,
  emit: (chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string) => void,
  onLiveEvent: (seq: number, event: ChatStreamEvent) => void = (seq, event) =>
    emit(runtime.chatId, seq, event),
  isManagerStopping?: () => boolean,
): void {
  runtime.replayDepth += 1
  let index = 0
  const finish = (): void => {
    runtime.replayDepth = Math.max(0, runtime.replayDepth - 1)
    if (runtime.replayDepth === 0) flushLiveBuffer(runtime, onLiveEvent)
  }
  const sendBatch = (): void => {
    try {
      const end = Math.min(index + REPLAY_BATCH_SIZE, frames.length)
      for (; index < end; index += 1) {
        const frame = frames[index]!
        emit(runtime.chatId, frame.seq, frame.event, subscriptionId)
      }
      // 仅在 ChatManager 整体停机时中止分批回放；单个已关闭对话仍需完整回放历史事件。
      if (index < frames.length && !(isManagerStopping?.() ?? false)) {
        setImmediate(sendBatch)
        return
      }
      runtime.maxReplayTo = Math.max(runtime.maxReplayTo, replayTo)
      finish()
    } catch (error) {
      finish()
      throw error
    }
  }
  setTimeout(sendBatch, 0)
}

export function createChatRuntime(chatId: string): ChatRuntime {
  return {
    chatId,
    server: null,
    serverPromise: null,
    socket: null,
    connected: false,
    unoperable: false,
    stopping: false,
    runtime: null,
    runtimeSending: null,
    starting: null,
    attaching: null,
    pendingOps: new Map(),
    opCounter: 0,
    connectWaiters: [],
    liveBuffer: [],
    replayDepth: 0,
    maxReplayTo: 0,
    hostCaps: [],
    hostVersion: undefined,
    recycling: null,
    recycleAttempted: false,
    configRecyclePending: false,
    runningSinceMs: null,
    lastActivityAtMs: null,
    lastActivityKind: null,
    activeToolSummary: null,
    activeTools: new Map(),
    stallLevel: 'none',
    stalledSinceMs: null,
    stallMutedTurnId: null,
    currentTurnId: null,
  }
}

export function createChatsChangedNotifier(
  onChanged: (() => void) | undefined,
  isStopping: () => boolean,
  delayMs = 80,
): { notify: () => void; clear: () => void } {
  let timer: NodeJS.Timeout | null = null
  return {
    notify(): void {
      if (onChanged === undefined || isStopping() || timer !== null) return
      timer = setTimeout(() => {
        timer = null
        if (!isStopping()) onChanged()
      }, delayMs)
      timer.unref?.()
    },
    clear(): void {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
