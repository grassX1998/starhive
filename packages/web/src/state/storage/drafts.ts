import { isRecord, storage } from './raw'

export const CHAT_DRAFTS_KEY = 'starhive.chat.drafts'
export const FORWARD_DRAFT_SEPARATOR = '\n\n---\n\n'

/** 为 Scenario / Starhive Bot 生成按 botId 隔离的输入框草稿键，避免同宿主多 Bot 串草稿。 */
export function botDraftKey(botId: string): string {
  return `bot:${botId}`
}

/**
 * 将转发内容安全合并到目标草稿：
 * - 目标草稿为空时直接预填；
 * - 目标草稿已有未发送内容时追加至末尾（以 `---` 分隔），绝不静默覆盖。
 */
export function mergeForwardDraft(
  existingDraft: string,
  incomingText: string,
): { nextDraft: string; appended: boolean } {
  const incoming = incomingText.trim()
  if (incoming === '') {
    return { nextDraft: existingDraft, appended: false }
  }
  if (existingDraft.trim() === '') {
    return { nextDraft: incoming, appended: false }
  }
  return {
    nextDraft: `${existingDraft.trimEnd()}${FORWARD_DRAFT_SEPARATOR}${incoming}`,
    appended: true,
  }
}

const MAX_CHAT_DRAFTS = 50
const MAX_CHAT_DRAFT_CHARS = 65_536

interface StoredChatDraft {
  text: string
  updatedAt: number
}

function readChatDraftMap(): Record<string, StoredChatDraft> {
  const raw = storage('local')?.getItem(CHAT_DRAFTS_KEY)
  if (raw === null || raw === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    const result: Record<string, StoredChatDraft> = {}
    for (const [key, entry] of Object.entries(parsed)) {
      if (key === '' || !isRecord(entry) || typeof entry.text !== 'string') continue
      const updatedAt =
        typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : 0
      result[key] = { text: entry.text.slice(0, MAX_CHAT_DRAFT_CHARS), updatedAt }
    }
    return result
  } catch {
    return {}
  }
}

/** 读取指定对话的未发送草稿；存储不可用或无草稿时返回空字符串。 */
export function readChatDraft(draftKey: string): string {
  if (draftKey === '') return ''
  return readChatDraftMap()[draftKey]?.text ?? ''
}

/** 保存或清空指定对话的草稿（按最近更新时间 LRU 上限 50 条）。 */
export function writeChatDraft(draftKey: string, text: string): void {
  if (draftKey === '') return
  const store = storage('local')
  if (store === undefined) return
  try {
    const map = readChatDraftMap()
    if (text === '') {
      if (!(draftKey in map)) return
      delete map[draftKey]
    } else {
      delete map[draftKey]
      map[draftKey] = {
        text: text.slice(0, MAX_CHAT_DRAFT_CHARS),
        updatedAt: Date.now(),
      }
      const keys = Object.keys(map)
      if (keys.length > MAX_CHAT_DRAFTS) {
        const sorted = keys.sort((left, right) => (map[left]?.updatedAt ?? 0) - (map[right]?.updatedAt ?? 0))
        for (const stale of sorted.slice(0, sorted.length - MAX_CHAT_DRAFTS)) delete map[stale]
      }
    }
    if (Object.keys(map).length === 0) store.removeItem(CHAT_DRAFTS_KEY)
    else store.setItem(CHAT_DRAFTS_KEY, JSON.stringify(map))
  } catch {
    // 隐私模式或配额满时静默降级，不阻断输入。
  }
}
