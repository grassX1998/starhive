import {
  CHAT_CATALOG_FEATURES,
  CHAT_ENGINE_MODES,
  type ChatCatalogFeature,
  type ChatCatalogResponse,
  type ChatEngine,
  type ChatMode,
} from '@starhive/protocol'

import type { UnifiedChatController } from '../../chatCore'
import type { ChatItem, ChatState, ChatUserItem } from '../../state/chatStore'
import type { ContextRingCompactionStats } from './ContextRing'

const KNOWN_CATALOG_FEATURES = new Set<string>(CHAT_CATALOG_FEATURES)

export const CLOSED_REPLAY_FEATURES: ReadonlySet<ChatCatalogFeature> = new Set([
  'subagents',
  'toolOutput',
  'childHistory',
  'reasoningEnd',
  'compaction',
])

export function catalogFeatureSet(
  catalog: ChatCatalogResponse | null | undefined,
  enabled: boolean,
): ReadonlySet<ChatCatalogFeature> {
  if (!enabled || catalog === null || catalog === undefined) return new Set()
  return new Set(
    catalog.features.filter((feature): feature is ChatCatalogFeature =>
      KNOWN_CATALOG_FEATURES.has(feature),
    ),
  )
}

export function resolveChatModes(
  state: ChatState,
  catalog: ChatCatalogResponse | null | undefined,
): readonly ChatMode[] {
  const baseModes = CHAT_ENGINE_MODES[state.engine as ChatEngine]?.modes ?? []
  if (state.engine !== 'opencode') return baseModes
  const catalogModes = new Set(
    (catalog?.agents ?? [])
      .map(agent => agent.mode)
      .filter((mode): mode is ChatMode => mode !== undefined),
  )
  if (catalogModes.size > 0) {
    const filtered = baseModes.filter(mode => catalogModes.has(mode) || mode === state.mode)
    if (filtered.length > 0) return filtered
  }
  if (state.mode === 'orchestrator') return baseModes
  return baseModes.filter(mode => mode !== 'orchestrator')
}

/** 查找最近一条可重试的用户消息（非空文本或含附件/图片）。 */
export function findLastRetryableUserItem(items: readonly ChatItem[]): ChatUserItem | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (
      item?.kind === 'user' &&
      (item.text.trim().length > 0 || (item.attachments?.length ?? 0) > 0)
    ) {
      return item
    }
  }
  return undefined
}

export function buildFallbackChatController(params: {
  state: ChatState
  connectionOpen: boolean
  deviceOnline: boolean
  synced: boolean
  reconnected: boolean
  readOnly: boolean
  hasMoreHistory: boolean
  loadingOlderHistory: boolean
  onLoadOlderHistory?: () => Promise<void> | void
}): UnifiedChatController {
  const { state, connectionOpen, deviceOnline, synced, reconnected, readOnly } = params
  return {
    key: `${state.deviceId}:${state.chatId}`,
    kind: readOnly ? 'subtask' : 'task',
    loadPhase:
      !connectionOpen || !deviceOnline
        ? 'offline'
        : synced
          ? 'live'
          : state.items.length > 0
            ? 'stale-revalidating'
            : 'loading',
    synced,
    reconnected,
    hasData: state.items.length > 0,
    turnState: state.turnState,
    history: {
      hasMore: params.hasMoreHistory,
      loadingOlder: params.loadingOlderHistory,
      loadOlder: async () => {
        await params.onLoadOlderHistory?.()
      },
    },
    capabilities: {
      interactive: !readOnly,
      supportsQueue: !readOnly,
      supportsAttachments: !readOnly,
      supportsChildDrilldown: true,
      supportsReplyQuote: false,
    },
  }
}

/** 汇总消息流中已完成的自动/手动压缩段数与估算节省 Token，供统一 ContextRing 展示 DCP 压缩反馈。 */
export function computeChatCompactionStats(
  items: readonly ChatItem[],
  currentUsedTokens?: number,
): ContextRingCompactionStats | undefined {
  const completed = items.filter(
    (item): item is Extract<ChatItem, { kind: 'compaction' }> =>
      item.kind === 'compaction' && item.phase === 'completed',
  )
  if (completed.length === 0) return undefined
  let savedTokens = 0
  if (currentUsedTokens !== undefined) {
    const latestWithPre = [...completed].reverse().find(item => item.preTokens !== undefined)
    if (latestWithPre?.preTokens !== undefined && latestWithPre.preTokens > currentUsedTokens) {
      savedTokens = latestWithPre.preTokens - currentUsedTokens
    }
  }
  return {
    compressedSpans: completed.length,
    ...(savedTokens > 0 ? { savedTokens } : {}),
  }
}
