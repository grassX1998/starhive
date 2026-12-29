import type { z } from 'zod'

import {
  agentConfigItemKeySchema,
  agentConfigSchema,
  deviceOverrideModeSchema,
  overrideFieldsSchemaFor,
  type AgentConfig,
} from './model.js'

const MAX_STRIP_PASSES = 32
const ID_ARRAY_ROOTS = new Set(['providers', 'skills', 'mcp', 'agents', 'skillSources'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const RETIRED_ENGINE_KEYS = ['opencode', 'omo'] as const
const RETIRED_DEVICE_OVERRIDE_KEYS = new Set(['engineAuth:opencode', 'engineAuth:omo'])

function deleteRetiredEngineKeys(obj: unknown): void {
  if (!isPlainObject(obj)) return
  for (const key of RETIRED_ENGINE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      delete obj[key]
    }
  }
}

function stripRetiredModelCatalog(catalog: unknown): void {
  if (!isPlainObject(catalog)) return
  deleteRetiredEngineKeys(catalog)
  for (const entries of Object.values(catalog)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (isPlainObject(entry) && Object.prototype.hasOwnProperty.call(entry, 'variants')) {
        delete entry['variants']
      }
    }
  }
}

/**
 * 3 天滚动升级窗口最小容错：静默剥离存量 config.opencode、opencode/omo 引擎键、
 * modelEntry.variants 及 deviceOverrides 中的 engineAuth:opencode / engineAuth:omo，
 * 绝不作为未来未知字段复活写回。
 */
function stripRetiredEngineConfigFields(candidate: Record<string, unknown>): void {
  delete candidate['opencode']
  deleteRetiredEngineKeys(candidate['engines'])
  deleteRetiredEngineKeys(candidate['engineAuth'])
  deleteRetiredEngineKeys(candidate['engineVersions'])

  const autoUpdate = candidate['engineAutoUpdate']
  if (isPlainObject(autoUpdate)) {
    deleteRetiredEngineKeys(autoUpdate['byEngine'])
  }

  const instructions = candidate['instructions']
  if (isPlainObject(instructions)) {
    deleteRetiredEngineKeys(instructions['byEngine'])
  }

  const model = candidate['model']
  if (isPlainObject(model)) {
    deleteRetiredEngineKeys(model['defaultModels'])
    stripRetiredModelCatalog(model['models'])
  }

  if (Array.isArray(candidate['providers'])) {
    for (const provider of candidate['providers']) {
      if (isPlainObject(provider)) {
        stripRetiredModelCatalog(provider['models'])
      }
    }
  }

  for (const listKey of ['skills', 'mcp', 'agents'] as const) {
    const list = candidate[listKey]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!isPlainObject(item)) continue
      deleteRetiredEngineKeys(item['engines'])
      if (listKey === 'agents') {
        deleteRetiredEngineKeys(item['modelByEngine'])
      }
    }
  }

  if (Array.isArray(candidate['skillSources'])) {
    for (const source of candidate['skillSources']) {
      if (isPlainObject(source)) {
        deleteRetiredEngineKeys(source['defaultEngines'])
      }
    }
  }

  const builtinSkills = candidate['builtinSkills']
  if (isPlainObject(builtinSkills)) {
    for (const setting of Object.values(builtinSkills)) {
      if (isPlainObject(setting)) {
        deleteRetiredEngineKeys(setting['engines'])
      }
    }
  }

  const overridesRoot = candidate['deviceOverrides']
  if (isPlainObject(overridesRoot)) {
    for (const rawMap of Object.values(overridesRoot)) {
      if (!isPlainObject(rawMap)) continue
      for (const itemKey of Object.keys(rawMap)) {
        if (RETIRED_DEVICE_OVERRIDE_KEYS.has(itemKey)) {
          delete rawMap[itemKey]
          continue
        }
        const rawOverride = rawMap[itemKey]
        if (!isPlainObject(rawOverride) || !isPlainObject(rawOverride['fields'])) continue
        const fields = rawOverride['fields']
        deleteRetiredEngineKeys(fields['engines'])
        deleteRetiredEngineKeys(fields['defaultModels'])
        deleteRetiredEngineKeys(fields['modelByEngine'])
      }
    }
  }
}

interface PreservedUnknownField {
  readonly path: ReadonlyArray<string | number>
  /** 若路径穿过按 id 定位的顶层数组（如 providers/skills），记录其元素 id 以抗重排。 */
  readonly arrayRoot?: string
  readonly itemId?: string
  readonly relPath?: ReadonlyArray<string | number>
  readonly key: string
  readonly value: unknown
}

export type StoredAgentConfigParseResult =
  | { ok: true; config: AgentConfig; hasUnknownFields: boolean }
  | { ok: false; error: string }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatIssues(issues: readonly z.ZodIssue[]): string {
  return issues
    .map(issue => {
      const path = issue.path.map(String).join('.')
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

function valueAtPath(root: unknown, path: readonly (string | number)[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) return undefined
      current = current[segment]
    } else {
      if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
        return undefined
      }
      current = current[segment]
    }
  }
  return current
}

function recordStrippedField(
  root: Record<string, unknown>,
  path: readonly (string | number)[],
  key: string,
  value: unknown,
  out: PreservedUnknownField[],
): void {
  if (FORBIDDEN_KEYS.has(key)) return
  if (
    path.length >= 2 &&
    typeof path[0] === 'string' &&
    ID_ARRAY_ROOTS.has(path[0]) &&
    typeof path[1] === 'number'
  ) {
    const arr = root[path[0]]
    const item = Array.isArray(arr) ? arr[path[1]] : undefined
    const itemId = isPlainObject(item) && typeof item['id'] === 'string' ? item['id'] : undefined
    if (itemId !== undefined) {
      out.push({
        path: [...path],
        arrayRoot: path[0],
        itemId,
        relPath: path.slice(2),
        key,
        value: structuredClone(value),
      })
      return
    }
  }
  out.push({ path: [...path], key, value: structuredClone(value) })
}

function stripUnrecognizedKeysWithSchema(
  root: Record<string, unknown>,
  basePath: readonly (string | number)[],
  target: Record<string, unknown>,
  schema: z.ZodType<Record<string, unknown>>,
  stripped: PreservedUnknownField[],
): boolean {
  let anyStripped = false
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass += 1) {
    const parsed = schema.safeParse(target)
    if (parsed.success) return anyStripped
    let strippedThisPass = false
    for (const issue of parsed.error.issues) {
      if (issue.code !== 'unrecognized_keys') continue
      const holder = valueAtPath(target, issue.path)
      if (!isPlainObject(holder)) continue
      for (const key of issue.keys) {
        if (!Object.prototype.hasOwnProperty.call(holder, key)) continue
        recordStrippedField(root, [...basePath, ...issue.path], key, holder[key], stripped)
        delete holder[key]
        strippedThisPass = true
        anyStripped = true
      }
    }
    if (!strippedThisPass) return anyStripped
  }
  return anyStripped
}

function stripUnknownDeviceOverrides(
  candidate: Record<string, unknown>,
  stripped: PreservedUnknownField[],
): void {
  const overridesRoot = candidate['deviceOverrides']
  if (!isPlainObject(overridesRoot)) return
  for (const [deviceId, rawMap] of Object.entries(overridesRoot)) {
    if (!isPlainObject(rawMap)) continue
    for (const [itemKey, rawOverride] of Object.entries(rawMap)) {
      if (!agentConfigItemKeySchema.safeParse(itemKey).success) {
        // 仅当其结构符合未来版本 DeviceOverride 形态时才视为前向兼容扩展并剥离保留；
        // 损坏的非对象条目保留给外层 schema 报错，避免误吞损坏数据。
        if (isPlainObject(rawOverride) && deviceOverrideModeSchema.safeParse(rawOverride['mode']).success) {
          recordStrippedField(candidate, ['deviceOverrides', deviceId], itemKey, rawOverride, stripped)
          delete rawMap[itemKey]
        }
        continue
      }
      if (!isPlainObject(rawOverride)) continue
      const rawFields = rawOverride['fields']
      if (!isPlainObject(rawFields)) continue
      const fieldSchema = overrideFieldsSchemaFor(itemKey)
      if (fieldSchema === undefined) continue
      stripUnrecognizedKeysWithSchema(
        candidate,
        ['deviceOverrides', deviceId, itemKey, 'fields'],
        rawFields,
        fieldSchema,
        stripped,
      )
    }
  }
}

function parseAndCollectUnknown(
  raw: unknown,
):
  | { ok: true; config: AgentConfig; stripped: PreservedUnknownField[] }
  | { ok: false; error: string } {
  const direct = agentConfigSchema.safeParse(raw)
  if (direct.success) {
    return { ok: true, config: direct.data, stripped: [] }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, error: formatIssues(direct.error.issues) || 'agent config must be an object' }
  }

  const candidate = structuredClone(raw) as Record<string, unknown>
  stripRetiredEngineConfigFields(candidate)
  const stripped: PreservedUnknownField[] = []
  stripUnknownDeviceOverrides(candidate, stripped)

  for (let pass = 0; pass < MAX_STRIP_PASSES; pass += 1) {
    const parsed = agentConfigSchema.safeParse(candidate)
    if (parsed.success) {
      return { ok: true, config: parsed.data, stripped }
    }
    let strippedThisPass = false
    for (const issue of parsed.error.issues) {
      if (issue.code !== 'unrecognized_keys') continue
      const holder = valueAtPath(candidate, issue.path)
      if (!isPlainObject(holder)) continue
      for (const key of issue.keys) {
        if (!Object.prototype.hasOwnProperty.call(holder, key)) continue
        recordStrippedField(candidate, issue.path, key, holder[key], stripped)
        delete holder[key]
        strippedThisPass = true
      }
    }
    if (!strippedThisPass) {
      return { ok: false, error: formatIssues(parsed.error.issues) || 'invalid stored agent config' }
    }
  }

  const finalCheck = agentConfigSchema.safeParse(candidate)
  if (finalCheck.success) {
    return { ok: true, config: finalCheck.data, stripped }
  }
  return { ok: false, error: formatIssues(finalCheck.error.issues) || 'invalid stored agent config' }
}

/**
 * Zero-Hub NS2 持久层前向兼容解析器：
 * - 先尝试严格 `agentConfigSchema`；
 * - 若包含高版本新增的未知扩展字段（顶层、Provider/Skill/MCP/Agent/HostAgent 嵌套对象，
 *   或未知的 `deviceOverrides` itemKey / fields 键），仅剥离这些未知扩展键并严格校验其余全部已知字段；
 * - 若已知字段类型错误、缺失必填字段或载荷损坏，返回 `{ ok: false, error }`，绝不静默回退为空配置。
 */
export function parseStoredAgentConfig(raw: unknown): StoredAgentConfigParseResult {
  const result = parseAndCollectUnknown(raw)
  if (!result.ok) return result
  return {
    ok: true,
    config: result.config,
    hasUnknownFields: result.stripped.length > 0,
  }
}

/**
 * 混合版本写回合并：将 `raw` 中本版本不认识的未来扩展字段按位置/元素 id 保留到即将写入 NS2 的 `config` 上，
 * 避免旧版本节点保存局部修改时抹除新版本节点的扩展字段；已删除的已知可选字段或已删除元素不会被复活。
 */
export function mergePreservedAgentConfigUnknownFields(
  config: AgentConfig,
  raw: unknown,
): Record<string, unknown> {
  const extracted = parseAndCollectUnknown(raw)
  const merged = structuredClone(config) as Record<string, unknown>
  if (!extracted.ok || extracted.stripped.length === 0) return merged

  for (const entry of extracted.stripped) {
    if (FORBIDDEN_KEYS.has(entry.key)) continue
    let target: unknown
    if (entry.arrayRoot !== undefined && entry.itemId !== undefined) {
      const list = merged[entry.arrayRoot]
      if (!Array.isArray(list)) continue
      const matched = list.find(
        item => isPlainObject(item) && item['id'] === entry.itemId,
      )
      if (matched === undefined) continue
      target =
        entry.relPath !== undefined && entry.relPath.length > 0
          ? valueAtPath(matched, entry.relPath)
          : matched
    } else if (
      entry.path.length === 2 &&
      entry.path[0] === 'deviceOverrides' &&
      typeof entry.path[1] === 'string'
    ) {
      const overridesRoot = merged['deviceOverrides']
      if (!isPlainObject(overridesRoot)) continue
      const devId = entry.path[1]
      if (FORBIDDEN_KEYS.has(devId)) continue
      if (!isPlainObject(overridesRoot[devId])) {
        overridesRoot[devId] = {}
      }
      target = overridesRoot[devId]
    } else {
      target = valueAtPath(merged, entry.path)
    }
    if (!isPlainObject(target)) continue
    if (Object.prototype.hasOwnProperty.call(target, entry.key)) continue
    target[entry.key] = structuredClone(entry.value)
  }

  return merged
}
