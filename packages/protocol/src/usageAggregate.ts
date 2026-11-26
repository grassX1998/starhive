import type { ModelPricing, ProviderConfig } from './agentConfig.js'
import { engineNameSchema, type EngineName } from './engines.js'
import { formatIssues } from './frames.js'
import {
  usageAuthModeSchema,
  usageRangeSchema,
  type UsageAuthMode,
  type UsageDeviceBreakdown,
  type UsageEngineBreakdown,
  type UsageModelBreakdown,
  type UsagePricingSource,
  type UsageProjectBreakdown,
  type UsageQueryResponse,
  type UsageRange,
  type UsageSummaryMetrics,
} from './usage.js'

const DAY_MS = 24 * 60 * 60 * 1000
const UNMATCHED_PROJECT_PATH = '__unmatched__'
const UNMATCHED_PROJECT_NAME = '其他目录'
const UNKNOWN_MODEL_LABEL = '未记录模型'
const ALLOWED_USAGE_QUERY_KEYS = new Set(['range', 'deviceId', 'projectPath', 'engine', 'authMode'])

interface ReferenceRule {
  match: (normalizedModel: string) => boolean
  pricing: ModelPricing
}

const REFERENCE_PRICING_RULES: readonly ReferenceRule[] = [
  // Claude 4.5 / 4.6 Opus（先于老版 Opus 4/4.1 匹配）
  {
    match: m =>
      m.includes('opus-4-5') ||
      m.includes('opus-4.5') ||
      m.includes('opus-4-6') ||
      m.includes('opus-4.6'),
    pricing: { inputPer1M: 5, outputPer1M: 25, cacheReadPer1M: 0.5, cacheWritePer1M: 6.25 },
  },
  {
    match: m => m.includes('opus'),
    pricing: { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 },
  },
  {
    match: m => m.includes('sonnet'),
    pricing: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
  },
  {
    match: m => m.includes('haiku-4') || m.includes('4.5-haiku') || m.includes('4-5-haiku'),
    pricing: { inputPer1M: 1, outputPer1M: 5, cacheReadPer1M: 0.1, cacheWritePer1M: 1.25 },
  },
  {
    match: m => m.includes('haiku'),
    pricing: { inputPer1M: 0.8, outputPer1M: 4, cacheReadPer1M: 0.08, cacheWritePer1M: 1 },
  },
  // OpenAI / Codex
  {
    match: m =>
      m.includes('gpt-5-mini') ||
      m.includes('o4-mini') ||
      m.includes('gpt-4o-mini') ||
      m.includes('gpt-4.1-mini'),
    pricing: { inputPer1M: 0.25, outputPer1M: 2, cacheReadPer1M: 0.025 },
  },
  {
    match: m => m.includes('gpt-5') || m.includes('codex'),
    pricing: { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.125 },
  },
  {
    match: m =>
      m.startsWith('o3') || m.includes('/o3') || m.includes('gpt-4.1') || m.includes('gpt-4o'),
    pricing: { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.5 },
  },
  // Gemini
  {
    match: m => m.includes('gemini') && m.includes('flash'),
    pricing: { inputPer1M: 0.3, outputPer1M: 2.5, cacheReadPer1M: 0.075 },
  },
  {
    match: m => m.includes('gemini'),
    pricing: { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.3125 },
  },
  // 常见开源 / 国产网关模型参考价
  {
    match: m => m.includes('deepseek'),
    pricing: { inputPer1M: 0.55, outputPer1M: 2.19, cacheReadPer1M: 0.14 },
  },
  {
    match: m => m.includes('qwen'),
    pricing: { inputPer1M: 0.4, outputPer1M: 1.2, cacheReadPer1M: 0.1 },
  },
  {
    match: m => m.includes('glm'),
    pricing: { inputPer1M: 0.5, outputPer1M: 2, cacheReadPer1M: 0.1 },
  },
]

export interface UsageQueryFilter {
  range?: UsageRange
  deviceId?: string
  projectPath?: string
  engine?: EngineName
  authMode?: UsageAuthMode
}

export interface UsageAggregationRow {
  deviceId: string
  chatId: string
  seq: number
  ts: number
  cwd: string
  engine: EngineName
  authMode: UsageAuthMode
  providerId?: string
  model?: string
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  nativeCostUsd?: number
}

export interface UsageAggregationDevice {
  id: string
  hostname: string
  os: string
}

export interface UsageAggregationProject {
  deviceId: string
  path: string
}

export interface UsageAggregateInput {
  filter?: UsageQueryFilter
  rows: readonly UsageAggregationRow[]
  devices: readonly UsageAggregationDevice[]
  projects: readonly UsageAggregationProject[]
  providers: readonly ProviderConfig[]
  nowMs: number
}

function normalizePosixProjectPath(path: string): string {
  const stripped = path.replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  return stripped === '' ? '/' : stripped
}

function posixBasename(normalizedPath: string): string {
  if (normalizedPath === '/') return '/'
  const idx = normalizedPath.lastIndexOf('/')
  return idx === -1 ? normalizedPath : normalizedPath.slice(idx + 1) || normalizedPath
}

export function parseUsageQueryParams(
  params: URLSearchParams,
): { ok: true; filter: UsageQueryFilter } | { ok: false; message: string } {
  const seen = new Set<string>()
  const filter: UsageQueryFilter = {}
  for (const [key, rawValue] of params) {
    if (!ALLOWED_USAGE_QUERY_KEYS.has(key)) {
      return { ok: false, message: `unknown query parameter: ${key}` }
    }
    if (seen.has(key)) {
      return { ok: false, message: `duplicate query parameter: ${key}` }
    }
    seen.add(key)
    const value = rawValue.trim()
    if (value.length === 0) continue

    if (key === 'range') {
      const parsed = usageRangeSchema.safeParse(value)
      if (!parsed.success) return { ok: false, message: formatIssues(parsed.error) }
      filter.range = parsed.data
    } else if (key === 'engine') {
      const parsed = engineNameSchema.safeParse(value)
      if (!parsed.success) return { ok: false, message: formatIssues(parsed.error) }
      filter.engine = parsed.data
    } else if (key === 'authMode') {
      const parsed = usageAuthModeSchema.safeParse(value)
      if (!parsed.success) return { ok: false, message: formatIssues(parsed.error) }
      filter.authMode = parsed.data
    } else if (key === 'deviceId') {
      filter.deviceId = value
    } else if (key === 'projectPath') {
      filter.projectPath = value
    }
  }
  return { ok: true, filter }
}

export function sinceMsForUsageRange(range: UsageRange, nowMs: number): number | undefined {
  if (range === 'all') return undefined
  if (range === '7d') return nowMs - 7 * DAY_MS
  if (range === '30d') return nowMs - 30 * DAY_MS
  const d = new Date(nowMs)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function findReferenceModelPricing(model: string | undefined): ModelPricing | undefined {
  if (model === undefined) return undefined
  const lower = model.trim().toLowerCase()
  if (lower.length === 0) return undefined
  for (const rule of REFERENCE_PRICING_RULES) {
    if (rule.match(lower)) return rule.pricing
  }
  return undefined
}

function computeUsdFromPricing(row: UsageAggregationRow, pricing: ModelPricing): number {
  // OpenCode 等独立拆分 thinkingTokens，Codex 将 reasoning 计入 output；避免双重计费。
  const disjointTotal =
    row.inputTokens +
    row.outputTokens +
    row.reasoningTokens +
    row.cacheReadTokens +
    row.cacheWriteTokens
  const billableOutput =
    row.reasoningTokens > 0 && disjointTotal <= row.totalTokens + 16
      ? row.outputTokens + row.reasoningTokens
      : row.outputTokens
  const usd =
    (row.inputTokens * pricing.inputPer1M +
      billableOutput * pricing.outputPer1M +
      row.cacheReadTokens * (pricing.cacheReadPer1M ?? 0) +
      row.cacheWriteTokens * (pricing.cacheWritePer1M ?? 0)) /
    1_000_000
  return Number.isFinite(usd) && usd >= 0 ? usd : 0
}

function findCustomProviderPricing(
  row: UsageAggregationRow,
  providers: readonly ProviderConfig[],
): ModelPricing | undefined {
  if (row.model === undefined || row.engine === 'agy') return undefined
  const candidates =
    row.providerId !== undefined
      ? providers.filter(provider => provider.id === row.providerId)
      : []
  for (const provider of candidates) {
    const catalog = provider.models?.[row.engine]
    if (catalog === undefined) continue
    const entry = catalog.find(item => item.id === row.model)
    if (entry?.pricing !== undefined) return entry.pricing
  }
  return undefined
}

function resolveRowPricing(
  row: UsageAggregationRow,
  providers: readonly ProviderConfig[],
): { usd: number; source: UsagePricingSource } {
  const custom = findCustomProviderPricing(row, providers)
  if (custom !== undefined) {
    return { usd: computeUsdFromPricing(row, custom), source: 'custom' }
  }
  if (row.authMode === 'provider' && row.nativeCostUsd !== undefined) {
    return { usd: row.nativeCostUsd, source: 'native' }
  }
  const reference = findReferenceModelPricing(row.model)
  if (reference !== undefined) {
    return { usd: computeUsdFromPricing(row, reference), source: 'reference' }
  }
  if (row.nativeCostUsd !== undefined) {
    return { usd: row.nativeCostUsd, source: 'native' }
  }
  return { usd: 0, source: 'none' }
}

interface AttributedProject {
  projectKey: string
  projectPath: string
  projectName: string
  matched: boolean
}

function attributeProject(
  deviceProjects: readonly UsageAggregationProject[],
  rawCwd: string,
): AttributedProject {
  const cwd = normalizePosixProjectPath(rawCwd)
  let best: { path: string; projectName: string } | undefined
  for (const project of deviceProjects) {
    const projectPath = normalizePosixProjectPath(project.path)
    const isMatch =
      cwd === projectPath ||
      (projectPath === '/' ? cwd.startsWith('/') : cwd.startsWith(`${projectPath}/`))
    if (!isMatch) continue
    if (best === undefined || projectPath.length > best.path.length) {
      best = {
        path: projectPath,
        projectName: posixBasename(projectPath),
      }
    }
  }
  if (best === undefined) {
    return {
      projectKey: UNMATCHED_PROJECT_PATH,
      projectPath: UNMATCHED_PROJECT_PATH,
      projectName: UNMATCHED_PROJECT_NAME,
      matched: false,
    }
  }
  return {
    projectKey: best.path,
    projectPath: best.path,
    projectName: best.projectName,
    matched: true,
  }
}

interface MetricAccumulator {
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  providerCostUsd: number
  subscriptionValueUsd: number
  turns: number
  chatIds: Set<string>
}

function createAccumulator(): MetricAccumulator {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    providerCostUsd: 0,
    subscriptionValueUsd: 0,
    turns: 0,
    chatIds: new Set<string>(),
  }
}

function addToAccumulator(
  acc: MetricAccumulator,
  row: UsageAggregationRow,
  providerUsd: number,
  subscriptionUsd: number,
): void {
  acc.inputTokens += row.inputTokens
  acc.outputTokens += row.outputTokens
  acc.reasoningTokens += row.reasoningTokens
  acc.cacheReadTokens += row.cacheReadTokens
  acc.cacheWriteTokens += row.cacheWriteTokens
  acc.totalTokens += row.totalTokens
  acc.providerCostUsd += providerUsd
  acc.subscriptionValueUsd += subscriptionUsd
  acc.turns += 1
  acc.chatIds.add(`${row.deviceId}\u0000${row.chatId}`)
}

function finalizeMetrics(acc: MetricAccumulator): UsageSummaryMetrics {
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    reasoningTokens: acc.reasoningTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    totalTokens: acc.totalTokens,
    providerCostUsd: acc.providerCostUsd,
    subscriptionValueUsd: acc.subscriptionValueUsd,
    turns: acc.turns,
    chats: acc.chatIds.size,
  }
}

/**
 * 纯函数用量聚合引擎：供 Gateway（SQLite 全量历史）与分布式本地 Web（P2P 联邦聚合）共用，
 * 保证项目归属、单价匹配与 Provider/订阅通道拆分口径完全一致。
 */
export function aggregateUsageReport(input: UsageAggregateInput): UsageQueryResponse {
  const filter = input.filter ?? {}
  const range: UsageRange = filter.range ?? '30d'
  const sinceMs = sinceMsForUsageRange(range, input.nowMs)

  const devicesById = new Map(input.devices.map(d => [d.id, d]))
  const projectsByDevice = new Map<string, UsageAggregationProject[]>()
  for (const project of input.projects) {
    const list = projectsByDevice.get(project.deviceId) ?? []
    list.push(project)
    projectsByDevice.set(project.deviceId, list)
  }

  const filterProjectPath =
    filter.projectPath !== undefined
      ? filter.projectPath === UNMATCHED_PROJECT_PATH
        ? UNMATCHED_PROJECT_PATH
        : normalizePosixProjectPath(filter.projectPath)
      : undefined

  const totalsAcc = createAccumulator()
  const deviceAccs = new Map<
    string,
    {
      deviceId: string
      hostname: string
      os: string
      acc: MetricAccumulator
      projects: Map<
        string,
        {
          projectKey: string
          projectPath: string
          projectName: string
          matched: boolean
          engines: Set<EngineName>
          acc: MetricAccumulator
        }
      >
    }
  >()
  const engineAccs = new Map<
    string,
    {
      engine: EngineName
      authMode: UsageAuthMode
      providerId?: string
      acc: MetricAccumulator
    }
  >()
  const modelAccs = new Map<
    string,
    {
      model: string
      engine: EngineName
      authMode: UsageAuthMode
      providerId?: string
      pricingSource: UsagePricingSource
      acc: MetricAccumulator
    }
  >()

  for (const row of input.rows) {
    if (sinceMs !== undefined && row.ts < sinceMs) continue
    if (filter.deviceId !== undefined && row.deviceId !== filter.deviceId) continue
    if (filter.engine !== undefined && row.engine !== filter.engine) continue
    if (filter.authMode !== undefined && row.authMode !== filter.authMode) continue

    const deviceProjects = projectsByDevice.get(row.deviceId) ?? []
    const proj = attributeProject(deviceProjects, row.cwd)
    if (filterProjectPath !== undefined && proj.projectPath !== filterProjectPath) {
      continue
    }

    const priced = resolveRowPricing(row, input.providers)
    const isSubscriptionChannel =
      row.authMode === 'subscription' || (row.authMode === 'unknown' && row.engine === 'agy')
    const providerUsd = isSubscriptionChannel ? 0 : priced.usd
    const subscriptionUsd = isSubscriptionChannel ? priced.usd : 0

    addToAccumulator(totalsAcc, row, providerUsd, subscriptionUsd)

    let devBucket = deviceAccs.get(row.deviceId)
    if (devBucket === undefined) {
      const deviceRow = devicesById.get(row.deviceId)
      devBucket = {
        deviceId: row.deviceId,
        hostname: deviceRow?.hostname ?? row.deviceId,
        os: deviceRow?.os ?? 'unknown',
        acc: createAccumulator(),
        projects: new Map(),
      }
      deviceAccs.set(row.deviceId, devBucket)
    }
    addToAccumulator(devBucket.acc, row, providerUsd, subscriptionUsd)

    let projBucket = devBucket.projects.get(proj.projectKey)
    if (projBucket === undefined) {
      projBucket = {
        projectKey: `${row.deviceId}:${proj.projectKey}`,
        projectPath: proj.projectPath,
        projectName: proj.projectName,
        matched: proj.matched,
        engines: new Set<EngineName>(),
        acc: createAccumulator(),
      }
      devBucket.projects.set(proj.projectKey, projBucket)
    }
    projBucket.engines.add(row.engine)
    addToAccumulator(projBucket.acc, row, providerUsd, subscriptionUsd)

    const providerKey = row.authMode === 'provider' ? (row.providerId ?? '') : ''
    const engineKey = `${row.engine}\u0000${row.authMode}\u0000${providerKey}`
    let engBucket = engineAccs.get(engineKey)
    if (engBucket === undefined) {
      engBucket = {
        engine: row.engine,
        authMode: row.authMode,
        ...(row.authMode === 'provider' && row.providerId !== undefined
          ? { providerId: row.providerId }
          : {}),
        acc: createAccumulator(),
      }
      engineAccs.set(engineKey, engBucket)
    }
    addToAccumulator(engBucket.acc, row, providerUsd, subscriptionUsd)

    const modelName = row.model ?? UNKNOWN_MODEL_LABEL
    const modelKey = `${modelName}\u0000${row.engine}\u0000${row.authMode}\u0000${providerKey}`
    let modelBucket = modelAccs.get(modelKey)
    if (modelBucket === undefined) {
      modelBucket = {
        model: modelName,
        engine: row.engine,
        authMode: row.authMode,
        ...(row.authMode === 'provider' && row.providerId !== undefined
          ? { providerId: row.providerId }
          : {}),
        pricingSource: priced.source,
        acc: createAccumulator(),
      }
      modelAccs.set(modelKey, modelBucket)
    } else if (modelBucket.pricingSource === 'none' && priced.source !== 'none') {
      modelBucket.pricingSource = priced.source
    }
    addToAccumulator(modelBucket.acc, row, providerUsd, subscriptionUsd)
  }

  const devices: UsageDeviceBreakdown[] = [...deviceAccs.values()]
    .map(item => {
      const projects: UsageProjectBreakdown[] = [...item.projects.values()]
        .map(proj => ({
          projectKey: proj.projectKey,
          projectPath: proj.projectPath,
          projectName: proj.projectName,
          matched: proj.matched,
          engines: [...proj.engines],
          ...finalizeMetrics(proj.acc),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens)
      return {
        deviceId: item.deviceId,
        hostname: item.hostname,
        os: item.os,
        ...finalizeMetrics(item.acc),
        projects,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const byEngine: UsageEngineBreakdown[] = [...engineAccs.values()]
    .map(item => ({
      engine: item.engine,
      authMode: item.authMode,
      ...(item.providerId !== undefined ? { providerId: item.providerId } : {}),
      ...finalizeMetrics(item.acc),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const byModel: UsageModelBreakdown[] = [...modelAccs.values()]
    .map(item => ({
      model: item.model,
      engine: item.engine,
      authMode: item.authMode,
      ...(item.providerId !== undefined ? { providerId: item.providerId } : {}),
      pricingSource: item.pricingSource,
      ...finalizeMetrics(item.acc),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens)

  return {
    range,
    generatedAt: new Date(input.nowMs).toISOString(),
    totals: finalizeMetrics(totalsAcc),
    devices,
    byEngine,
    byModel,
  }
}
