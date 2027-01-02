import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { chatIdSchema, type ChatStreamEvent, type ChatTurnState } from '@starhive/protocol'

import { silentLogger } from '../log.js'
import {
  DEVICE_WORKSPACE_DIR_NAME,
  assertPathAllowed,
  defaultAllowedGitRoots,
  defaultSensitiveRoots,
} from '../shared/sensitivePaths.js'
import { createAttachmentGcController } from './attachmentGc.js'
import { ChatOpError } from './errors.js'
import { agentHostSessionName } from './launcher.js'
import { createOrphanReaperController } from './orphanReaper.js'
import {
  appendChatEvent,
  chatPaths,
  loadChatState,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
} from './log.js'
import { createChatHostPool } from './managerParts/hostPool.js'
import { ChatTurnFailoverController } from './managerParts/accountFailover.js'
import { createChatOpDispatcher } from './managerParts/ops.js'
import { pruneOrphanReadonlyWorktrees } from './managerParts/readonlyWorktree.js'
import { pruneEmptyChatDirs, pruneExpiredArchivedBackups } from './storage/archivedBackup.js'
import { createChatsChangedNotifier } from './managerParts/replay.js'
import { BoundedSummaryCache, invalidateSummaryAndNotify } from './managerParts/runtimeLifecycle.js'
import { buildChatActivitySnapshot, createStallWatchdog } from './managerParts/stallWatchdog.js'
import { createReentrantKeyedLock } from './managerParts/taskLifecycleGuard.js'
import { checkRunningChatInCheckout, syncWorktreeBranchMeta } from './managerParts/tasks.js'
import type {
  ChatManager,
  ChatManagerOptions,
  ChatManagerSink,
  ChatRuntime,
  SendSystemPromptInput,
} from './managerParts/types.js'
import { KeyedLock } from './shared/keyed-lock.js'

export type { ChatManager, ChatManagerOptions, ChatManagerSink }

export function createChatManager(options: ChatManagerOptions): ChatManager {
  const logger = options.logger ?? silentLogger
  const root = options.root
  const now = options.now ?? (() => new Date())
  const connectTimeoutMs = options.hostConnectTimeoutMs ?? 10_000
  const opTimeoutMs = options.hostOpTimeoutMs ?? 15_000
  const setupScriptTimeoutMs = options.setupScriptTimeoutMs ?? 120_000
  const archiveRemoteCheckTimeoutMs = options.archiveRemoteCheckTimeoutMs ?? 3_000
  const env = options.env ?? process.env
  const runtimes = new Map<string, ChatRuntime>()
  const chatLifecycleLock = createReentrantKeyedLock()
  const inFlightTaskMutations = new Set<string>()
  const cwdLock = new KeyedLock()
  let stopping = false
  const knownTurnStates = new Map<string, ChatTurnState>()
  const listSummaryCache = new BoundedSummaryCache()
  const chatsChanged = createChatsChangedNotifier(options.sink.onChatsChanged, () => stopping)
  const notifyChatsChanged = chatsChanged.notify
  const deniedRoots = defaultSensitiveRoots(options.home, [
    resolve(root, 'state'),
    ...(options.deniedRoots ?? []),
  ])
  const allowedRoots = defaultAllowedGitRoots(options.home, [
    resolve(root, 'state', DEVICE_WORKSPACE_DIR_NAME),
    ...(options.allowedRoots ?? []),
  ])

  function withChatLifecycleLock<T>(chatId: string, action: () => Promise<T>): Promise<T> {
    return chatLifecycleLock(chatId, action)
  }

  function withCwdLock<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    return cwdLock.run(cwd, action)
  }

  function expandCwd(cwd: string): string {
    if (cwd === '~') return options.home
    if (cwd.startsWith('~/')) return `${options.home}/${cwd.slice(2)}`
    return cwd
  }

  async function resolveChatCwd(cwd: string): Promise<string> {
    const expanded = expandCwd(cwd)
    await assertPathAllowed(expanded, deniedRoots, {
      forbidAncestors: false,
      allowedRoots,
      createError: msg => new ChatOpError('UNAUTHORIZED', msg),
    })
    try {
      const info = await stat(expanded)
      if (!info.isDirectory()) throw new ChatOpError('BAD_REQUEST', `不是目录：${expanded}`)
      return expanded
    } catch (error) {
      if (error instanceof ChatOpError) throw error
      throw new ChatOpError('BAD_REQUEST', `目录不存在：${expanded}`)
    }
  }

  function randomChatId(): string {
    const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz'
    const random = options.random ?? Math.random
    let id = ''
    for (let index = 0; index < 12; index += 1) {
      id += alphabet[Math.floor(random() * 36)] ?? '0'
    }
    return id
  }

  async function allocateChatId(): Promise<string> {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = randomChatId()
      if (!chatIdSchema.safeParse(candidate).success) continue
      const existing = await readChatMeta(root, candidate)
      if (existing === null) {
        try {
          await stat(chatPaths(root, candidate).dir)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate
        }
      }
    }
    throw new ChatOpError('INTERNAL', 'unable to allocate chat id')
  }

  async function requireMeta(chatId: string): Promise<ChatMeta> {
    const meta = await readChatMeta(root, chatId)
    if (meta === null) throw new ChatOpError('NOT_FOUND', `对话不存在：${chatId}`)
    return meta
  }

  let cancelInFlightTasks: () => Promise<void> = async () => undefined
  let clearStallWatchdogChat: (chatId: string) => void = () => undefined
  let onLiveEventForFailover: (chatId: string, event: ChatStreamEvent) => void = () => undefined
  const hostPool = createChatHostPool({
    options,
    logger,
    now,
    connectTimeoutMs,
    opTimeoutMs,
    runtimes,
    listSummaryCache,
    knownTurnStates,
    isStopping: () => stopping,
    setStopping: value => {
      stopping = value
    },
    requireMeta,
    notifyChatsChanged,
    clearChatsChanged: () => chatsChanged.clear(),
    cancelInFlightTasks: () => cancelInFlightTasks(),
    onRuntimeDisposed: chatId => {
      clearStallWatchdogChat(chatId)
      failoverController.clearChat(chatId)
    },
    onLiveEvent: (chatId, event) => onLiveEventForFailover(chatId, event),
  })

  const failoverController = new ChatTurnFailoverController({
    root,
    logger,
    now,
    getActiveAccountId: chatId => {
      const rt = runtimes.get(chatId)?.runtime
      return rt !== null && rt !== undefined && !('unavailable' in rt) ? rt.accountId : undefined
    },
    ...(options.handleTurnAccountFailure !== undefined
      ? { handleTurnAccountFailure: options.handleTurnAccountFailure }
      : {}),
    appendAndEmitEvent: (chatId, event) => appendAndEmitEvent(chatId, event),
    restartHostForAccountSwitch: chatId => hostPool.restartHostEngine(hostPool.runtimeFor(chatId)),
    resendTurnBody: async retryBody => {
      await dispatch('chat.send', retryBody)
    },
  })
  onLiveEventForFailover = (chatId, event) => failoverController.observeLiveEvent(chatId, event)

  const { dispatch, subtaskHandlers, cancelAllInFlightTasks } = createChatOpDispatcher({
    root,
    home: options.home,
    deniedRoots,
    logger,
    now,
    sink: options.sink,
    launcher: options.launcher,
    ...(options.git !== undefined ? { git: options.git } : {}),
    ...(options.tmux !== undefined ? { tmux: options.tmux } : {}),
    env,
    setupScriptTimeoutMs,
    archiveRemoteCheckTimeoutMs,
    isStopping: () => stopping,
    ...(options.selfNodeId !== undefined ? { selfNodeId: options.selfNodeId } : {}),
    ...(options.callClusterNode !== undefined ? { callClusterNode: options.callClusterNode } : {}),
    ...(options.checkRemoteMerged !== undefined
      ? { checkRemoteMerged: options.checkRemoteMerged }
      : {}),
    ...(options.getProjectTaskDefaults !== undefined
      ? { getProjectTaskDefaults: options.getProjectTaskDefaults }
      : {}),
    ...(options.getNodeDeliveryDefaults !== undefined
      ? { getNodeDeliveryDefaults: options.getNodeDeliveryDefaults }
      : {}),
    ...(options.isProjectScmBound !== undefined
      ? { isProjectScmBound: options.isProjectScmBound }
      : {}),
    ...(options.worktreesDir !== undefined ? { worktreesDir: options.worktreesDir } : {}),
    ...(options.onChatInterrupt !== undefined ? { onChatInterrupt: options.onChatInterrupt } : {}),
    ...(options.onUserChatSend !== undefined ? { onUserChatSend: options.onUserChatSend } : {}),
    ...(options.onChatClosed !== undefined ? { onChatClosed: options.onChatClosed } : {}),
    ...(options.onChatArchived !== undefined ? { onChatArchived: options.onChatArchived } : {}),
    ...(options.onTaskIntentChanged !== undefined ? { onTaskIntentChanged: options.onTaskIntentChanged } : {}),
    ...(options.onTaskRecyclePolicyChanged !== undefined ? { onTaskRecyclePolicyChanged: options.onTaskRecyclePolicyChanged } : {}),
    ...(options.onTaskWorkspacePromoted !== undefined ? { onTaskWorkspacePromoted: options.onTaskWorkspacePromoted } : {}),
    ...(options.onTaskCopyApplied !== undefined ? { onTaskCopyApplied: options.onTaskCopyApplied } : {}),
    ...(options.getTaskAutoRecycleAt !== undefined ? { getTaskAutoRecycleAt: options.getTaskAutoRecycleAt } : {}),
    ...(options.executeStagingDraft !== undefined ? { executeStagingDraft: options.executeStagingDraft } : {}),
    notifyChatsChanged,
    runtimes,
    listSummaryCache,
    withChatLifecycleLock,
    inFlightTaskMutations,
    withCwdLock,
    runtimeFor: hostPool.runtimeFor,
    resolveChatCwd,
    allocateChatId,
    requireMeta,
    closeServer: hostPool.closeServer,
    disposeRuntime: hostPool.disposeRuntime,
    ensureServer: hostPool.ensureServer,
    waitForConnection: hostPool.waitForConnection,
    waitForAttach: hostPool.waitForAttach,
    recoverAfterHostDeath: hostPool.recoverAfterHostDeath,
    ensureHost: hostPool.ensureHost,
    recycleIfStale: hostPool.recycleIfStale,
    appendAndEmitEvent: (chatId, event) => appendAndEmitEvent(chatId, event),
    requestHost: hostPool.requestHost,
    emit: hostPool.emit,
    handleLiveEvent: hostPool.handleLiveEvent,
    restartHostEngine: hostPool.restartHostEngine,
    ...(options.ensureBorrowedTurnLease !== undefined
      ? { ensureBorrowedTurnLease: options.ensureBorrowedTurnLease }
      : {}),
    ...(options.preflightTurnAccount !== undefined
      ? { preflightTurnAccount: options.preflightTurnAccount }
      : {}),
    onTurnSendStarted: (chatId, body) => failoverController.recordTurnSend(chatId, body),
    tryHandleSyncSendError: (chatId, error) => failoverController.tryHandleSyncSendError(chatId, error),
  })
  cancelInFlightTasks = cancelAllInFlightTasks

  const hasRunningChatInCheckout = (checkoutRoot: string): Promise<boolean> =>
    checkRunningChatInCheckout({ root, checkoutRoot, knownTurnStates })

  const syncWorktreeBranch = (worktreePath: string, branch: string | null): Promise<void> =>
    syncWorktreeBranchMeta({
      root,
      worktreePath,
      branch,
      now,
      listSummaryCache,
      notifyChatsChanged: () => notifyChatsChanged(),
    })

  function invalidateChatSummary(chatId: string): void {
    invalidateSummaryAndNotify({ listSummaryCache, notifyChatsChanged }, chatId)
  }

  function isHostAlive(chatId: string): boolean {
    return runtimes.get(chatId)?.connected ?? false
  }

  function getActivitySnapshot(chatId: string) {
    return buildChatActivitySnapshot(runtimes.get(chatId), now().getTime())
  }

  function getActiveAccountSessionCounts(): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const [chatId, rt] of runtimes) {
      if (rt.stopping) continue
      const active =
        rt.starting !== null ||
        rt.currentTurnId !== null ||
        knownTurnStates.get(chatId) === 'running'
      if (!active) continue
      const resolved = rt.runtime
      if (resolved === null || 'unavailable' in resolved || resolved.accountId === undefined) continue
      counts[resolved.accountId] = (counts[resolved.accountId] ?? 0) + 1
    }
    return counts
  }

  async function sendSystemPrompt(input: SendSystemPromptInput): Promise<void> {
    const existing = await requireMeta(input.chatId)
    if (existing.archived === true) {
      throw new ChatOpError('BAD_REQUEST', '该对话已归档，无法发送系统托管指令')
    }
    if (existing.closedAt !== undefined) {
      throw new ChatOpError('BAD_REQUEST', '该对话已关闭，无法发送系统托管指令')
    }
    const ensured = await hostPool.ensureHost(input.chatId)
    const runtime = hostPool.runtimeFor(ensured.chatId)
    await hostPool.requestHost(runtime, 'send', {
      chatId: ensured.chatId,
      clientMessageId: input.clientMessageId,
      input: { kind: 'prompt', text: input.text },
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      clientProto: 3,
    })
    notifyChatsChanged()
  }

  async function appendAndEmitEvent(chatId: string, event: ChatStreamEvent): Promise<number> {
    const runtime = runtimes.get(chatId)
    if (runtime?.starting !== null && runtime?.starting !== undefined) {
      await runtime.starting.catch(() => undefined)
    }
    if (runtime?.connected === true) {
      try {
        const res = (await hostPool.requestHost(runtime, 'appendEvent', { event })) as { seq?: number }
        if (typeof res?.seq === 'number' && Number.isSafeInteger(res.seq) && res.seq > 0) {
          invalidateSummaryAndNotify({ listSummaryCache, notifyChatsChanged }, chatId)
          return res.seq
        }
      } catch (error) {
        const code = error instanceof ChatOpError ? error.code : undefined
        const canFallback =
          code === 'SERVICE_UNAVAILABLE' ||
          (code === 'BAD_REQUEST' && (error as Error).message.includes('unknown chat host op'))
        if (!canFallback) throw error
        logger.warn(`appendAndEmitEvent fallback to direct disk write (${chatId}): ${(error as Error).message}`)
      }
    }
    const seq = await withChatMetaLock(root, chatId, async () => {
      const meta = await requireMeta(chatId)
      const loaded = await loadChatState(root, meta, { logger })
      const nextSeq = loaded.state.lastSeq + 1
      await appendChatEvent(root, chatId, nextSeq, event)
      return nextSeq
    })
    hostPool.emit(chatId, seq, event)
    invalidateSummaryAndNotify({ listSummaryCache, notifyChatsChanged }, chatId)
    return seq
  }

  const worktreesDir = options.worktreesDir ?? join(root, 'worktrees')
  let orphanPruneTimer: NodeJS.Timeout | undefined
  const attachmentGc = createAttachmentGcController({
    home: options.home,
    now: () => now().getTime(),
    logger,
  })
  const orphanReaper = createOrphanReaperController({
    root,
    worktreesDir,
    logger,
    now: () => now().getTime(),
    isChatActive: chatId =>
      runtimes.get(chatId)?.connected === true || knownTurnStates.get(chatId) === 'running',
  })

  const runOrphanReadonlyPrune = (): void => {
    const nowMs = now().getTime()
    void pruneOrphanReadonlyWorktrees({
      root,
      worktreesDir,
      ...(options.git !== undefined ? { git: options.git } : {}),
      nowMs,
      logger,
    }).catch(error => {
      logger.warn(`orphan readonly worktree prune failed: ${(error as Error).message}`)
    })
    void pruneExpiredArchivedBackups(root, nowMs).catch(error => {
      logger.warn(`expired archived backups prune failed: ${(error as Error).message}`)
    })
    void pruneEmptyChatDirs(root, {
      nowMs,
      isActiveChat: chatId =>
        runtimes.has(chatId) || knownTurnStates.get(chatId) === 'running',
    }).catch(error => {
      logger.warn(`empty chat dirs prune failed: ${(error as Error).message}`)
    })
  }

  const stallWatchdog = createStallWatchdog({
    root,
    logger,
    now,
    runtimes,
    knownTurnStates,
    runtimeFor: hostPool.runtimeFor,
    isStopping: () => stopping,
    recoverAfterHostDeath: hostPool.recoverAfterHostDeath,
    onStallStateChanged: chatId => {
      invalidateSummaryAndNotify({ listSummaryCache, notifyChatsChanged }, chatId)
    },
    ...(options.onTaskStalled !== undefined ? { onTaskStalled: options.onTaskStalled } : {}),
    sendReadonlyProbe: async (chatId, turnId) => {
      await sendSystemPrompt({
        chatId,
        clientMessageId: `stall-probe-${chatId}-${turnId}`,
        text: '请简要汇报当前只读调研/方案进展；如已得出阶段性结论请直接输出。',
        delivery: 'steer',
      })
    },
    ...(options.stallWatchdog !== undefined ? { options: options.stallWatchdog } : {}),
  })
  clearStallWatchdogChat = chatId => stallWatchdog.clearChat(chatId)

  async function start(): Promise<void> {
    await hostPool.start()
    stallWatchdog.start()
    attachmentGc.start()
    orphanReaper.start()
    runOrphanReadonlyPrune()
    if (orphanPruneTimer === undefined) {
      orphanPruneTimer = setInterval(runOrphanReadonlyPrune, 30 * 60 * 1000)
      orphanPruneTimer.unref?.()
    }
  }

  async function stop(): Promise<void> {
    stallWatchdog.stop()
    attachmentGc.stop()
    orphanReaper.stop()
    if (orphanPruneTimer !== undefined) {
      clearInterval(orphanPruneTimer)
      orphanPruneTimer = undefined
    }
    await hostPool.stop()
  }

  return {
    start,
    stop,
    dispatch,
    sendSystemPrompt,
    onAgentConfigApplied: hostPool.onAgentConfigApplied,
    hasRunningChatInCheckout,
    syncWorktreeBranch,
    isHostAlive,
    getActivitySnapshot,
    getActiveAccountSessionCounts,
    invalidateChatSummary,
    attachSubtaskLink: subtaskHandlers.attachSubtaskLink,
    updateSubtaskLinkSnapshot: subtaskHandlers.updateSubtaskLinkSnapshot,
    appendAndEmitEvent,
  }
}

export { agentHostSessionName }
