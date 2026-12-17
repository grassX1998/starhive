import {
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
  type HostAgentSendResponse,
} from '@starhive/protocol'

import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { BotIdeaStore } from './ideaStore.js'

export interface BotIdeaRpcRuntime {
  sendUserMessage: (
    scope: typeof DEVICE_HOST_SCOPE,
    text: string,
  ) => Promise<HostAgentSendResponse>
}

export interface BotIdeaRpcDeps {
  store: BotIdeaStore
  getRuntime: (botId: string) => BotIdeaRpcRuntime
  touchInteraction?: (botId: string) => void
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

/** 构造一步直发转调研的结构化用户指令（严格以 origin='user' 发送唤醒 Bot）。 */
export function buildPromoteIdeaPrompt(idea: BotIdeaItem): string {
  const lines: string[] = [
    `请将以下 Idea List 条目转为只读调研 Task（\`taskIntent: "explore"\`）：`,
    `- **ideaId**：\`${idea.id}\``,
  ]
  appendPromptField(lines, '标题', idea.title)
  lines.push(`- **优先级**：${PRIORITY_LABELS[idea.priority]}`)
  if (idea.notes !== undefined && idea.notes.trim().length > 0) {
    appendPromptField(lines, '备注 / 关注点', idea.notes)
  }
  if (idea.projectPath !== undefined && idea.projectPath.trim().length > 0) {
    lines.push(`- **目标项目**：\`${idea.projectPath}\`${idea.deviceId ? `（设备 \`${idea.deviceId}\`）` : ''}`)
    lines.push(
      `请直接调用 \`create_task\`，务必传入 \`taskIntent: "explore"\`、\`projectPath: "${idea.projectPath}"\`${
        idea.deviceId ? `、\`deviceId: "${idea.deviceId}"\`` : ''
      }、\`ideaId: "${idea.id}"\`、清晰标题与自包含的只读调研 prompt（不要修改业务代码，聚焦现状核查、可行性与方案建议）。`,
    )
  } else {
    lines.push(`- **目标项目**：未指定（请结合当前领地/托管项目列表自动匹配最相关项目）`)
    lines.push(
      `请先结合标题与备注从你的托管项目列表中自动匹配最相关项目，并直接调用 \`create_task\`（务必传入 \`taskIntent: "explore"\` 与 \`ideaId: "${idea.id}"\`）；若确实存在多个候选项目难以判断，请直接在对话中向我追问确认项目，并在我确认后仍携带 \`ideaId: "${idea.id}"\` 调用 \`create_task\` 完成回填。`,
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

    const prompt = buildPromoteIdeaPrompt(begun.idea)
    try {
      const runtime = this.deps.getRuntime(bot.id)
      const sent = await runtime.sendUserMessage(DEVICE_HOST_SCOPE, prompt)
      this.deps.touchInteraction?.(bot.id)
      return {
        idea: begun.idea,
        accepted: true,
        ...(sent.acceptedSeq !== undefined ? { seq: sent.acceptedSeq } : {}),
      }
    } catch (error) {
      await this.deps.store
        .rollbackPromote(bot.id, begun.idea.id, begun.idea.promotingAt)
        .catch(() => undefined)
      throw error
    }
  }
}
