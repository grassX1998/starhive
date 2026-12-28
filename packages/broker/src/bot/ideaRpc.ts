import { homedir } from 'node:os'

import {
  BOT_IDEA_MAX_IMAGES,
  BOT_IDEA_NOTES_MAX_CHARS,
  BOT_IDEA_TITLE_MAX_CHARS,
  botIdeasDeletePayloadSchema,
  botIdeasPromoteToTaskPayloadSchema,
  botIdeasUpsertPayloadSchema,
  type BotDefinition,
  type BotIdeaItem,
  type BotIdeasDeleteResponse,
  type BotIdeasListResponse,
  type BotIdeasPromoteToTaskResponse,
  type BotIdeasUpsertResponse,
  type BotRpcAction,
  type ChatAttachment,
  type HostAgentSendResponse,
} from '@starhive/protocol'

import { prepareImageAttachments, resolveImagePath } from '../chat/images.js'
import type { HostSendQueueInput } from '../hostAgent/queueOrchestrator.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { BotIdeaStore } from './ideaStore.js'

export interface BotIdeaRpcRuntime {
  sendUserMessageWithDelivery: (
    scope: typeof DEVICE_HOST_SCOPE,
    input: HostSendQueueInput,
  ) => Promise<HostAgentSendResponse>
}

export interface BotIdeaRpcDeps {
  store: BotIdeaStore
  getRuntime: (botId: string) => BotIdeaRpcRuntime
  touchInteraction?: (botId: string) => void
  homeDir?: string
}

const PRIORITY_LABELS: Record<BotIdeaItem['priority'], string> = {
  p0: 'P0（高优）',
  p1: 'P1（常规）',
  p2: 'P2（备选）',
}

interface IdeaZodIssue {
  readonly code: string
  readonly path: readonly PropertyKey[]
  readonly message: string
}

interface IdeaZodError {
  readonly issues: readonly IdeaZodIssue[]
}

interface IdeaSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: IdeaZodError }
}

function formatIdeaZodError(error: IdeaZodError): string {
  const first = error.issues[0]
  if (first === undefined) return 'Idea 请求参数无效，请检查后重试'
  const field = first.path[0]
  if (field === 'title') {
    if (first.code === 'too_big') {
      return `Idea 内容最多支持 ${BOT_IDEA_TITLE_MAX_CHARS.toLocaleString('en-US')} 字，请精简后重试`
    }
    if (first.code === 'too_small' || first.code === 'custom' || first.code === 'invalid_type') {
      return 'Idea 内容不能为空'
    }
  }
  if (field === 'notes' && first.code === 'too_big') {
    return `备注最多支持 ${BOT_IDEA_NOTES_MAX_CHARS.toLocaleString('en-US')} 字，请精简后重试`
  }
  if (field === 'images' && first.code === 'too_big') {
    return `单条 Idea 最多支持 ${BOT_IDEA_MAX_IMAGES} 张图片，请删减后重试`
  }
  const pathText = first.path.length > 0 ? first.path.map(String).join('.') : ''
  const cleanMsg = first.message.replace(/\s+/g, ' ').trim()
  return pathText.length > 0
    ? `请求参数字段「${pathText}」无效：${cleanMsg}`
    : `Idea 请求参数无效：${cleanMsg}`
}

function parseIdeaPayload<T>(schema: IdeaSchema<T>, payload: Record<string, unknown>): T {
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    throw new BrokerRequestError('BAD_REQUEST', formatIdeaZodError(parsed.error))
  }
  return parsed.data
}

function appendPromptField(lines: string[], label: string, raw: string): void {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (normalized.includes('\n')) {
    lines.push(`- **${label}**：`)
    for (const line of normalized.split('\n')) {
      lines.push(line.length > 0 ? `  > ${line}` : '  >')
    }
  } else {
    lines.push(`- **${label}**：${normalized}`)
  }
}

export interface PromoteIdeaPromptImageContext {
  availableImagePaths?: readonly string[]
  missingImagePaths?: readonly string[]
}

/** 构造一步直发转调研的结构化用户指令（严格以 origin='user' 发送唤醒 Bot）。 */
export function buildPromoteIdeaPrompt(
  idea: BotIdeaItem,
  imageCtx?: PromoteIdeaPromptImageContext,
): string {
  const lines: string[] = [
    `请将以下 Idea List 条目转为只读调研 Task（\`taskIntent: "explore"\`）：`,
    `- **ideaId**：\`${idea.id}\``,
  ]
  appendPromptField(lines, '标题', idea.title)
  lines.push(`- **优先级**：${PRIORITY_LABELS[idea.priority]}`)
  if (idea.notes !== undefined && idea.notes.trim().length > 0) {
    appendPromptField(lines, '备注 / 关注点', idea.notes)
  }
  const availableImagePaths =
    imageCtx?.availableImagePaths ?? (idea.images?.map(img => img.path) ?? [])
  const missingImagePaths = imageCtx?.missingImagePaths ?? []
  if (availableImagePaths.length > 0) {
    lines.push(
      `- **附图（共 ${availableImagePaths.length} 张，已随本条消息多模态附带，宿主机绝对路径如下）**：`,
    )
    for (const imgPath of availableImagePaths) {
      lines.push(`  - \`${imgPath}\``)
    }
  }
  if (missingImagePaths.length > 0) {
    lines.push(`- **缺失附图（缓存文件已不存在，已自动跳过，不阻断调研）**：`)
    for (const imgPath of missingImagePaths) {
      lines.push(`  - \`${imgPath}\``)
    }
  }
  const imageInstruction =
    availableImagePaths.length > 0
      ? '请结合你直接看到的截图视觉内容提炼关键信息写入子 Task 的 `prompt`，同时把上述本机图片绝对路径附在 `prompt` 中供子 Task 引擎按需直读原图复核。'
      : ''
  if (idea.projectPath !== undefined && idea.projectPath.trim().length > 0) {
    lines.push(`- **目标项目**：\`${idea.projectPath}\`${idea.deviceId ? `（设备 \`${idea.deviceId}\`）` : ''}`)
    lines.push(
      `请直接调用 \`create_task\`，务必传入 \`taskIntent: "explore"\`、\`projectPath: "${idea.projectPath}"\`${
        idea.deviceId ? `、\`deviceId: "${idea.deviceId}"\`` : ''
      }、\`ideaId: "${idea.id}"\`、清晰标题与自包含的只读调研 prompt（不要修改业务代码，聚焦现状核查、可行性与方案建议）。${imageInstruction}`,
    )
  } else {
    lines.push(`- **目标项目**：未指定（请结合当前托管项目列表自动匹配最相关项目）`)
    lines.push(
      `请先结合标题与备注从你的托管项目列表中自动匹配最相关项目，并直接调用 \`create_task\`（务必传入 \`taskIntent: "explore"\` 与 \`ideaId: "${idea.id}"\`）；若确实存在多个候选项目难以判断，请直接在对话中向我追问确认项目，并在我确认后仍携带 \`ideaId: "${idea.id}"\` 调用 \`create_task\` 完成回填。${imageInstruction}`,
    )
  }
  return lines.join('\n')
}

export class BotIdeaRpcHandler {
  constructor(private readonly deps: BotIdeaRpcDeps) {}

  async dispatch(
    bot: BotDefinition,
    action: BotRpcAction,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    switch (action) {
      case 'ideas.list': {
        const res: BotIdeasListResponse = this.deps.store.list(bot.id)
        return res
      }
      case 'ideas.upsert': {
        const parsed = parseIdeaPayload(botIdeasUpsertPayloadSchema, payload)
        const res: BotIdeasUpsertResponse = await this.deps.store.upsert(bot.id, parsed)
        return res
      }
      case 'ideas.delete': {
        const parsed = parseIdeaPayload(botIdeasDeletePayloadSchema, payload)
        const res: BotIdeasDeleteResponse = await this.deps.store.delete(bot.id, parsed.ideaId)
        return res
      }
      case 'ideas.promoteToTask': {
        return this.promoteToTask(bot, payload)
      }
      default:
        throw new BrokerRequestError('BAD_REQUEST', `unsupported ideas action: ${action}`)
    }
  }

  private async resolvePromoteImages(idea: BotIdeaItem): Promise<{
    attachments: ChatAttachment[]
    availableImagePaths: string[]
    missingImagePaths: string[]
  }> {
    const rawImages = idea.images ?? []
    if (rawImages.length === 0) {
      return { attachments: [], availableImagePaths: [], missingImagePaths: [] }
    }
    const home = this.deps.homeDir ?? homedir()
    const attachments: ChatAttachment[] = []
    const availableImagePaths: string[] = []
    const missingImagePaths: string[] = []

    for (const img of rawImages) {
      let resolvedPath = img.path
      try {
        resolvedPath = resolveImagePath(img.path, home)
        const [prepared] = await prepareImageAttachments(
          [{ kind: 'image', path: resolvedPath, mimeType: img.mimeType }],
          home,
        )
        if (prepared !== undefined) {
          attachments.push(prepared)
          availableImagePaths.push(prepared.path)
        }
      } catch {
        missingImagePaths.push(resolvedPath)
      }
    }
    return { attachments, availableImagePaths, missingImagePaths }
  }

  private async promoteToTask(
    bot: BotDefinition,
    payload: Record<string, unknown>,
  ): Promise<BotIdeasPromoteToTaskResponse> {
    const parsed = parseIdeaPayload(botIdeasPromoteToTaskPayloadSchema, payload)
    const begun = await this.deps.store.beginPromote(bot.id, parsed.ideaId)
    if (begun.outcome === 'already_linked') {
      return { idea: begun.idea, accepted: false, alreadyLinked: true }
    }
    if (begun.outcome === 'already_promoting') {
      return { idea: begun.idea, accepted: false, alreadyPromoting: true }
    }

    const { attachments, availableImagePaths, missingImagePaths } = await this.resolvePromoteImages(
      begun.idea,
    )
    const prompt = buildPromoteIdeaPrompt(begun.idea, {
      availableImagePaths,
      missingImagePaths,
    })
    try {
      const runtime = this.deps.getRuntime(bot.id)
      const sent = await runtime.sendUserMessageWithDelivery(DEVICE_HOST_SCOPE, {
        text: prompt,
        delivery: 'queue',
        ...(attachments.length > 0 ? { attachments } : {}),
      })
      this.deps.touchInteraction?.(bot.id)
      return {
        idea: begun.idea,
        accepted: true,
        ...(sent.acceptedSeq !== undefined ? { seq: sent.acceptedSeq } : {}),
        ...(sent.outcome !== undefined ? { outcome: sent.outcome } : {}),
      }
    } catch (error) {
      await this.deps.store
        .rollbackPromote(bot.id, begun.idea.id, begun.idea.promotingAt)
        .catch(() => undefined)
      throw error
    }
  }
}
