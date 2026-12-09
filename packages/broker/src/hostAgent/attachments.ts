import { readFile } from 'node:fs/promises'

import {
  MAX_CHAT_IMAGES_PER_MESSAGE,
  type ChatAttachment,
  type ChatImageMimeType,
  type HostAgentStateBoard,
  type HostAgentTranscriptEntry,
  type HostProposal,
} from '@starhive/protocol'

import { prepareImageAttachments } from '../chat/images.js'
import type { LlmImageBlock } from './types.js'

function compactLine(text: string, maxLen = 140): string {
  const oneLine = text
    .replace(/[*`#_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`
}

/** 为侧栏 Host 队列生成一行高信息密度预览（待拍板 > 待确认回复 > 待审提案 > 最新错误/助手回复）。 */
export function buildHostPreviewText(
  board: HostAgentStateBoard,
  pendingProposals: readonly HostProposal[],
  tailEntry: HostAgentTranscriptEntry | undefined,
): string | undefined {
  const decision = board.pendingDecisions[0]
  if (decision !== undefined) {
    const prefix = decision.kind === 'approval' ? '待审批' : '待回答'
    const detail = decision.command ?? decision.target ?? decision.summary
    return compactLine(`${prefix}（${decision.taskTitle}）：${detail}`)
  }
  const conf = board.pendingTaskConfirmations?.find(c => c.state === 'pending')
  if (conf !== undefined) {
    return compactLine(`待确认（${conf.taskRef.title}）：${conf.summary}`)
  }
  const proposal = pendingProposals[0]
  if (proposal !== undefined) {
    return compactLine(`提案：${proposal.title}`)
  }
  if (tailEntry?.kind === 'error') {
    return compactLine(tailEntry.message)
  }
  if (tailEntry?.kind === 'assistant' && tailEntry.text.trim().length > 0) {
    return compactLine(tailEntry.text)
  }
  return undefined
}

/**
 * 校验 Host Agent 用户消息附件：当前仅接受常规图片附件，复用 chat/images 的路径展开、大小与文件头校验。
 */
export async function validateHostAttachments(
  attachments: readonly ChatAttachment[] | undefined,
): Promise<ChatAttachment[] | undefined> {
  if (attachments === undefined || attachments.length === 0) return undefined
  const images = attachments.filter(item => item.kind === 'image')
  if (images.length !== attachments.length) {
    throw new Error('Host Agent 当前仅支持图片附件')
  }
  if (images.length > MAX_CHAT_IMAGES_PER_MESSAGE) {
    throw new Error(`单条消息最多附带 ${MAX_CHAT_IMAGES_PER_MESSAGE} 张图片`)
  }
  return prepareImageAttachments(images)
}

/**
 * 读取图片附件为 LLM 可消费的 base64 块；读取失败的图片降级为文本提示，避免阻断本轮对话。
 */
export async function loadHostImageBlocks(
  attachments: readonly ChatAttachment[] | undefined,
): Promise<{ blocks: LlmImageBlock[]; missingNotes: string[] }> {
  if (attachments === undefined || attachments.length === 0) {
    return { blocks: [], missingNotes: [] }
  }
  const blocks: LlmImageBlock[] = []
  const missingNotes: string[] = []
  for (const item of attachments) {
    if (item.kind !== 'image') continue
    const mimeType: ChatImageMimeType = item.mimeType ?? 'image/png'
    try {
      const data = (await readFile(item.path)).toString('base64')
      blocks.push({ mimeType, base64Data: data })
    } catch {
      missingNotes.push(`[图片不可读：${item.path}]`)
    }
  }
  return { blocks, missingNotes }
}
