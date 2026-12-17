import {
  CHAT_ENGINE_MODES,
  type ChatCatalogFeature,
  type ChatSummary,
  type ChatTurnState,
  type HostAgentTaskDigest,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  readCachedChildChat,
  writeCachedChildChat,
  type UnifiedChatController,
} from '../../chatCore'
import type { UiConnection } from '../../conn/UiConnection'
import type { AgentRuntimeSnapshot } from '../../state/chat/types'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import {
  buildAgentRuntimeSnapshot,
  extractActivePrimaryTools,
} from '../chat/buildAgentRuntimeSnapshot'
import { createSessionBlobLoader } from '../chat/chatBlobCache'
import { CHILD_LIVE_REFRESH_MS, describeChildHistoryError, loadChildItems } from '../chat/chatCache'
import { loadChatImagePreview } from '../chat/chatImages'
import type { BlobLoader } from '../chat/ToolBlobOutput'
import { useChatSubscription } from '../chat/useChatSubscription'

export interface TaskPreviewDiffFile {
  path: string
  status: string
  additions?: number
  deletions?: number
}

export interface TaskPreviewDiffSummary {
  loading: boolean
  error: string | null
  files: readonly TaskPreviewDiffFile[]
  totalAdded: number
  totalRemoved: number
  truncated?: boolean
  loadedOnce: boolean
}

export interface TaskPreviewChildView {
  childRef: string
  title: string
  items: readonly ChatItem[]
  loading: boolean
  error?: string
}

export interface UseTaskPreviewSessionParams {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  task: HostAgentTaskDigest
  liveSummary: ChatSummary | undefined
  interactive?: boolean
  onNotice?: (message: string) => void
}

const PREVIEW_FALLBACK_FEATURES: ReadonlySet<ChatCatalogFeature> = new Set([
  'subagents',
  'toolOutput',
  'childHistory',
  'reasoningEnd',
  'compaction',
])

const VALID_TURN_STATES = new Set<ChatTurnState>(['idle', 'running', 'interrupted', 'unknown'])

function normalizeTurnState(raw: string): ChatTurnState {
  return VALID_TURN_STATES.has(raw as ChatTurnState) ? (raw as ChatTurnState) : 'idle'
}

function parsePatchFileList(patch: string): TaskPreviewDiffFile[] {
  const files: TaskPreviewDiffFile[] = []
  const seen = new Set<string>()
  for (const line of patch.split('\n')) {
    const match = /^\+\+\+\s+b\/(.+)$/.exec(line)
    if (match === null) continue
    const path = match[1]?.trim()
    if (!path || seen.has(path)) continue
    seen.add(path)
    files.push({ path, status: 'M' })
  }
  return files
}

function buildFallbackSummary(
  task: HostAgentTaskDigest,
  liveSummary: ChatSummary | undefined,
): ChatSummary {
  if (liveSummary !== undefined) return liveSummary
  return {
    chatId: task.chatId,
    engine: task.engine,
    cwd: task.projectPath,
    projectPath: task.projectPath,
    mode: CHAT_ENGINE_MODES[task.engine].default,
    title: task.title,
    turnState: normalizeTurnState(task.turnState),
    pendingApprovals: task.blockedKind === 'approval' ? 1 : 0,
    ...(task.runningSubagents !== undefined && task.runningSubagents > 0
      ? { runningSubagents: task.runningSubagents }
      : {}),
    ...(task.runningBgTasks !== undefined && task.runningBgTasks > 0
      ? { runningBgTasks: task.runningBgTasks }
      : {}),
    createdAt: task.updatedAt,
    updatedAt: task.updatedAt,
    lastSeq: 0,
  }
}

function supportsChatSubscription(connection: UiConnection | null): connection is UiConnection {
  return (
    connection !== null &&
    typeof connection.subscribe === 'function' &&
    typeof connection.subscribeChat === 'function' &&
    typeof connection.unsubscribeChat === 'function'
  )
}

/**
 * 设备总控右侧任务只读预览的数据层 Hook：
 * - 复用 useChatSubscription 订阅真实任务会话流（含增量流式事件、分页历史与 v3 Catalog）；
 * - 复用 buildAgentRuntimeSnapshot 构建与项目工作区完全一致的 Agent 状态与 Plan 进度；
 * - 支持原地展开子 Agent 会话与按需读取代码变更摘要；
 * - 当连接缺失或仅提供部分 RPC（离线 / 精简单测）时优雅降级，不阻塞基础摘要展示。
 */
export function useTaskPreviewSession({
  connection,
  connectionOpen,
  deviceOnline,
  deviceId,
  task,
  liveSummary,
  interactive = false,
  onNotice,
}: UseTaskPreviewSessionParams) {
  const canSubscribe = supportsChatSubscription(connection)
  const silentNotice = useCallback(
    (msg: string): void => {
      onNotice?.(msg)
    },
    [onNotice],
  )

  const fallbackSummary = useMemo(
    () => buildFallbackSummary(task, liveSummary),
    [task, liveSummary],
  )

  const sub = useChatSubscription({
    connection: canSubscribe ? connection : null,
    deviceId,
    chatId: task.chatId,
    engine: task.engine,
    summary: fallbackSummary,
    connectionOpen: canSubscribe && connectionOpen,
    deviceOnline,
    kind: 'task',
    interactive,
    onNotice: silentNotice,
  })

  const controller = useMemo<UnifiedChatController>(() => {
    if (!canSubscribe) {
      return {
        ...sub.controller,
        loadPhase: 'unsupported',
        synced: false,
      }
    }
    return sub.controller
  }, [canSubscribe, sub.controller])

  const effectiveSummary = useMemo<ChatSummary>(() => {
    const subscribed = sub.state.summary
    if (subscribed === undefined) return fallbackSummary
    if (liveSummary === undefined) return subscribed
    return {
      ...liveSummary,
      ...subscribed,
      ...(subscribed.remoteStatus === undefined && liveSummary.remoteStatus !== undefined
        ? { remoteStatus: liveSummary.remoteStatus }
        : {}),
      ...(subscribed.worktree === undefined && liveSummary.worktree !== undefined
        ? { worktree: liveSummary.worktree }
        : {}),
      ...(subscribed.workspace === undefined && liveSummary.workspace !== undefined
        ? { workspace: liveSummary.workspace }
        : {}),
    }
  }, [fallbackSummary, liveSummary, sub.state.summary])

  const v3Ready = sub.catalogStatus === 'ready'
  const features = useMemo<ReadonlySet<ChatCatalogFeature>>(() => {
    if (sub.catalog !== null && sub.catalog.features.length > 0) {
      return new Set<ChatCatalogFeature>(sub.catalog.features as ChatCatalogFeature[])
    }
    return PREVIEW_FALLBACK_FEATURES
  }, [sub.catalog])

  const runtimeSnapshot = useMemo<AgentRuntimeSnapshot>(
    () =>
      buildAgentRuntimeSnapshot({
        deviceId,
        chatId: task.chatId,
        engine: task.engine,
        summary: effectiveSummary,
        state: sub.state,
        catalog: sub.catalog,
        v3Ready,
        synced: sub.synced,
        connectionOpen,
        deviceOnline,
        readOnly: !interactive,
      }),
    [
      connectionOpen,
      deviceId,
      deviceOnline,
      effectiveSummary,
      interactive,
      sub.catalog,
      sub.state,
      sub.synced,
      task.chatId,
      task.engine,
      v3Ready,
    ],
  )

  const activePrimaryTools = useMemo<readonly ChatToolItem[]>(
    () => extractActivePrimaryTools(sub.state.items, v3Ready),
    [sub.state.items, v3Ready],
  )

  const loadBlob: BlobLoader = useMemo(
    () => createSessionBlobLoader(canSubscribe ? connection : null, deviceId, task.chatId),
    [canSubscribe, connection, deviceId, task.chatId],
  )

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (!canSubscribe || typeof connection.readFile !== 'function') {
        return Promise.reject(new Error('not connected'))
      }
      return loadChatImagePreview(connection, deviceId, path, mimeType)
    },
    [canSubscribe, connection, deviceId],
  )

  // 子 Agent 子会话原地查看（命中 SWR 缓存秒开 + 运行中自动刷新）
  const [childView, setChildView] = useState<TaskPreviewChildView | null>(null)
  const openChildSession = useCallback(
    (childRef: string, title: string): void => {
      if (!canSubscribe) return
      const cached = readCachedChildChat(connection, deviceId, task.chatId, childRef)
      setChildView({
        childRef,
        title,
        items: cached ?? [],
        loading: cached === undefined,
      })
      void loadChildItems(connection, deviceId, task.chatId, childRef, task.engine)
        .then(items => {
          writeCachedChildChat(connection, deviceId, task.chatId, childRef, items)
          setChildView({ childRef, title, items, loading: false })
        })
        .catch((error: unknown) => {
          setChildView(prev => ({
            childRef,
            title,
            items: prev?.childRef === childRef ? prev.items : [],
            loading: false,
            error: describeChildHistoryError(error),
          }))
        })
    },
    [canSubscribe, connection, deviceId, task.chatId, task.engine],
  )

  const closeChildSession = useCallback((): void => {
    setChildView(null)
  }, [])

  const childController = useMemo<UnifiedChatController | null>(() => {
    if (childView === null) return null
    const hasData = childView.items.length > 0
    return {
      key: `${deviceId}:${task.chatId}:child:${childView.childRef}`,
      kind: 'child',
      loadPhase:
        childView.error !== undefined && !hasData
          ? 'error'
          : childView.loading && !hasData
            ? 'loading'
            : childView.loading
              ? 'stale-revalidating'
              : 'live',
      synced: !childView.loading && childView.error === undefined,
      reconnected: false,
      hasData,
      turnState: 'idle',
      ...(childView.error === undefined ? {} : { error: { message: childView.error, retryable: true } }),
      history: {
        hasMore: false,
        loadingOlder: false,
        loadOlder: async () => undefined,
      },
      capabilities: {
        interactive: false,
        supportsQueue: false,
        supportsAttachments: false,
        supportsChildDrilldown: false,
        supportsReplyQuote: false,
      },
      retrySync: () => openChildSession(childView.childRef, childView.title),
    }
  }, [childView, deviceId, openChildSession, task.chatId])

  const childRef = childView?.childRef
  const childParentRunning =
    childRef !== undefined &&
    sub.state.items.some(
      item =>
        item.kind === 'tool' &&
        item.childRef === childRef &&
        (item.status === 'running' || item.status === 'started'),
    )
  const childLiveRef = useRef<string | null>(null)

  useEffect(() => {
    if (childRef === undefined || !canSubscribe) {
      childLiveRef.current = null
      return
    }
    let cancelled = false
    const refresh = (): Promise<void> =>
      loadChildItems(connection, deviceId, task.chatId, childRef, task.engine)
        .then(items => {
          if (cancelled) return
          setChildView(prev =>
            prev === null || prev.childRef !== childRef
              ? prev
              : { childRef, title: prev.title, items, loading: false },
          )
        })
        .catch(() => undefined)
    if (!childParentRunning) {
      if (childLiveRef.current === childRef) {
        childLiveRef.current = null
        void refresh()
      }
      return () => {
        cancelled = true
      }
    }
    childLiveRef.current = childRef
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      timer = setTimeout(() => {
        void refresh().finally(() => {
          if (!cancelled) schedule()
        })
      }, CHILD_LIVE_REFRESH_MS)
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [canSubscribe, childParentRunning, childRef, connection, deviceId, task.chatId, task.engine])

  // 代码变更摘要（优先 gitDiffBranch，无 worktree 或空结果回退 chatDiff）
  const [diffSummary, setDiffSummary] = useState<TaskPreviewDiffSummary>({
    loading: false,
    error: null,
    files: [],
    totalAdded: 0,
    totalRemoved: 0,
    loadedOnce: false,
  })
  const diffGenRef = useRef(0)

  const worktreePath = effectiveSummary.worktree?.path
  const baseBranch = effectiveSummary.worktree?.baseBranch

  const refreshDiff = useCallback(async (): Promise<void> => {
    if (!canSubscribe || !connectionOpen || !deviceOnline) return
    const hasTaskDiff = typeof connection.taskDiff === 'function'
    const hasGitDiff =
      worktreePath !== undefined &&
      baseBranch !== undefined &&
      typeof connection.gitDiffBranch === 'function'
    const hasChatDiff = typeof connection.chatDiff === 'function'
    if (!hasTaskDiff && !hasGitDiff && !hasChatDiff) return

    const gen = ++diffGenRef.current
    setDiffSummary(prev => ({ ...prev, loading: true, error: null }))
    try {
      if (hasTaskDiff) {
        const taskDiffRes = await connection
          .taskDiff(deviceId, task.chatId)
          .catch(() => null)
        if (diffGenRef.current !== gen) return
        if (taskDiffRes !== null) {
          setDiffSummary({
            loading: false,
            error: null,
            files: taskDiffRes.files.map(f => ({
              path: f.path,
              status: f.status,
              additions: f.added,
              deletions: f.removed,
            })),
            totalAdded: taskDiffRes.totalAdded,
            totalRemoved: taskDiffRes.totalRemoved,
            ...(taskDiffRes.truncated === true ? { truncated: true } : {}),
            loadedOnce: true,
          })
          return
        }
      }
      if (hasGitDiff) {
        const branchDiff = await connection
          .gitDiffBranch(deviceId, worktreePath, baseBranch)
          .catch(() => null)
        if (diffGenRef.current !== gen) return
        if (branchDiff !== null && branchDiff.files.length > 0) {
          let totalAdded = 0
          let totalRemoved = 0
          const files: TaskPreviewDiffFile[] = branchDiff.files.map(f => {
            totalAdded += f.additions ?? 0
            totalRemoved += f.deletions ?? 0
            return {
              path: f.path,
              status: f.status,
              ...(f.additions !== undefined ? { additions: f.additions } : {}),
              ...(f.deletions !== undefined ? { deletions: f.deletions } : {}),
            }
          })
          setDiffSummary({
            loading: false,
            error: null,
            files,
            totalAdded,
            totalRemoved,
            loadedOnce: true,
          })
          return
        }
      }
      if (hasChatDiff) {
        const res = await connection
          .chatDiff(deviceId, task.chatId, { scope: 'chat' })
          .catch(() => null)
        if (diffGenRef.current !== gen) return
        if (res !== null) {
          setDiffSummary({
            loading: false,
            error: null,
            files: parsePatchFileList(res.patch),
            totalAdded: res.added,
            totalRemoved: res.removed,
            loadedOnce: true,
          })
          return
        }
      }
      if (diffGenRef.current !== gen) return
      setDiffSummary({
        loading: false,
        error: null,
        files: [],
        totalAdded: 0,
        totalRemoved: 0,
        loadedOnce: true,
      })
    } catch (err: unknown) {
      if (diffGenRef.current !== gen) return
      setDiffSummary(prev => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : '读取变更摘要失败',
        loadedOnce: true,
      }))
    }
  }, [
    baseBranch,
    canSubscribe,
    connection,
    connectionOpen,
    deviceId,
    deviceOnline,
    task.chatId,
    worktreePath,
  ])

  useEffect(() => {
    void refreshDiff()
  }, [refreshDiff])

  return {
    canSubscribe,
    controller,
    childController,
    state: sub.state,
    synced: sub.synced,
    reconnected: sub.reconnected,
    retrySync: sub.retrySync,
    v3Ready,
    features,
    loadingOlderHistory: sub.loadingOlderHistory,
    loadOlderHistory: sub.loadOlderHistory,
    effectiveSummary,
    runtimeSnapshot,
    activePrimaryTools,
    loadBlob,
    loadImage,
    childView,
    openChildSession,
    closeChildSession,
    diffSummary,
    refreshDiff,
  }
}
