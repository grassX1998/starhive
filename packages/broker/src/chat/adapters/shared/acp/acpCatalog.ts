import type { ChatCatalogCommand, ChatCatalogModel } from '@starhive/protocol'

import { isRecord } from '../parse.js'

const ACP_PLACEHOLDER_MODEL_PATTERN = /^(?:none|unspecified|null|undefined)$/i
const ACP_EFFORT_SUFFIX_PATTERN = /^(.*)-(none|minimal|low|medium|high|xhigh|max)$/i
const ACP_NO_EFFORT_SUFFIX_MODEL_PATTERN =
  /(?:^|-)orchestrator(?:$|-)|-(?:none|minimal|low|medium|high|xhigh|max)$/i

export const ACP_EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

export type AcpEffortLevel = (typeof ACP_EFFORT_LEVELS)[number]

/** 规范化 ACP 模型标识：去除空白并过滤空串与 None/unspecified 等占位值。 */
export function normalizeAcpModelId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 || ACP_PLACEHOLDER_MODEL_PATTERN.test(trimmed)
    ? undefined
    : trimmed.slice(0, 200)
}

/** 将组合模型 ID 拆分为基础模型与思考强度（effort），如 `gemini-4-neon-high` → `{ baseModel: 'gemini-4-neon', effort: 'high' }`。 */
export function splitAcpModelEffort(modelId: string): {
  baseModel: string
  effort: AcpEffortLevel | undefined
} {
  const match = ACP_EFFORT_SUFFIX_PATTERN.exec(modelId.trim())
  if (match?.[1] !== undefined && match[1].length > 0 && match[2] !== undefined) {
    return {
      baseModel: match[1],
      effort: match[2].toLowerCase() as AcpEffortLevel,
    }
  }
  return { baseModel: modelId.trim(), effort: undefined }
}

export interface ParsedAcpModels {
  models: ChatCatalogModel[]
  currentModel: string | undefined
}

/**
 * 从 ACP `session/new` / `session/resume` 响应中提取模型列表与当前模型（零静态默认模型硬编码）。
 * 支持 `models.availableModels`（对象数组）与 `models.availableModelIds`（字符串数组）。
 */
export function parseAcpSessionModels(result: unknown): ParsedAcpModels {
  const record = isRecord(result) ? result : {}
  const rawModels = isRecord(record.models) ? record.models : {}
  const currentModel = normalizeAcpModelId(rawModels.currentModelId)
  const seen = new Set<string>()
  const models: ChatCatalogModel[] = []

  const pushModel = (id: string, label?: string): void => {
    if (seen.has(id) || models.length >= 256) return
    seen.add(id)
    models.push({
      id,
      ...(label !== undefined && label.length > 0 ? { label: label.slice(0, 200) } : {}),
      ...(currentModel !== undefined && id === currentModel ? { default: true } : {}),
    })
  }

  if (Array.isArray(rawModels.availableModels)) {
    for (const entry of rawModels.availableModels) {
      if (!isRecord(entry)) continue
      const id = normalizeAcpModelId(entry.modelId ?? entry.id)
      if (id === undefined) continue
      const label = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : undefined
      pushModel(id, label)
    }
  }

  if (Array.isArray(rawModels.availableModelIds)) {
    for (const rawId of rawModels.availableModelIds) {
      const id = normalizeAcpModelId(rawId)
      if (id !== undefined) pushModel(id)
    }
  }

  if (currentModel !== undefined && !seen.has(currentModel) && models.length < 256) {
    models.push({ id: currentModel, default: true })
  }
  return { models, currentModel }
}

/**
 * 探活失败/空目录缓存兜底（`preservePriorModels`）：
 * 当本次探活返回空模型列表且已有上次成功缓存的模型目录时，保留上次已发现的模型列表，
 * 避免网络抖动或冷启动刷新期清空对话栏模型选择器。
 */
export function preservePriorModels(
  next: ParsedAcpModels,
  prior: ParsedAcpModels | undefined,
): ParsedAcpModels & { preservedFromCache: boolean } {
  if (next.models.length > 0) {
    return {
      models: next.models.map(model => ({ ...model })),
      currentModel: next.currentModel,
      preservedFromCache: false,
    }
  }
  if (prior !== undefined && prior.models.length > 0) {
    return {
      models: prior.models.map(model => ({ ...model })),
      currentModel: next.currentModel ?? prior.currentModel,
      preservedFromCache: true,
    }
  }
  return {
    models: [],
    currentModel: next.currentModel,
    preservedFromCache: false,
  }
}

const priorModelCatalogCache = new Map<string, ParsedAcpModels>()

/** 读取并按 `preservePriorModels` 合并进程级 ACP 模型目录缓存；若本次非空则刷新缓存。 */
export function resolveCachedAcpModels(
  cacheKey: string,
  next: ParsedAcpModels,
): ParsedAcpModels & { preservedFromCache: boolean } {
  const prior = priorModelCatalogCache.get(cacheKey)
  const resolved = preservePriorModels(next, prior)
  if (next.models.length > 0) {
    priorModelCatalogCache.set(cacheKey, {
      models: next.models.map(model => ({ ...model })),
      currentModel: next.currentModel,
    })
  }
  return resolved
}

/** 清理进程级 ACP 模型目录缓存（供单测隔离调用）。 */
export function clearAcpModelCatalogCache(cacheKey?: string): void {
  if (cacheKey !== undefined) {
    priorModelCatalogCache.delete(cacheKey)
    return
  }
  priorModelCatalogCache.clear()
}

/** `config_option_update` 只给基础模型与思考档；空目录冷启动时避免对 orchestrator 等无 effort 后缀模型误拼 `-${level}`。 */
export function currentModelFromOptions(
  options: unknown,
  models: readonly ChatCatalogModel[],
): string | undefined {
  if (!Array.isArray(options)) return undefined
  const valueOf = (id: string): string | undefined => {
    const option = options.find(item => isRecord(item) && item.id === id)
    return isRecord(option) && typeof option.currentValue === 'string'
      ? option.currentValue
      : undefined
  }
  const base = normalizeAcpModelId(valueOf('model'))
  if (base === undefined) return undefined
  const level = normalizeAcpModelId(valueOf('thought_level'))
  if (models.length === 0) {
    return level === undefined || ACP_NO_EFFORT_SUFFIX_MODEL_PATTERN.test(base)
      ? base
      : `${base}-${level}`
  }
  const ids = new Set(models.map(model => model.id))
  if (level !== undefined && ids.has(`${base}-${level}`)) return `${base}-${level}`
  return ids.has(base) ? base : undefined
}

/** 解析 ACP `available_commands_update.availableCommands`。 */
export function parseAvailableCommands(raw: unknown): ChatCatalogCommand[] {
  if (!Array.isArray(raw)) return []
  const commands: ChatCatalogCommand[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) continue
    const rawName = typeof item.name === 'string' ? item.name.trim().replace(/^\/+/, '') : ''
    if (rawName.length === 0) continue
    const name = rawName.slice(0, 128)
    if (seen.has(name)) continue
    seen.add(name)
    const description =
      typeof item.description === 'string' && item.description.trim().length > 0
        ? item.description.trim().slice(0, 2000)
        : undefined
    const input = isRecord(item.input) ? item.input : undefined
    const hint =
      input !== undefined && typeof input.hint === 'string' && input.hint.trim().length > 0
        ? input.hint.trim().slice(0, 2000)
        : undefined
    commands.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(hint !== undefined ? { args: hint } : {}),
    })
    if (commands.length >= 256) break
  }
  return commands
}
