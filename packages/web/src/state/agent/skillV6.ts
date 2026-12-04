import {
  isSkillSourceSubscribedOnDevice,
  isSkillSubscribedOnDevice,
  skillTargetDevices,
  type AgentConfig,
  type DeviceOverride,
  type Skill,
  type SkillEnvOverrideValue,
  type SkillEnvValue,
} from '@starhive/protocol'

export function skillEnvSecretId(skillId: string, envKey: string, deviceId?: string): string {
  const safeKey = envKey.trim() || 'key'
  return deviceId !== undefined
    ? `skill.${skillId}.dev.${deviceId}.env.${safeKey}`
    : `skill.${skillId}.env.${safeKey}`
}

/** 更新某 Skill 仓库源的订阅设备列表（undefined = 所有设备，[] = 暂停下发）。 */
export function withSkillSourceDevices(
  config: AgentConfig,
  sourceId: string,
  devices: string[] | undefined,
): AgentConfig {
  const sources = config.skillSources ?? []
  return {
    ...config,
    skillSources: sources.map(source => {
      if (source.id !== sourceId) return source
      if (devices === undefined) {
        const { devices: _removed, ...rest } = source
        return rest
      }
      return { ...source, devices: [...new Set(devices)] }
    }),
  }
}

/** 更新某 Skill 仓库源的执行拉取节点（undefined = 自动选择主管理节点）。 */
export function withSkillSourceSyncDevice(
  config: AgentConfig,
  sourceId: string,
  syncDeviceId: string | undefined,
): AgentConfig {
  const sources = config.skillSources ?? []
  return {
    ...config,
    skillSources: sources.map(source => {
      if (source.id !== sourceId) return source
      if (syncDeviceId === undefined || syncDeviceId === '') {
        const { syncDeviceId: _removed, ...rest } = source
        return rest
      }
      return { ...source, syncDeviceId }
    }),
  }
}

/** 单设备视角快捷切换某仓库源对当前设备的订阅状态。 */
export function withSkillSourceDeviceSubscription(
  config: AgentConfig,
  sourceId: string,
  deviceId: string,
  subscribed: boolean,
  knownDeviceIds: readonly string[],
): AgentConfig {
  const source = (config.skillSources ?? []).find(item => item.id === sourceId)
  if (source === undefined) return config
  if (subscribed) {
    if (source.devices === undefined || source.devices.includes(deviceId)) return config
    return withSkillSourceDevices(config, sourceId, [...source.devices, deviceId])
  }
  if (source.devices === undefined) {
    const others = knownDeviceIds.filter(id => id !== deviceId)
    return withSkillSourceDevices(config, sourceId, others)
  }
  return withSkillSourceDevices(
    config,
    sourceId,
    source.devices.filter(id => id !== deviceId),
  )
}

/** 更新 Skill 的多设备生效范围（同时清理旧单设备字段 onlyDevice，保持零侵入）。 */
export function withSkillOnlyDevices(
  config: AgentConfig,
  skillId: string,
  onlyDevices: string[] | undefined,
): AgentConfig {
  return {
    ...config,
    skills: config.skills.map(skill => {
      if (skill.id !== skillId) return skill
      const { onlyDevice: _oldSingle, onlyDevices: _oldMulti, ...rest } = skill
      if (onlyDevices === undefined || onlyDevices.length === 0) return rest
      return { ...rest, onlyDevices: [...new Set(onlyDevices)] }
    }),
  }
}

/** 一键将指定设备加入某 Skill 的订阅范围（必要时同步放开所属仓库源与 Skill 自身设备范围）。 */
export function withSubscribeDeviceToSkill(
  config: AgentConfig,
  skillId: string,
  deviceId: string,
): AgentConfig {
  const skill = config.skills.find(item => item.id === skillId)
  if (skill === undefined) return config
  let next = config
  if (skill.source !== undefined) {
    const source = (next.skillSources ?? []).find(item => item.id === skill.source!.sourceId)
    if (source !== undefined && !isSkillSourceSubscribedOnDevice(source, deviceId)) {
      next = withSkillSourceDevices(next, source.id, [...(source.devices ?? []), deviceId])
    }
  }
  const targets = skillTargetDevices(skill)
  if (targets !== undefined && !targets.includes(deviceId)) {
    next = withSkillOnlyDevices(next, skillId, [...targets, deviceId])
  }
  return next
}

/** 更新全局 Skill 的配套环境变量（空对象时删除 env 键，保持零侵入）。 */
export function withGlobalSkillEnv(
  config: AgentConfig,
  skillId: string,
  env: Record<string, SkillEnvValue> | undefined,
): AgentConfig {
  const hasEntries = env !== undefined && Object.keys(env).length > 0
  return {
    ...config,
    skills: config.skills.map(skill => {
      if (skill.id !== skillId) return skill
      if (!hasEntries) {
        const { env: _removed, ...rest } = skill
        return rest
      }
      return { ...skill, env }
    }),
  }
}

/**
 * 更新单设备视角下某 Skill 的单个 env 键覆写：
 * - 编辑/屏蔽/新增任意键时自动切入 `custom` 模式，并仅写入该键 diff；
 * - 传 `value = undefined` 表示删除该键覆写（复原全局继承或删除本机新增键）。
 */
export function withDeviceSkillEnvKey(
  config: AgentConfig,
  deviceId: string,
  skillId: string,
  envKey: string,
  value: SkillEnvOverrideValue | undefined,
): AgentConfig {
  const itemKey = `skill:${skillId}`
  const deviceMap = config.deviceOverrides[deviceId] ?? {}
  const current = deviceMap[itemKey]
  const baseFields: Record<string, unknown> =
    current?.mode === 'custom' && current.fields !== undefined ? { ...current.fields } : {}
  const prevEnv =
    (baseFields.env as Record<string, SkillEnvOverrideValue> | undefined) ?? {}
  const nextEnv: Record<string, SkillEnvOverrideValue> = { ...prevEnv }
  if (value === undefined) {
    delete nextEnv[envKey]
  } else {
    nextEnv[envKey] = value
  }
  if (Object.keys(nextEnv).length === 0) {
    delete baseFields.env
  } else {
    baseFields.env = nextEnv
  }

  const nextDeviceMap: Record<string, DeviceOverride> = { ...deviceMap }
  if (Object.keys(baseFields).length === 0 && current?.mode !== 'custom') {
    delete nextDeviceMap[itemKey]
  } else if (Object.keys(baseFields).length === 0 && value === undefined) {
    // 复原最后一个覆写键且没有其他 custom 字段时，自动回到 inherit，避免留下空壳覆写。
    delete nextDeviceMap[itemKey]
  } else {
    nextDeviceMap[itemKey] = { mode: 'custom', fields: baseFields }
  }

  const nextOverrides = { ...config.deviceOverrides }
  if (Object.keys(nextDeviceMap).length === 0) {
    delete nextOverrides[deviceId]
  } else {
    nextOverrides[deviceId] = nextDeviceMap
  }
  return { ...config, deviceOverrides: nextOverrides }
}

/** 在单设备视角下重命名一个本机新增的 env 键。 */
export function withRenamedDeviceSkillEnvKey(
  config: AgentConfig,
  deviceId: string,
  skillId: string,
  oldKey: string,
  newKey: string,
): AgentConfig {
  if (oldKey === newKey) return config
  const itemKey = `skill:${skillId}`
  const override = config.deviceOverrides[deviceId]?.[itemKey]
  const prevEnv = (override?.fields?.env as Record<string, SkillEnvOverrideValue> | undefined) ?? {}
  if (!(oldKey in prevEnv)) return config
  const val = prevEnv[oldKey]
  const withoutOld = withDeviceSkillEnvKey(config, deviceId, skillId, oldKey, undefined)
  return withDeviceSkillEnvKey(withoutOld, deviceId, skillId, newKey, val)
}

export type SkillEnvRowState = 'inherit' | 'override' | 'masked' | 'added'

export interface MergedSkillEnvRow {
  key: string
  state: SkillEnvRowState
  /** 生效值（masked 时展示被屏蔽的全局原值便于参考）。 */
  value: SkillEnvValue
}

/** 构造单设备视角下的 Skill 环境变量行视图（区分继承 / 覆写 / 已屏蔽 / 本机新增）。 */
export function buildDeviceSkillEnvRows(
  globalEnv: Record<string, SkillEnvValue> | undefined,
  overrideEnv: Record<string, SkillEnvOverrideValue> | undefined,
): MergedSkillEnvRow[] {
  const rows: MergedSkillEnvRow[] = []
  const seen = new Set<string>()
  for (const [key, globalVal] of Object.entries(globalEnv ?? {})) {
    seen.add(key)
    if (overrideEnv !== undefined && Object.prototype.hasOwnProperty.call(overrideEnv, key)) {
      const ov = overrideEnv[key]
      if (ov === null || ov === undefined) {
        rows.push({ key, state: 'masked', value: globalVal })
      } else {
        rows.push({ key, state: 'override', value: ov })
      }
    } else {
      rows.push({ key, state: 'inherit', value: globalVal })
    }
  }
  for (const [key, ov] of Object.entries(overrideEnv ?? {})) {
    if (seen.has(key) || ov === null) continue
    rows.push({ key, state: 'added', value: ov })
  }
  return rows
}

/** 查询某 Skill 在集群中存在非 inherit 覆写的设备列表。 */
export function skillOverriddenDevices(
  config: AgentConfig,
  skillId: string,
): Array<{ deviceId: string; mode: 'custom' | 'off' }> {
  const itemKey = `skill:${skillId}`
  const list: Array<{ deviceId: string; mode: 'custom' | 'off' }> = []
  for (const [deviceId, map] of Object.entries(config.deviceOverrides)) {
    const ov = map[itemKey]
    if (ov?.mode === 'custom' || ov?.mode === 'off') {
      list.push({ deviceId, mode: ov.mode })
    }
  }
  return list
}

export { isSkillSourceSubscribedOnDevice, isSkillSubscribedOnDevice, skillTargetDevices }
