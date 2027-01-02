import type { z } from 'zod'

import { ENGINE_NPM_DIST_TAGS, type EngineNpmDistTag } from '../agentPlugins/types.js'
import {
  agentConfigItemKeySchema,
  agentConfigSchema,
  deviceOverrideModeSchema,
  overrideFieldsSchemaFor,
  type AgentConfig,
} from './model.js'

const MAX_STRIP_PASSES = 32
const ID_ARRAY_ROOTS = new Set(['providers', 'accounts', 'skills', 'mcp', 'skillSources'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const RETIRED_ENGINE_KEYS = ['opencode', 'omo'] as const
const LEGACY_MODEL_ENTRY_KEYS = ['efforts', 'thinking', 'protocols', 'variants'] as const
const LEGACY_TOP_LEVEL_KEYS = [
  'model',
  'systemEngines',
  'engineAuth',
  'engineVersions',
  'builtinSkills',
  'agents',
  'opencode',
  'engineAutoUpdate',
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deleteRetiredEngineKeys(obj: unknown): void {
  if (!isPlainObject(obj)) return
  for (const key of RETIRED_ENGINE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      delete obj[key]
    }
  }
}

function deriveLegacyProviderId(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  return normalized.length > 0 ? normalized.slice(0, 64) : 'magpie'
}

function sanitizeModelEntry(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(raw)) return undefined
  const next = structuredClone(raw)
  for (const key of LEGACY_MODEL_ENTRY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(next, key)) {
      delete next[key]
    }
  }
  return next
}

/** 将旧按引擎分桶 `provider.models.{dsh,codex,opencode,omo}` 去重拍平为单一数组，并剥离旧模型字段。 */
function flattenProviderModels(rawModels: unknown): unknown {
  if (rawModels === undefined) return undefined
  if (Array.isArray(rawModels)) {
    const seen = new Set<string>()
    const out: Record<string, unknown>[] = []
    for (const item of rawModels) {
      const cleaned = sanitizeModelEntry(item)
      if (cleaned === undefined) continue
      const id = typeof cleaned['id'] === 'string' ? cleaned['id'] : undefined
      if (id !== undefined) {
        if (seen.has(id)) continue
        seen.add(id)
      }
      out.push(cleaned)
    }
    return out
  }
  if (!isPlainObject(rawModels)) return rawModels
  const bucketOrder = ['dsh', 'codex', 'opencode', 'omo', ...Object.keys(rawModels)]
  const visitedBuckets = new Set<string>()
  const seenIds = new Set<string>()
  const flat: Record<string, unknown>[] = []
  for (const bucket of bucketOrder) {
    if (visitedBuckets.has(bucket)) continue
    visitedBuckets.add(bucket)
    const entries = rawModels[bucket]
    if (!Array.isArray(entries)) continue
    for (const item of entries) {
      const cleaned = sanitizeModelEntry(item)
      if (cleaned === undefined) continue
      const id = typeof cleaned['id'] === 'string' ? cleaned['id'] : undefined
      if (id !== undefined) {
        if (seenIds.has(id)) continue
        seenIds.add(id)
      }
      flat.push(cleaned)
    }
  }
  return flat
}

function normalizeOnlyDeviceField(item: Record<string, unknown>): void {
  const onlyDevice = typeof item['onlyDevice'] === 'string' ? item['onlyDevice'].trim() : ''
  if (Object.prototype.hasOwnProperty.call(item, 'onlyDevice')) {
    delete item['onlyDevice']
  }
  if (onlyDevice.length === 0) return
  const existing = Array.isArray(item['onlyDevices'])
    ? item['onlyDevices'].filter((v): v is string => typeof v === 'string' && v.length > 0)
    : []
  if (!existing.includes(onlyDevice)) {
    existing.push(onlyDevice)
  }
  item['onlyDevices'] = existing
}

function ensureDeviceOverrideMap(
  candidate: Record<string, unknown>,
  deviceId: string,
): Record<string, unknown> {
  if (!isPlainObject(candidate['deviceOverrides'])) {
    candidate['deviceOverrides'] = {}
  }
  const root = candidate['deviceOverrides'] as Record<string, unknown>
  if (!isPlainObject(root[deviceId])) {
    root[deviceId] = {}
  }
  return root[deviceId] as Record<string, unknown>
}

function isEngineNpmDistTag(value: unknown): value is EngineNpmDistTag {
  return typeof value === 'string' && (ENGINE_NPM_DIST_TAGS as readonly string[]).includes(value)
}

/**
 * 3 天滚动升级窗口无损归一化迁移：
 * 将旧 NS2 配置（v1~v8）无损归一化为极简 v2 `AgentConfig`：
 * - `model` 缺省派生至 `providers[]`；拍平 `provider.models` 并删除 `anthropicBaseUrl`/`openaiBaseUrl`；
 * - 合并 `systemEngines.agy` + `engines` + `engineAuth` 为对称 `engines.{agy,codex,dsh}`；
 * - 迁移 `engineAutoUpdate` → `engineUpdate`、`hostAgent.dreamModelSelection` → `dreamModel`；
 * - 归一 `onlyDevice` → `onlyDevices`；迁移 `deviceOverrides` 中的 `engineAuth:*` → `engine:*` 并剔除 skill env `null`；
 * - 静默忽略已删顶层字段（绝不作为未来未知字段复活写回）。
 */
function migrateLegacyAgentConfig(candidate: Record<string, unknown>): void {
  const legacyModel = isPlainObject(candidate['model']) ? candidate['model'] : undefined
  const legacySystemEngines = isPlainObject(candidate['systemEngines'])
    ? candidate['systemEngines']
    : undefined
  const legacyEngineAuth = isPlainObject(candidate['engineAuth'])
    ? candidate['engineAuth']
    : undefined
  const legacyEngineAutoUpdate = isPlainObject(candidate['engineAutoUpdate'])
    ? candidate['engineAutoUpdate']
    : undefined

  // 1. Providers 与旧 model 归一化
  const hasExplicitProviders =
    Array.isArray(candidate['providers']) && candidate['providers'].length > 0
  if (!hasExplicitProviders && legacyModel !== undefined) {
    const modelName = typeof legacyModel['name'] === 'string' ? legacyModel['name'] : ''
    const defaultModels = isPlainObject(legacyModel['defaultModels'])
      ? legacyModel['defaultModels']
      : {}
    const isUnconfiguredPlaceholder =
      modelName === '未配置' && Object.keys(defaultModels).length === 0
    if (
      !isUnconfiguredPlaceholder &&
      modelName.length > 0 &&
      typeof legacyModel['baseUrl'] === 'string' &&
      isPlainObject(legacyModel['keySecret'])
    ) {
      const derivedProvider: Record<string, unknown> = {
        id: deriveLegacyProviderId(modelName),
        name: modelName,
        baseUrl: legacyModel['baseUrl'],
        keySecret: legacyModel['keySecret'],
      }
      if (legacyModel['models'] !== undefined) {
        derivedProvider['models'] = legacyModel['models']
      }
      candidate['providers'] = [derivedProvider]
    }
  }

  if (Array.isArray(candidate['providers'])) {
    for (const rawProvider of candidate['providers']) {
      if (!isPlainObject(rawProvider)) continue
      delete rawProvider['anthropicBaseUrl']
      delete rawProvider['openaiBaseUrl']
      if (rawProvider['models'] !== undefined) {
        rawProvider['models'] = flattenProviderModels(rawProvider['models'])
      }
    }
  }

  const firstProviderId =
    Array.isArray(candidate['providers']) &&
    isPlainObject(candidate['providers'][0]) &&
    typeof candidate['providers'][0]['id'] === 'string'
      ? candidate['providers'][0]['id']
      : undefined

  // 2. 合并 systemEngines.agy + engines + engineAuth -> 对称 engines.{agy,codex,dsh}
  const rawEngines = isPlainObject(candidate['engines']) ? candidate['engines'] : undefined
  const rawLegacyAgy = isPlainObject(legacySystemEngines?.['agy'])
    ? legacySystemEngines['agy']
    : undefined
  const legacyDefaultModels = isPlainObject(legacyModel?.['defaultModels'])
    ? legacyModel['defaultModels']
    : undefined

  if (rawEngines !== undefined) {
    const isAlreadyV2Engine = (entry: unknown): boolean =>
      isPlainObject(entry) && typeof entry['authMode'] === 'string'

    const buildAgyEngine = (): Record<string, unknown> => {
      const existing = rawEngines['agy']
      if (isAlreadyV2Engine(existing)) {
        const copy = { ...(existing as Record<string, unknown>) }
        delete copy['providerId']
        copy['authMode'] = 'subscription'
        return copy
      }
      const enabled =
        isPlainObject(existing) && typeof existing['enabled'] === 'boolean'
          ? existing['enabled']
          : typeof rawLegacyAgy?.['enabled'] === 'boolean'
            ? rawLegacyAgy['enabled']
            : true
      return { enabled, authMode: 'subscription' }
    }

    const buildManagedEngine = (engine: 'codex' | 'dsh'): Record<string, unknown> => {
      const existing = rawEngines[engine]
      if (isAlreadyV2Engine(existing)) {
        return { ...(existing as Record<string, unknown>) }
      }
      const enabled =
        isPlainObject(existing) && typeof existing['enabled'] === 'boolean'
          ? existing['enabled']
          : true
      const auth = isPlainObject(legacyEngineAuth?.[engine]) ? legacyEngineAuth[engine] : undefined
      const authMode =
        auth?.['mode'] === 'subscription' || auth?.['mode'] === 'provider'
          ? auth['mode']
          : 'provider'
      const providerId =
        authMode === 'provider'
          ? typeof auth?.['providerId'] === 'string'
            ? auth['providerId']
            : firstProviderId
          : undefined
      const defaultModel =
        typeof auth?.['defaultModel'] === 'string'
          ? auth['defaultModel']
          : typeof legacyDefaultModels?.[engine] === 'string'
            ? legacyDefaultModels[engine]
            : undefined
      return {
        enabled,
        authMode,
        ...(providerId !== undefined ? { providerId } : {}),
        ...(defaultModel !== undefined ? { defaultModel } : {}),
      }
    }

    candidate['engines'] = {
      agy: buildAgyEngine(),
      codex: buildManagedEngine('codex'),
      dsh: buildManagedEngine('dsh'),
    }
  }

  // 迁移 systemEngines.agy.devices -> deviceOverrides[devId]['engine:agy']
  if (rawLegacyAgy !== undefined && isPlainObject(rawLegacyAgy['devices'])) {
    for (const [deviceId, rawSetting] of Object.entries(rawLegacyAgy['devices'])) {
      if (FORBIDDEN_KEYS.has(deviceId)) continue
      if (!isPlainObject(rawSetting) || typeof rawSetting['enabled'] !== 'boolean') continue
      const devMap = ensureDeviceOverrideMap(candidate, deviceId)
      if (!Object.prototype.hasOwnProperty.call(devMap, 'engine:agy')) {
        devMap['engine:agy'] = {
          mode: 'custom',
          fields: { enabled: rawSetting['enabled'] },
        }
      }
    }
  }

  // 3. 迁移 engineAutoUpdate -> engineUpdate
  if (candidate['engineUpdate'] === undefined && legacyEngineAutoUpdate !== undefined) {
    const autoUpdate = Boolean(legacyEngineAutoUpdate['enabled'])
    const byEngine = isPlainObject(legacyEngineAutoUpdate['byEngine'])
      ? legacyEngineAutoUpdate['byEngine']
      : undefined
    const dshDistTag = isPlainObject(byEngine?.['dsh']) ? byEngine['dsh']['distTag'] : undefined
    candidate['engineUpdate'] = {
      autoUpdate,
      ...(isEngineNpmDistTag(dshDistTag) ? { dshChannel: dshDistTag } : {}),
    }
  }

  // 4. 迁移 hostAgent.dreamModelSelection -> hostAgent.dreamModel
  if (isPlainObject(candidate['hostAgent'])) {
    const hostAgent = candidate['hostAgent']
    if (hostAgent['dreamModel'] === undefined && hostAgent['dreamModelSelection'] !== undefined) {
      hostAgent['dreamModel'] = hostAgent['dreamModelSelection']
    }
    delete hostAgent['dreamModelSelection']
  }

  // 5. 清理 instructions.byEngine
  if (isPlainObject(candidate['instructions'])) {
    delete candidate['instructions']['byEngine']
  }

  // 6. 归一 skills / mcp 的 onlyDevice -> onlyDevices，并剥离已下线引擎键
  for (const listKey of ['skills', 'mcp'] as const) {
    const list = candidate[listKey]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!isPlainObject(item)) continue
      normalizeOnlyDeviceField(item)
      deleteRetiredEngineKeys(item['engines'])
    }
  }

  if (Array.isArray(candidate['skillSources'])) {
    for (const source of candidate['skillSources']) {
      if (isPlainObject(source)) {
        deleteRetiredEngineKeys(source['defaultEngines'])
      }
    }
  }

  // 7. 迁移 deviceOverrides
  const overridesRoot = candidate['deviceOverrides']
  if (isPlainObject(overridesRoot)) {
    for (const rawMap of Object.values(overridesRoot)) {
      if (!isPlainObject(rawMap)) continue
      for (const itemKey of Object.keys(rawMap)) {
        if (
          itemKey === 'model' ||
          itemKey.startsWith('agent:') ||
          itemKey.startsWith('builtinSkill:') ||
          itemKey === 'engineAuth:opencode' ||
          itemKey === 'engineAuth:omo'
        ) {
          delete rawMap[itemKey]
          continue
        }
        if (itemKey === 'engineAuth:codex' || itemKey === 'engineAuth:dsh') {
          const targetKey = `engine:${itemKey.slice('engineAuth:'.length)}`
          const rawOverride = rawMap[itemKey]
          delete rawMap[itemKey]
          if (!Object.prototype.hasOwnProperty.call(rawMap, targetKey) && isPlainObject(rawOverride)) {
            const migratedOverride: Record<string, unknown> = { mode: rawOverride['mode'] }
            if (isPlainObject(rawOverride['fields'])) {
              const fields = { ...rawOverride['fields'] }
              if (fields['authMode'] === undefined && fields['mode'] !== undefined) {
                fields['authMode'] = fields['mode']
              }
              delete fields['mode']
              migratedOverride['fields'] = fields
            }
            rawMap[targetKey] = migratedOverride
          }
          continue
        }
        const rawOverride = rawMap[itemKey]
        if (!isPlainObject(rawOverride) || !isPlainObject(rawOverride['fields'])) continue
        const fields = rawOverride['fields']
        deleteRetiredEngineKeys(fields['engines'])
        delete fields['onlyDevice']
        if (itemKey.startsWith('skill:') && isPlainObject(fields['env'])) {
          const env = fields['env']
          for (const [envKey, envVal] of Object.entries(env)) {
            if (envVal === null) delete env[envKey]
          }
          if (Object.keys(env).length === 0) {
            delete fields['env']
          }
        }
      }
    }
  }

  // 8. 静默删除已废弃顶层字段
  for (const key of LEGACY_TOP_LEVEL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(candidate, key)) {
      delete candidate[key]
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
  migrateLegacyAgentConfig(candidate)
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
 * Zero-Hub NS2 持久层前向兼容与存量迁移解析器：
 * - 先尝试严格 `agentConfigSchema`；
 * - 若为旧版 NS2 配置，执行无损归一化迁移；
 * - 若包含高版本新增的未知扩展字段，仅剥离这些未知扩展键并严格校验其余全部已知字段；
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
