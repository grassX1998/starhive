import type { AgentConfig, EngineUseMap, SkillRepoSource } from '@starhive/protocol'

export function defaultSkillSourceEngines(): EngineUseMap {
  return {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
    dsh: { enabled: true },
    agy: { enabled: true },
  }
}

export function skillSourceTokenSecretId(sourceId: string): string {
  return `skill-source.${sourceId}.token`
}

export function nextSkillSourceId(config: AgentConfig, base = 'skills-repo'): string {
  const existing = new Set((config.skillSources ?? []).map(item => item.id))
  if (!existing.has(base)) return base
  let index = 2
  while (existing.has(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

export interface NewSkillSourceOptions {
  /** 单设备视角下新建专属仓库源时，自动预填订阅设备与执行拉取节点为该设备。 */
  deviceId?: string
}

/** 判断某 Git 仓库源是否为指定设备的专属源（仅订阅当前这一台设备）。 */
export function isDeviceExclusiveSkillSource(
  source: Pick<SkillRepoSource, 'devices'>,
  deviceId: string,
): boolean {
  return Array.isArray(source.devices) && source.devices.length === 1 && source.devices[0] === deviceId
}

export function withNewSkillSource(
  config: AgentConfig,
  options?: NewSkillSourceOptions,
): { config: AgentConfig; id: string } {
  const id = nextSkillSourceId(config)
  const deviceId = options?.deviceId
  const created: SkillRepoSource = {
    id,
    name: id,
    url: '',
    subdir: 'skills',
    auth: { type: 'ssh' },
    defaultEngines: defaultSkillSourceEngines(),
    ...(deviceId !== undefined && deviceId !== ''
      ? { devices: [deviceId], syncDeviceId: deviceId }
      : {}),
  }
  return {
    id,
    config: {
      ...config,
      skillSources: [...(config.skillSources ?? []), created],
    },
  }
}

export function withUpdatedSkillSource(
  config: AgentConfig,
  sourceId: string,
  updater: (source: SkillRepoSource) => SkillRepoSource,
): AgentConfig {
  const list = config.skillSources ?? []
  return {
    ...config,
    skillSources: list.map(item => (item.id === sourceId ? updater(item) : item)),
  }
}

export function withoutSkillSource(config: AgentConfig, sourceId: string): AgentConfig {
  const remaining = (config.skillSources ?? []).filter(item => item.id !== sourceId)
  const removedSkillIds = new Set(
    config.skills.filter(skill => skill.source?.sourceId === sourceId).map(skill => skill.id),
  )
  const nextSkills =
    removedSkillIds.size > 0
      ? config.skills.filter(skill => !removedSkillIds.has(skill.id))
      : config.skills

  let nextDeviceOverrides = config.deviceOverrides
  if (removedSkillIds.size > 0) {
    const cleaned: AgentConfig['deviceOverrides'] = {}
    for (const [deviceId, overrides] of Object.entries(config.deviceOverrides)) {
      const entries = Object.entries(overrides).filter(([key]) => {
        if (!key.startsWith('skill:')) return true
        return !removedSkillIds.has(key.slice('skill:'.length))
      })
      if (entries.length > 0) {
        cleaned[deviceId] = Object.fromEntries(entries)
      }
    }
    nextDeviceOverrides = cleaned
  }

  if (remaining.length === 0) {
    const { skillSources: _removed, ...rest } = config
    return { ...rest, skills: nextSkills, deviceOverrides: nextDeviceOverrides }
  }
  return {
    ...config,
    skills: nextSkills,
    deviceOverrides: nextDeviceOverrides,
    skillSources: remaining,
  }
}

/**
 * 从浏览器上传的 `File` 提取安全相对路径：
 * - 普通文件上传：取 `file.name`；
 * - 文件夹上传（`webkitRelativePath` 如 `my-skill/scripts/run.py`）：去掉顶层目录前缀保留 `scripts/run.py`。
 */
export function inferSkillRelativePath(file: File): string {
  const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath
  if (typeof rel === 'string' && rel.trim() !== '') {
    const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '')
    const segments = normalized.split('/').filter(part => part.length > 0 && part !== '.' && part !== '..')
    if (segments.length >= 2) {
      return segments.slice(1).join('/')
    }
    if (segments.length === 1) return segments[0]!
  }
  return file.name.replace(/\\/g, '/').replace(/^\/+/, '')
}

/** 校验 Skill 附件相对路径是否合法（对齐协议 `safeRelativePathSchema`）。 */
export function isValidSkillRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 4096) return false
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false
  const parts = path.split('/')
  return parts.every(part => part.length > 0 && part !== '.' && part !== '..')
}

/** 根据路径目录与扩展名自动推断附件是否应设为可执行。 */
export function isLikelyExecutableSkillFile(relativePath: string): boolean {
  if (/(^|\/)scripts\//i.test(relativePath)) return true
  return /\.(sh|bash|zsh|py|mjs|cjs|rb|pl)$/i.test(relativePath)
}
