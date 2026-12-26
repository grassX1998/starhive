import {
  CHAT_ENGINE_MODES,
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  MANAGED_ENGINES,
  getAgentPlugin,
  type ChatEngine,
  type ChatMode,
  type DeviceSummary,
} from '@starhive/protocol'

import {
  CHILD_LIVE_REFRESH_MS,
  describeChildHistoryError,
  loadChildItems,
  readCachedStandardChat,
  writeCachedStandardChat,
} from '../../chatCore'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI, sessionKindAvailable } from '../../copy'
import type { ChatState } from '../../state/chatStore'

export { CHILD_LIVE_REFRESH_MS, describeChildHistoryError, loadChildItems }

/** 新建对话的托管引擎（由 starhive 安装，缺失时去「引擎版本」处理）。 */
export const MANAGED_CHAT_ENGINES: readonly ChatEngine[] = MANAGED_ENGINES
const LAST_ENGINE_KEY = 'starhive.chat.lastEngine'
const READ_SEQ_KEY_PREFIX = 'starhive.chat.readSeq.'

export function readCachedChatState(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  engine: ChatEngine,
): ChatState | undefined {
  return readCachedStandardChat(connection, deviceId, chatId, engine)
}

export function writeCachedChatState(connection: UiConnection | null, state: ChatState): void {
  writeCachedStandardChat(connection, state)
}

/**
 * 新建对话可列出的引擎：Antigravity（agy）排第一位，只在设备上报了 `engines.agy` 时出现（A4）；
 * 若传入设备启用的引擎集合，则过滤掉该设备上已停用的引擎。
 */
export function pickerEngines(
  device: DeviceSummary | undefined,
  enabledEngines?: ReadonlySet<ChatEngine>,
): readonly ChatEngine[] {
  const base: readonly ChatEngine[] =
    device?.engines?.agy === undefined ? MANAGED_CHAT_ENGINES : ['agy', ...MANAGED_CHAT_ENGINES]
  if (enabledEngines === undefined) return base
  return base.filter(engine => enabledEngines.has(engine))
}

const seenSeqListeners = new Set<() => void>()

function emitChatSeenSeqChanged(): void {
  for (const listener of seenSeqListeners) listener()
}

/** 订阅本地已读游标变更（点开对话或后台完成同步后即时驱动侧栏刷新）。 */
export function subscribeChatSeenSeq(listener: () => void): () => void {
  seenSeqListeners.add(listener)
  return () => {
    seenSeqListeners.delete(listener)
  }
}

/** 读取本地已读游标原始记录：`null` 表示尚未记录过基线，`>= 0` 表示已记录。 */
export function readChatSeenSeqRecord(chatId: string): number | null {
  try {
    const raw = window.localStorage.getItem(`${READ_SEQ_KEY_PREFIX}${chatId}`)
    if (raw === null) return null
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
  } catch {
    return null
  }
}

export function readChatSeenSeq(chatId: string): number {
  const record = readChatSeenSeqRecord(chatId)
  return record !== null && record > 0 ? record : 0
}

/** 首次发现某对话时静默写入基线游标，避免历史已完成任务在首次加载时全量误报未读。 */
export function seedChatSeenBaseline(chatId: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  try {
    if (readChatSeenSeqRecord(chatId) !== null) return
    window.localStorage.setItem(`${READ_SEQ_KEY_PREFIX}${chatId}`, String(Math.floor(seq)))
  } catch {
    // 忽略。
  }
}

export function writeChatSeenSeq(chatId: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  const normalized = Math.floor(seq)
  if (normalized <= 0) return
  try {
    const prev = readChatSeenSeqRecord(chatId)
    if (prev === null || normalized > prev) {
      window.localStorage.setItem(`${READ_SEQ_KEY_PREFIX}${chatId}`, String(normalized))
      emitChatSeenSeqChanged()
    }
  } catch {
    // 忽略。
  }
}

export type EngineState = 'ready' | 'installing' | 'failed' | 'missing'

export function engineState(device: DeviceSummary | undefined, engine: ChatEngine): EngineState {
  const status = device?.engines?.[engine]
  if (status !== undefined) {
    // 更新失败但设备已有可用版本时，原有版本不受影响，对话可正常使用。
    if (status.status === 'failed' && status.activeVersion !== undefined) return 'ready'
    return status.status
  }
  if (engine === 'agy' || engine === 'dsh' || engine === 'omo') return 'missing'
  return sessionKindAvailable(device, engine) ? 'ready' : 'missing'
}

export function engineStateHint(state: EngineState, engine: ChatEngine): string | undefined {
  if (state === 'ready') return undefined
  if (state === 'installing') return CHAT_UI.engineInstalling
  if (state === 'failed') return CHAT_UI.engineFailed
  return CHAT_UI.systemEngineMissingFor(getAgentPlugin(engine).lifecycle.binary)
}

export function readLastEngine(): ChatEngine {
  try {
    const value = window.localStorage.getItem(LAST_ENGINE_KEY)
    if (value !== null && (ENGINE_NAMES as readonly string[]).includes(value)) {
      return value as ChatEngine
    }
  } catch {
    // 隐私模式下 localStorage 可能不可用。
  }
  return DEFAULT_ENGINE
}

export function writeLastEngine(engine: ChatEngine): void {
  try {
    window.localStorage.setItem(LAST_ENGINE_KEY, engine)
  } catch {
    // 忽略。
  }
}

/** 供外部（编辑器引用）使用的会话模式集合；与 protocol 的引擎模式保持同一来源。 */
export function modesForEngine(engine: ChatEngine): readonly ChatMode[] {
  return CHAT_ENGINE_MODES[engine].modes
}
