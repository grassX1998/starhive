import type {
  ChatAttachment,
  ChatCatalogResponse,
  ChatEngine,
  ChatMention,
  ChatMode,
  ChatSendDelivery,
  ChatSendV3Input,
} from '@starhive/protocol'

import { CHAT_MODE_DESCRIPTIONS, CHAT_MODE_LABELS, CHAT_UI } from '../../copy'
import { isMac } from '../../hooks/useHotkeys'

export type CatalogModelItem = NonNullable<ChatCatalogResponse['models']>[number]

export interface GroupedModelOption {
  key: string
  /** 展示给用户的纯模型名（不含尾部 `(High)` 等力度后缀）。 */
  label: string
  /** 组内默认选中的模型 id（无分组时就是原始 model.id）。 */
  defaultModelId: string
  note?: string
  contextWindow?: number
  thinking?: boolean
  efforts?: readonly string[]
  variants?: readonly string[]
  /** 模型分类标记（如 `orchestrator` 双模型编排分组）。 */
  category?: 'orchestrator'
  /** 当模型目录把同一模型的不同 effort 拆成多条 `(Low)/(Medium)/(High)/(XHigh)` 时，按规范化 effort 键映射到真实 modelId。 */
  effortModelIds?: Record<string, string>
  /** 从低到高排序的分组 effort 列表。 */
  groupedEfforts?: readonly string[]
  modelIds: readonly string[]
}

/** 判定是否为 agy Orchestrator 双模型编排 ID（`gemini-pro-orchestrator*`）。 */
export function isOrchestratorModelId(modelId: string | undefined): boolean {
  return typeof modelId === 'string' && modelId.trim().toLowerCase().startsWith('gemini-pro-orchestrator')
}

const EFFORT_SUFFIX_RE = /^(.*?)\s*\((minimal|low|medium|high|xhigh|extra\s*high|max)\)$/i

const EFFORT_ORDER: Record<string, number> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
}

export const GROUPED_EFFORT_LABEL: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

function normalizeEffortKey(raw: string): string {
  const lower = raw.trim().toLowerCase().replace(/\s+/g, '')
  if (lower === 'extrahigh') return 'xhigh'
  return lower
}

export function parseModelEffortLabel(label: string): { base: string; effort: string } | null {
  const match = EFFORT_SUFFIX_RE.exec(label.trim())
  if (match === null) return null
  const base = match[1]?.trim() ?? ''
  const rawEffort = match[2] ?? ''
  if (base === '' || rawEffort === '') return null
  return { base, effort: normalizeEffortKey(rawEffort) }
}

/**
 * 将后端平铺的 `Model Name (Low/Medium/High/XHigh)` 条目按纯模型名聚合，
 * 使「模型」与「Effort」可以独立选择；普通模型条目原样透传。
 */
export function groupModelCatalog(models: readonly CatalogModelItem[]): {
  groups: GroupedModelOption[]
  byModelId: Map<string, { group: GroupedModelOption; effort?: string }>
} {
  const groups: GroupedModelOption[] = []
  const byBase = new Map<string, GroupedModelOption>()
  const byModelId = new Map<string, { group: GroupedModelOption; effort?: string }>()

  for (const model of models) {
    const display = model.label ?? model.id
    const orchestrator = isOrchestratorModelId(model.id)
    if (orchestrator) {
      const note =
        model.note !== undefined && model.note.trim() !== ''
          ? model.note
          : CHAT_UI.modelOrchestratorNote
      const single: GroupedModelOption = {
        key: model.id,
        label: display,
        defaultModelId: model.id,
        category: 'orchestrator',
        note,
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
        modelIds: [model.id],
      }
      groups.push(single)
      byModelId.set(model.id, { group: single })
      continue
    }
    const parsed = parseModelEffortLabel(display)
    if (parsed !== null && (model.efforts?.length ?? 0) === 0) {
      let group = byBase.get(parsed.base)
      if (group === undefined) {
        group = {
          key: `group:${parsed.base}`,
          label: parsed.base,
          defaultModelId: model.id,
          ...(model.note === undefined ? {} : { note: model.note }),
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
          effortModelIds: { [parsed.effort]: model.id },
          groupedEfforts: [parsed.effort],
          modelIds: [model.id],
        }
        byBase.set(parsed.base, group)
        groups.push(group)
      } else {
        const effortMap = group.effortModelIds!
        if (effortMap[parsed.effort] === undefined) {
          effortMap[parsed.effort] = model.id
          group.groupedEfforts = Object.keys(effortMap).sort(
            (a, b) => (EFFORT_ORDER[a] ?? 99) - (EFFORT_ORDER[b] ?? 99),
          )
        }
        group.modelIds = [...group.modelIds, model.id]
        if (group.note === undefined && model.note !== undefined) group.note = model.note
        if (group.contextWindow === undefined && model.contextWindow !== undefined) {
          group.contextWindow = model.contextWindow
        }
      }
      byModelId.set(model.id, { group, effort: parsed.effort })
      continue
    }

    const single: GroupedModelOption = {
      key: model.id,
      label: display,
      defaultModelId: model.id,
      ...(model.note === undefined ? {} : { note: model.note }),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
      ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
      modelIds: [model.id],
    }
    groups.push(single)
    byModelId.set(model.id, { group: single })
  }

  return { groups, byModelId }
}

/** 切换到目标模型组时，尽量保留当前 effort；否则优先 medium → high → 默认条目。 */
export function resolveGroupedModelId(
  group: GroupedModelOption,
  preferredEffort: string | undefined,
): string {
  const map = group.effortModelIds
  if (map === undefined) return group.defaultModelId
  if (preferredEffort !== undefined && map[preferredEffort] !== undefined) {
    return map[preferredEffort]
  }
  if (map.medium !== undefined) return map.medium
  if (map.high !== undefined) return map.high
  const firstKey = group.groupedEfforts?.[0]
  return firstKey !== undefined && map[firstKey] !== undefined ? map[firstKey] : group.defaultModelId
}

export interface ComposerModeOption {
  value: ChatMode
  label: string
  description?: string
}

export interface ComposerSendOptions {
  delivery?: ChatSendDelivery
  /** 排队条与本地回显用的预览文本。 */
  displayText: string
  mentions?: readonly ChatMention[]
}

export type ComposerPop = 'slash' | 'mention' | 'mode' | 'model' | 'effort' | 'account' | 'send' | null

export const EFFORT_LABEL: Record<string, string> = {
  minimal: '极低',
  low: CHAT_UI.effortLow,
  medium: CHAT_UI.effortMedium,
  high: CHAT_UI.effortHigh,
  xhigh: '极高',
  max: CHAT_UI.effortMax,
}

/** 运行中切换权限模式即时生效的引擎（Antigravity 的 session/set_mode、DSH 适配层权限拦截）。 */
export const IMMEDIATE_MODE_ENGINES: ReadonlySet<ChatEngine> = new Set<ChatEngine>([
  'agy',
  'dsh',
])

export const MOD = isMac() ? '⌘' : 'Ctrl+'

export function attachmentLabel(attachment: ChatAttachment): string {
  const name = attachment.path.split('/').pop() ?? attachment.path
  if (attachment.kind === 'selection' && attachment.startLine !== undefined) {
    return CHAT_UI.selectionAttachment(name, attachment.startLine, attachment.endLine ?? attachment.startLine)
  }
  return CHAT_UI.fileAttachment(name)
}

export function modeOptions(engine: ChatEngine, modes: readonly ChatMode[]): ComposerModeOption[] {
  const labels = CHAT_MODE_LABELS[engine] ?? {}
  const descriptions = CHAT_MODE_DESCRIPTIONS[engine] ?? {}
  return modes.map(value => {
    const description = descriptions[value]
    return {
      value,
      label: labels[value] ?? value,
      ...(description === undefined ? {} : { description }),
    }
  })
}

export function fuzzy(text: string, query: string): boolean {
  if (query === '') return true
  const target = text.toLowerCase()
  const needle = query.toLowerCase()
  if (target.includes(needle)) return true
  let index = 0
  for (const char of target) {
    if (char === needle[index]) index += 1
    if (index === needle.length) return true
  }
  return index === needle.length
}

/** UUID 用于 v3 消息关联；环境不支持时退回随机字符串。 */
export function newClientMessageId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  return `cm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** 把输入文本解析成 v3 input；`/` 与 `!` 只在确实匹配目录/命令模式时才类型化。 */
export function buildInput(
  text: string,
  shell: boolean,
  commands: readonly { name: string }[],
  mentions: readonly ChatMention[],
): ChatSendV3Input | null {
  if (shell) {
    return text === '' ? null : { kind: 'shell', command: text }
  }
  if (text.startsWith('/')) {
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text)
    const name = match?.[1]
    if (name !== undefined && commands.some(command => command.name === name)) {
      const args = match?.[2]?.trim()
      return args === undefined || args === '' ? { kind: 'command', name } : { kind: 'command', name, args }
    }
  }
  return {
    kind: 'prompt',
    text,
    ...(mentions.length === 0 ? {} : { mentions: [...mentions] }),
  }
}
