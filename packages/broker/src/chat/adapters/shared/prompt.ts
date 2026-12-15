import { readFile } from 'node:fs/promises'

import type { ChatAttachment } from '@starhive/protocol'

import type { EngineRuntime } from '../../contracts.js'

export type ImageBlockFormat = 'anthropic' | 'acp'

/**
 * 读取图片附件为指定引擎协议的 base64 image 内容块（host 层已校验路径与 MIME）。
 * - `'anthropic'`：Claude stream-json `{ type: 'image', source: { type: 'base64', media_type, data } }`
 * - `'acp'`：Agy ACP `{ type: 'image', mimeType, data }`
 */
export async function readImageBlocks(
  attachments: readonly ChatAttachment[],
  format: ImageBlockFormat,
): Promise<unknown[]> {
  const blocks: unknown[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || attachment.mimeType === undefined) continue
    const data = (await readFile(attachment.path)).toString('base64')
    if (format === 'anthropic') {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: attachment.mimeType, data },
      })
    } else {
      blocks.push({ type: 'image', mimeType: attachment.mimeType, data })
    }
  }
  return blocks
}

function formatLineRangeLabel(attachment: ChatAttachment): string {
  const { startLine, endLine } = attachment
  if (startLine === undefined) return ''
  if (endLine !== undefined && endLine !== startLine) return `（第 ${startLine}-${endLine} 行）`
  return `（第 ${startLine} 行）`
}

/** Claude 风格：将非图片附件以 `[附加选区/文件：…]` 前置拼接到用户正文之前。 */
export function composeUserText(text: string, allAttachments: readonly ChatAttachment[]): string {
  const attachments = allAttachments.filter(attachment => attachment.kind !== 'image')
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const label = attachment.kind === 'selection' ? '选区' : '文件'
    const lines = formatLineRangeLabel(attachment)
    const header = `[附加${label}：${attachment.path}${lines}]`
    if (attachment.text === undefined || attachment.text.length === 0) return header
    return `${header}\n\`\`\`\n${attachment.text}\n\`\`\``
  })
  return `${blocks.join('\n\n')}\n\n${text}`
}

/**
 * 将非图片附件追加到用户正文之后：
 * - `'opencode'`：`\n\n--- 附件：<path>（第 a-b 行） ---\n<body>`
 * - `'agy'`：`\n\n附加的上下文：\n- <path>:<start>-<end>\n\`\`\`\n<body>\n\`\`\``（正文在前以保留首字符转义规则）
 */
export function formatPrompt(
  text: string,
  attachments: readonly ChatAttachment[],
  style: 'opencode' | 'agy' = 'opencode',
): string {
  if (attachments.length === 0) return text
  if (style === 'agy') {
    const blocks = attachments.map(attachment => {
      const location =
        attachment.kind === 'selection' && attachment.startLine !== undefined
          ? `${attachment.path}:${attachment.startLine}${attachment.endLine !== undefined ? `-${attachment.endLine}` : ''}`
          : attachment.path
      if (attachment.text !== undefined && attachment.text.length > 0) {
        return `- ${location}\n\`\`\`\n${attachment.text}\n\`\`\``
      }
      return `- ${location}`
    })
    return `${text}\n\n附加的上下文：\n${blocks.join('\n')}`
  }
  const parts = [text]
  for (const attachment of attachments) {
    const range =
      attachment.startLine !== undefined
        ? `（第 ${attachment.startLine}-${attachment.endLine ?? attachment.startLine} 行）`
        : ''
    const body =
      attachment.text !== undefined && attachment.text.length > 0
        ? attachment.text
        : '（内容未随消息提供，请读取该文件）'
    parts.push(`\n\n--- 附件：${attachment.path}${range} ---\n${body}`)
  }
  return parts.join('')
}

/** 仅在 Task Worktree PR 交付模式下返回待注入的 taskDeliveryBrief。 */
export function resolveTaskDeliveryBrief(
  runtime: Pick<EngineRuntime, 'env' | 'taskDeliveryBrief'>,
): string | undefined {
  if (
    runtime.env.STARHIVE_TASK_MODE !== '1' ||
    runtime.env.STARHIVE_TASK_DELIVERY_MODE === 'none' ||
    runtime.env.STARHIVE_TASK_DELIVERY_MODE === 'local-merge' ||
    runtime.env.STARHIVE_TASK_SCM_BOUND === '0'
  ) {
    return undefined
  }
  const brief = runtime.taskDeliveryBrief
  return brief !== undefined && brief.length > 0 ? brief : undefined
}

/** 仅在托管项目 Task / Subtask 模式下按需返回只读项目 Layer 0 记忆索引块（≤ 1KB，字节稳定）。 */
export function resolveTaskProjectMemoryBrief(
  runtime: Pick<EngineRuntime, 'env' | 'taskProjectMemoryIndex'>,
): string | undefined {
  if (runtime.env.STARHIVE_TASK_MODE !== '1') return undefined
  const idx = runtime.taskProjectMemoryIndex?.trim()
  if (idx === undefined || idx.length === 0) return undefined
  return `## 项目长期记忆索引（只读参考）\n${idx}`
}

/** 合并 Task 会话条件注入块（交付引导 + 项目只读记忆索引）；无内容时返回 undefined。 */
export function resolveTaskAppendPrompt(
  runtime: Pick<EngineRuntime, 'env' | 'taskDeliveryBrief' | 'taskProjectMemoryIndex'>,
): string | undefined {
  const parts: string[] = []
  const delivery = resolveTaskDeliveryBrief(runtime)
  if (delivery !== undefined) parts.push(delivery)
  const memory = resolveTaskProjectMemoryBrief(runtime)
  if (memory !== undefined) parts.push(memory)
  return parts.length > 0 ? parts.join('\n\n') : undefined
}
