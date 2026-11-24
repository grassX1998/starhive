import {
  SYSTEM_SKILLS,
  isManagedEngine,
  type AgentText,
  type ChatEngine,
  type EffectiveAgentConfig,
  type Skill,
  type SystemSkillDefinition,
} from '@starhive/protocol'

import { safeName } from './naming.js'

export interface RenderedFile {
  /** 相对配置目录的 POSIX 路径。 */
  path: string
  data: Buffer
  /** 是否保留可执行位。 */
  executable: boolean
}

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

export function engineInstructionsFromBlobs(
  config: EffectiveAgentConfig,
  engine: ChatEngine,
  blobs: ReadonlyMap<string, Buffer>,
): string {
  const parts: string[] = [textOf(config.instructions.text, blobs)]
  if (config.instructions.deviceAppend !== undefined) {
    parts.push(textOf(config.instructions.deviceAppend, blobs))
  }
  // agy 只用全局正文（A3），不读 instructions.byEngine。
  const append = isManagedEngine(engine) ? config.instructions.byEngine?.[engine]?.append : undefined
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
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${body}\n`
}

/** 注入系统内置 Skills（若用户未定义同名 skill），避免与用户配置互相覆盖。 */
export function appendSystemSkills(
  files: RenderedFile[],
  existingNames: readonly string[],
  systemSkills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
): number {
  const taken = new Set(existingNames.map(name => name.toLowerCase()))
  let added = 0
  for (const sys of systemSkills) {
    const name = safeName(sys.name)
    if (taken.has(name.toLowerCase())) continue
    taken.add(name.toLowerCase())
    files.push({
      path: `skills/${name}/SKILL.md`,
      data: Buffer.from(skillMarkdown(sys, sys.body), 'utf8'),
      executable: false,
    })
    added += 1
  }
  return added
}

export function withSystemSkillInstructions(base: string, engine: ChatEngine): string {
  const briefs = SYSTEM_SKILLS.map(skill =>
    engine === 'agy' ? skill.agyInstructionBrief : skill.instructionBrief,
  )
  return joinInstructions([base, ...briefs])
}
