import { open, readFile } from 'node:fs/promises'

import type { ChatEngine, ChatMessage, ChatMessageAction } from '@starhive/protocol'

import { chatPaths, ensureChatDir } from './paths.js'

export const ANCHOR_GENERATION_MARKER_ID = '__gen__'

export interface ChatAnchorEntry {
  /** 对应 ChatMessage.id（如 m12）；代际推进标记行使用 `__gen__`。 */
  id: string
  nativeSession: string
  generation: number
  claude?: { userUuid: string; prevUuid?: string }
  opencode?: { messageId: string }
  codex?: { turnId: string }
}

export async function appendChatAnchor(
  root: string,
  chatId: string,
  entry: ChatAnchorEntry,
): Promise<void> {
  const paths = await ensureChatDir(root, chatId)
  const handle = await open(paths.anchorsPath, 'a', 0o600)
  try {
    await handle.write(`${JSON.stringify(entry)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function appendChatAnchors(
  root: string,
  chatId: string,
  entries: readonly ChatAnchorEntry[],
): Promise<void> {
  if (entries.length === 0) return
  const paths = await ensureChatDir(root, chatId)
  const handle = await open(paths.anchorsPath, 'a', 0o600)
  try {
    for (const entry of entries) {
      await handle.write(`${JSON.stringify(entry)}\n`)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function parseAnchorLine(line: string): ChatAnchorEntry | null {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (
    typeof record.id !== 'string' ||
    record.id.length === 0 ||
    typeof record.nativeSession !== 'string' ||
    typeof record.generation !== 'number' ||
    !Number.isSafeInteger(record.generation) ||
    record.generation < 0
  ) {
    return null
  }
  const entry: ChatAnchorEntry = {
    id: record.id,
    nativeSession: record.nativeSession,
    generation: record.generation,
  }
  if (
    typeof record.claude === 'object' &&
    record.claude !== null &&
    !Array.isArray(record.claude)
  ) {
    const claude = record.claude as Record<string, unknown>
    if (typeof claude.userUuid === 'string' && claude.userUuid.length > 0) {
      entry.claude = {
        userUuid: claude.userUuid,
        ...(typeof claude.prevUuid === 'string' && claude.prevUuid.length > 0
          ? { prevUuid: claude.prevUuid }
          : {}),
      }
    }
  }
  if (
    typeof record.opencode === 'object' &&
    record.opencode !== null &&
    !Array.isArray(record.opencode)
  ) {
    const opencode = record.opencode as Record<string, unknown>
    if (typeof opencode.messageId === 'string' && opencode.messageId.length > 0) {
      entry.opencode = { messageId: opencode.messageId }
    }
  }
  if (
    typeof record.codex === 'object' &&
    record.codex !== null &&
    !Array.isArray(record.codex)
  ) {
    const codex = record.codex as Record<string, unknown>
    if (typeof codex.turnId === 'string' && codex.turnId.length > 0) {
      entry.codex = { turnId: codex.turnId }
    }
  }
  return entry
}

export async function readChatAnchors(
  root: string,
  chatId: string,
): Promise<{ anchors: Map<string, ChatAnchorEntry>; generation: number }> {
  let text: string
  try {
    text = await readFile(chatPaths(root, chatId).anchorsPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { anchors: new Map(), generation: 0 }
    }
    throw error
  }
  const anchors = new Map<string, ChatAnchorEntry>()
  let generation = 0
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    const entry = parseAnchorLine(line)
    if (entry === null) continue
    generation = Math.max(generation, entry.generation)
    if (entry.id !== ANCHOR_GENERATION_MARKER_ID) {
      anchors.set(entry.id, entry)
    }
  }
  return { anchors, generation }
}

/**
 * 按 V2/V9 规则计算一条消息此刻可执行的破坏性动作。
 */
export function computeMessageActions(
  message: ChatMessage,
  anchor: ChatAnchorEntry | undefined,
  context: {
    engine: ChatEngine
    nativeSession: string | undefined
    generation: number
    features: ReadonlySet<string>
  },
): ChatMessageAction[] | undefined {
  if (message.role !== 'user' || message.id === undefined || anchor === undefined) return undefined
  if (
    context.nativeSession === undefined ||
    context.nativeSession.length === 0 ||
    anchor.nativeSession !== context.nativeSession ||
    anchor.generation !== context.generation
  ) {
    return undefined
  }
  const actions: ChatMessageAction[] = []
  if (context.engine === 'claude') {
    const claude = anchor.claude
    if (claude === undefined || claude.userUuid.length === 0) return undefined
    const hasPrev = claude.prevUuid !== undefined && claude.prevUuid.length > 0
    const canFork = hasPrev && context.features.has('fork')
    const canRewind = context.features.has('rewindFiles')
    if (canFork) actions.push('fork')
    if (canRewind) actions.push('rewindFiles')
    if (canFork && canRewind) actions.push('forkAndRewind')
  } else if (context.engine === 'opencode') {
    const opencode = anchor.opencode
    if (opencode === undefined || opencode.messageId.length === 0) return undefined
    if (context.features.has('fork')) actions.push('fork')
    if (context.features.has('revert')) actions.push('revert')
  } else if (context.engine === 'codex') {
    const codex = anchor.codex
    if (codex === undefined || codex.turnId.length === 0) return undefined
    if (context.features.has('fork')) actions.push('fork')
  }
  return actions.length > 0 ? actions : undefined
}
