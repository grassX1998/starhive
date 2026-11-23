import type {
  ChatCatalogAgent,
  ChatCatalogCommand,
  ChatCatalogMcp,
  ChatCatalogSkill,
} from '@starhive/protocol'

import type { AdapterCatalog, AdapterEvent } from '../../contracts.js'
import { isObject, mcpState, mcpToolCount, stringArray, stringField } from './helpers.js'
import { CLAUDE_CATALOG_FEATURES, type CommandEntry } from './types.js'

/** 仅支持交互式终端 TUI、在 headless stream-json 模式下不可用或会报错退出的内置命令。 */
const HEADLESS_UNSUPPORTED_COMMANDS = new Set([
  'resume',
  'login',
  'logout',
  'vim',
  'theme',
  'terminal-setup',
  'exit',
  'quit',
])

/** 管理 Claude chat.v3 catalog 缓存、去重发布与模型/命令/Skill/Agent/MCP 增量更新。 */
export class ClaudeCatalogStore {
  private readonly commandEntries = new Map<string, CommandEntry>()
  private readonly terminalCommands = new Set<string>()
  private readonly agentEntries = new Map<string, ChatCatalogAgent>()
  private readonly skillSources = new Map<string, ChatCatalogSkill['source']>()
  private skillNames: string[] = []
  mcpServers: ChatCatalogMcp[] = []
  currentModel: string | undefined
  queueCancelSupported = false
  private lastCatalogJson = ''

  constructor(private readonly emit: (event: AdapterEvent) => void) {}

  buildCatalog(): AdapterCatalog {
    const skills: ChatCatalogSkill[] = this.skillNames
      .map(name => {
        const command = this.commandEntries.get(name)
        const source = this.skillSources.get(name)
        return {
          name: name.slice(0, 128),
          ...(command?.description !== undefined
            ? { description: command.description.slice(0, 2_000) }
            : {}),
          ...(source !== undefined ? { source } : {}),
        }
      })
      .slice(0, 256)
    const skillNames = new Set(skills.map(skill => skill.name))
    const commands: ChatCatalogCommand[] = []
    for (const entry of this.commandEntries.values()) {
      const lower = entry.name.toLowerCase()
      if (this.terminalCommands.has(lower) || HEADLESS_UNSUPPORTED_COMMANDS.has(lower)) continue
      commands.push({
        name: entry.name.slice(0, 128),
        ...(entry.description !== undefined
          ? { description: entry.description.slice(0, 2_000) }
          : {}),
        ...(entry.argumentHint !== undefined ? { args: entry.argumentHint.slice(0, 2_000) } : {}),
        ...(entry.builtin === true
          ? { source: 'builtin' as const }
          : skillNames.has(entry.name)
            ? { source: 'skill' as const }
            : {}),
      })
    }
    return {
      features: this.queueCancelSupported
        ? [...CLAUDE_CATALOG_FEATURES, 'queueCancel' as const]
        : [...CLAUDE_CATALOG_FEATURES],
      commands: commands.slice(0, 256),
      ...(this.currentModel !== undefined
        ? { current: { model: this.currentModel.slice(0, 200) } }
        : {}),
      agents: [...this.agentEntries.values()].slice(0, 256),
      skills,
      mcp: this.mcpServers.slice(0, 256),
    }
  }

  emitCatalog(): void {
    const catalog = this.buildCatalog()
    const json = JSON.stringify(catalog)
    if (json === this.lastCatalogJson) return
    this.lastCatalogJson = json
    this.emit({ type: 'catalog', catalog })
  }

  setTerminalCommands(value: unknown): void {
    const names = stringArray(value)
    if (names.length === 0) return
    this.terminalCommands.clear()
    for (const name of names) this.terminalCommands.add(name.toLowerCase())
  }

  setRichCommands(commands: unknown[]): void {
    this.commandEntries.clear()
    for (const raw of commands) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      this.commandEntries.set(name, {
        name,
        ...(stringField(raw, 'description') !== undefined
          ? { description: stringField(raw, 'description')! }
          : {}),
        ...(stringField(raw, 'argumentHint') !== undefined
          ? { argumentHint: stringField(raw, 'argumentHint')! }
          : {}),
        ...(raw['builtin'] === true ? { builtin: true } : {}),
      })
    }
  }

  mergeCommandNames(names: string[]): void {
    for (const name of names) {
      if (name.length === 0 || this.commandEntries.has(name)) continue
      this.commandEntries.set(name, { name })
    }
  }

  setSkillNames(names: string[]): void {
    const next: string[] = []
    const seen = new Set<string>()
    for (const name of names) {
      if (name.length === 0 || seen.has(name)) continue
      seen.add(name)
      next.push(name)
    }
    this.skillNames = next
  }

  mergeAgentObjects(agents: unknown[]): void {
    for (const raw of agents) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      this.agentEntries.set(name, {
        name: name.slice(0, 128),
        ...(stringField(raw, 'description') !== undefined
          ? { description: stringField(raw, 'description')!.slice(0, 2_000) }
          : {}),
      })
    }
  }

  mergeAgentNames(names: string[]): void {
    for (const name of names) {
      if (name.length === 0 || this.agentEntries.has(name)) continue
      this.agentEntries.set(name, { name: name.slice(0, 128) })
    }
  }

  applyModel(value: unknown): void {
    if (typeof value !== 'string' || value.length === 0 || value === '*') return
    const model = value.slice(0, 200)
    if (model === this.currentModel) return
    this.currentModel = model
    this.emit({ type: 'model_changed', model })
  }

  enrichSkills(value: unknown): void {
    if (!isObject(value) || !Array.isArray(value['skillFrontmatter'])) return
    let changed = false
    for (const raw of value['skillFrontmatter']) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      const rawSource = stringField(raw, 'source')
      if (rawSource === undefined) continue
      const source: ChatCatalogSkill['source'] = rawSource === 'built-in' ? 'global' : 'device'
      if (this.skillSources.get(name) === source) continue
      this.skillSources.set(name, source)
      changed = true
    }
    if (changed) this.emitCatalog()
  }

  /** 返回 MCP 列表是否变化。needs-auth 不公布：映射为 failed 并说明不支持 OAuth。 */
  applyMcpStatus(payload: Record<string, unknown>): boolean {
    const rows = payload['mcpServers']
    if (!Array.isArray(rows)) return false
    const next: ChatCatalogMcp[] = []
    for (const raw of rows) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      const rawStatus = raw['status']
      const state = mcpState(rawStatus)
      if (state === undefined) continue
      const tools = mcpToolCount(raw)
      const rawError = stringField(raw, 'error')
      const error =
        rawStatus === 'needs-auth'
          ? `不支持 OAuth 认证${rawError !== undefined ? `：${rawError}` : ''}`
          : rawError
      next.push({
        name: name.slice(0, 128),
        state,
        ...(tools !== undefined ? { tools } : {}),
        ...(error !== undefined ? { error: error.slice(0, 4_000) } : {}),
      })
    }
    const json = JSON.stringify(next)
    if (json === JSON.stringify(this.mcpServers)) return false
    this.mcpServers = next
    return true
  }
}
