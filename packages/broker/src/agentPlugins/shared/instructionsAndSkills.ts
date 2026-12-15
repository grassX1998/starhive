import {
  SYSTEM_SKILLS,
  isBuiltinSkillEnabledInEffective,
  renderSystemSkillBrief,
  yamlQuotedString,
  type AgentText,
  type ChatEngine,
  type EffectiveAgentConfig,
  type Skill,
  type SystemSkillDefinition,
} from '@starhive/protocol'

import { safeName, uniqueSafeNames } from '../../shared/naming.js'
import type { RenderedFile } from '../types.js'

export function textOf(value: AgentText | undefined, blobs: ReadonlyMap<string, Buffer>): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  const content = blobs.get(value.blob)
  if (content === undefined) {
    throw new Error(`missing blob ${value.blob} while rendering engine config`)
  }
  if (content.byteLength !== value.size) {
    throw new Error(`blob ${value.blob} size mismatch while rendering engine config`)
  }
  return content.toString('utf8')
}

export function joinInstructions(parts: readonly string[]): string {
  return parts.filter(part => part.length > 0).join('\n\n')
}

/**
 * 统一 AGENTS.md 合成管线：所有已注册插件（含系统引擎）均支持
 * 「统一正文 + 设备追加 + 按插件追加」。
 */
export function engineInstructionsFromBlobs(
  config: EffectiveAgentConfig,
  engine: ChatEngine,
  blobs: ReadonlyMap<string, Buffer>,
): string {
  const parts: string[] = [textOf(config.instructions.text, blobs)]
  if (config.instructions.deviceAppend !== undefined) {
    parts.push(textOf(config.instructions.deviceAppend, blobs))
  }
  const append = config.instructions.byEngine?.[engine]?.append
  if (append !== undefined) parts.push(textOf(append, blobs))
  return joinInstructions(parts)
}

export function skillFiles(skill: Skill, blobs: ReadonlyMap<string, Buffer>): RenderedFile[] {
  const files: RenderedFile[] = []
  for (const file of skill.files) {
    const content = blobs.get(file.sha256)
    if (content === undefined) {
      throw new Error(`missing skill file blob ${file.sha256}`)
    }
    files.push({ path: file.path, data: content, executable: file.executable })
  }
  return files
}

export function skillMarkdown(skill: Pick<Skill, 'name' | 'description'>, body: string): string {
  return `---\nname: ${yamlQuotedString(skill.name)}\ndescription: ${yamlQuotedString(skill.description)}\n---\n\n${body}\n`
}

/** 注入已启用的系统内置 Skills（若用户未定义同名 skill），避免与用户配置互相覆盖。 */
export function appendSystemSkills(
  files: RenderedFile[],
  existingNames: readonly string[],
  systemSkills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
  skillsRoot = 'skills',
): number {
  const taken = new Set(existingNames.map(name => name.toLowerCase()))
  let added = 0
  for (const sys of systemSkills) {
    const name = safeName(sys.name)
    if (taken.has(name.toLowerCase())) continue
    taken.add(name.toLowerCase())
    files.push({
      path: `${skillsRoot}/${name}/SKILL.md`,
      data: Buffer.from(skillMarkdown(sys, sys.body), 'utf8'),
      executable: false,
    })
    added += 1
  }
  return added
}

/** 筛选对指定 Agent 插件启用的内置 Skills（遵循 agentConfig.v4 `builtinSkills` 开关）。 */
export function enabledSystemSkillsFor(
  config: Pick<EffectiveAgentConfig, 'builtinSkills'>,
  engine: ChatEngine,
  systemSkills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
): SystemSkillDefinition[] {
  return systemSkills.filter(skill => isBuiltinSkillEnabledInEffective(config, skill.id, engine))
}

export interface SystemSkillInstructionOptions {
  includeTaskScoped?: boolean
}

/** 统一拼接已启用内置 Skills 的插件适配指令引导（默认跳过仅限 Task 会话的内置 Skill）。 */
export function withSystemSkillInstructions(
  base: string,
  engine: ChatEngine,
  config?: Pick<EffectiveAgentConfig, 'builtinSkills'>,
  systemSkills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
  options?: SystemSkillInstructionOptions,
): string {
  const activeSkills = (
    config === undefined ? systemSkills : enabledSystemSkillsFor(config, engine, systemSkills)
  ).filter(skill => options?.includeTaskScoped === true || skill.sessionScope !== 'task')
  const briefs = activeSkills.map(skill => renderSystemSkillBrief(skill, engine))
  return joinInstructions([base, ...briefs])
}

/** 渲染仅在 STARHIVE_TASK_MODE=1 会话条件注入的内置 Skill 引导（被配置停用时返回空串）。 */
export function renderTaskScopedSkillBriefs(
  engine: ChatEngine,
  config: Pick<EffectiveAgentConfig, 'builtinSkills'> | null,
  systemSkills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
): string {
  const taskSkills = systemSkills.filter(skill => skill.sessionScope === 'task')
  const active =
    config === null ? taskSkills : enabledSystemSkillsFor(config, engine, taskSkills)
  return joinInstructions(active.map(skill => renderSystemSkillBrief(skill, engine)))
}

/** 渲染某目录型插件的用户 Skills 与已启用内置 Skills，返回写入的内置 Skill 数量。 */
export function renderDirectorySkills(
  files: RenderedFile[],
  config: EffectiveAgentConfig,
  engine: ChatEngine,
  blobs: ReadonlyMap<string, Buffer>,
  skillsRoot = 'skills',
): { userCount: number; systemCount: number } {
  const enabledSkills = config.skills.filter(skill => skill.engines[engine]?.enabled === true)
  const skillNames = uniqueSafeNames(enabledSkills.map(skill => skill.name))
  enabledSkills.forEach((skill, index) => {
    const name = skillNames[index] ?? safeName(skill.name)
    files.push({
      path: `${skillsRoot}/${name}/SKILL.md`,
      data: Buffer.from(skillMarkdown(skill, textOf(skill.body, blobs)), 'utf8'),
      executable: false,
    })
    for (const file of skillFiles(skill, blobs)) {
      files.push({
        path: `${skillsRoot}/${name}/${file.path}`,
        data: file.data,
        executable: file.executable,
      })
    }
  })
  const activeSystem = enabledSystemSkillsFor(config, engine)
  const systemCount = appendSystemSkills(files, skillNames, activeSystem, skillsRoot)
  return { userCount: enabledSkills.length, systemCount }
}
