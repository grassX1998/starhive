import { agentConfigSchema, type AgentConfig } from './agentConfig.js'

/*
 * 旧 gateway（271c0c5）agent-config.json 兼容读者/写回合并的原样副本，
 * 来源 packages/gateway/src/agentConfigStore.ts；只把函数改为 export。
 */

const AGENT_CONFIG_KNOWN_KEYS = new Set([
  'rev',
  'updatedAt',
  'model',
  'instructions',
  'skills',
  'mcp',
  'agents',
  'engines',
  'deviceOverrides',
])

const MODEL_SERVICE_KNOWN_KEYS = new Set(['name', 'baseUrl', 'keySecret', 'defaultModels', 'models'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 宽松读取：反复剔除 schema 判为 `unrecognized_keys` 的多余字段后重试。
 * 只要出现任何其它结构错误就返回 undefined（调用方按损坏文件处理），
 * 以免把形状未知、无法安全合并的配置当成可用配置使用。
 */
export function lenientParseAgentConfig(value: Record<string, unknown>): AgentConfig | undefined {
  const candidate = structuredClone(value) as unknown
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const parsed = agentConfigSchema.safeParse(candidate)
    if (parsed.success) return parsed.data
    const issues = parsed.error.issues
    if (issues.length === 0) return undefined
    if (issues.some(issue => issue.code !== 'unrecognized_keys')) return undefined
    for (const issue of issues) {
      if (issue.code !== 'unrecognized_keys') continue
      const target = valueAtPath(candidate, issue.path)
      if (!isPlainObject(target)) return undefined
      for (const key of issue.keys) delete target[key]
    }
  }
  return undefined
}

function valueAtPath(root: unknown, path: readonly (string | number)[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) return undefined
      current = current[segment]
    } else {
      if (!isPlainObject(current) || !(segment in current)) return undefined
      current = current[segment]
    }
  }
  return current
}

/**
 * 写回合并：本版本认识的字段以 `config` 为准，磁盘原始对象里的未知字段按位置保留。
 * 当前至少覆盖顶层与 `model` 对象（例如未来版本写入的 `model.models`）。
 */
export function mergePreservedFields(
  config: AgentConfig,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...config }
  for (const [key, value] of Object.entries(raw)) {
    if (!AGENT_CONFIG_KNOWN_KEYS.has(key)) merged[key] = structuredClone(value)
  }
  const rawModel = raw['model']
  if (isPlainObject(rawModel)) {
    const model: Record<string, unknown> = { ...config.model }
    for (const [key, value] of Object.entries(rawModel)) {
      if (!MODEL_SERVICE_KNOWN_KEYS.has(key)) model[key] = structuredClone(value)
    }
    merged['model'] = model
  }
  return merged
}
