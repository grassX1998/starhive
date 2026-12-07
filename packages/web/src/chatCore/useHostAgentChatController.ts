import type { ChatTurnState } from '@starhive/protocol'
import { useCallback, useMemo } from 'react'

import type { ChatLoadPhase, UnifiedChatController } from './types'

export interface HostAgentControllerSource {
  readonly scopeKey: string
  readonly summary: { turnState: string } | null
  readonly entries: readonly unknown[]
  readonly streamingText: string
  readonly streamingReasoning: string
  readonly liveTools: readonly unknown[]
  readonly hasMore: boolean
  readonly loadingOlder: boolean
  readonly loadOlderHistory: () => Promise<void>
  readonly loadHistoryAround: (seq: number) => Promise<boolean>
  readonly loading: boolean
  readonly errorMsg: string | null
  readonly unsupported: boolean
  readonly queueSupported: boolean
  readonly reloadAll: (opts?: { clearStream?: boolean; fetchMeta?: boolean }) => Promise<void>
}

export interface BuildHostAgentControllerParams {
  source: HostAgentControllerSource
  online: boolean
  connectionOpen: boolean
}

/**
 * 将 Host Agent 会话状态投影为统一 UnifiedChatController 契约，
 * 让 HostAgentView 与 Task/Subtask/Preview 共享同一套加载阶段、错误重试与分页语义。
 */
export function useHostAgentChatController({
  source,
  online,
  connectionOpen,
}: BuildHostAgentControllerParams): UnifiedChatController {
  const retrySync = useCallback((): void => {
    void source.reloadAll({ fetchMeta: true })
  }, [source])

  return useMemo<UnifiedChatController>(() => {
    const hasData =
      source.entries.length > 0 ||
      source.streamingText.length > 0 ||
      source.streamingReasoning.length > 0 ||
      source.liveTools.length > 0
    let loadPhase: ChatLoadPhase
    if (!online || !connectionOpen) {
      loadPhase = 'offline'
    } else if (source.unsupported) {
      loadPhase = 'unsupported'
    } else if (source.loading) {
      loadPhase = hasData ? 'stale-revalidating' : 'loading'
    } else if (source.errorMsg !== null && !hasData) {
      loadPhase = 'error'
    } else {
      loadPhase = 'live'
    }
    return {
      key: `host:${source.scopeKey}`,
      kind: 'hostAgent',
      loadPhase,
      synced: loadPhase === 'live',
      reconnected: false,
      hasData,
      turnState: (source.summary?.turnState === 'running' ? 'running' : 'idle') as ChatTurnState,
      ...(source.errorMsg === null
        ? {}
        : { error: { message: source.errorMsg, retryable: !source.unsupported } }),
      history: {
        hasMore: source.hasMore,
        loadingOlder: source.loadingOlder,
        loadOlder: source.loadOlderHistory,
        loadAround: source.loadHistoryAround,
      },
      capabilities: {
        interactive: true,
        supportsQueue: source.queueSupported,
        supportsAttachments: true,
        supportsChildDrilldown: false,
        supportsReplyQuote: true,
      },
      retrySync,
    }
  }, [connectionOpen, online, retrySync, source])
}
