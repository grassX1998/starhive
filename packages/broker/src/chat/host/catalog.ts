import {
  CHAT_CATALOG_FEATURES,
  isChatCommandDenied,
  isSystemEngine,
  type ChatCatalogCurrent,
  type ChatCatalogMcp,
  type ChatCatalogModel,
  type ChatCatalogResponse,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type { AdapterCatalog, EngineAdapter, EngineRuntime } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import type { ChatMeta, ReconstructedChat } from '../log.js'
import { CHAT_TERMINAL_ONLY_COMMANDS, CHAT_TYPED_OP_COMMANDS } from './types.js'

export interface HostCatalogContext {
  logger: Logger
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  getRuntime: () => EngineRuntime | null
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
  onCatalogUpdated: () => Promise<void>
}

/** 会话级能力目录（catalog）缓存、刷新与协议投影。 */
export class HostCatalogState {
  private adapterCatalog: AdapterCatalog | null = null

  constructor(private readonly ctx: HostCatalogContext) {}

  getCatalog(): AdapterCatalog | null {
    return this.adapterCatalog
  }

  hasCatalog(): boolean {
    return this.adapterCatalog !== null
  }

  setCatalogMcp(servers: ChatCatalogMcp[]): void {
    this.adapterCatalog = { ...(this.adapterCatalog ?? {}), mcp: servers }
  }

  currentFeatures(): ReadonlySet<string> {
    const allowed = CHAT_CATALOG_FEATURES as readonly string[]
    return new Set((this.adapterCatalog?.features ?? []).filter(item => allowed.includes(item)))
  }

  /** adapter 推来 catalog：缓存；首次之后变化时写 catalog_changed 提示 Web 重新拉取。 */
  async handleAdapterCatalog(catalog: AdapterCatalog): Promise<void> {
    const previous = this.adapterCatalog
    this.adapterCatalog = catalog
    await this.ctx.onCatalogUpdated()
    if (previous === null) return
    if (JSON.stringify(previous) === JSON.stringify(catalog)) return
    await this.ctx.record({ type: 'catalog_changed' })
  }

  async ensureAdapterCatalog(): Promise<void> {
    if (this.adapterCatalog !== null) return
    const adapter = this.ctx.getAdapter()
    if (adapter?.catalog === undefined) return
    try {
      this.adapterCatalog = await adapter.catalog()
    } catch (error) {
      this.ctx.logger.warn(`adapter catalog failed: ${(error as Error).message}`)
    }
  }

  /** 合成 `chat.catalog` 响应（V6）。 */
  async buildCatalog(): Promise<ChatCatalogResponse> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    const adapter = this.ctx.getAdapter()
    if (adapter?.catalog !== undefined) {
      try {
        this.adapterCatalog = await adapter.catalog()
      } catch (error) {
        this.ctx.logger.warn(`adapter catalog failed: ${(error as Error).message}`)
      }
    }
    const catalog = this.adapterCatalog ?? {}
    const state = this.ctx.getState()
    const runtime = this.ctx.getRuntime()
    const model = state?.model?.model ?? runtime?.model
    const allowed = CHAT_CATALOG_FEATURES as readonly string[]
    const features = (catalog.features ?? [])
      .filter(feature => allowed.includes(feature))
      .slice(0, 64)
    const commands = (catalog.commands ?? [])
      .filter(
        command =>
          !isChatCommandDenied(command.name) &&
          !CHAT_TERMINAL_ONLY_COMMANDS.has(command.name.toLowerCase()) &&
          !CHAT_TYPED_OP_COMMANDS.has(command.name.toLowerCase()),
      )
      .slice(0, 256)
    const current: ChatCatalogCurrent = {
      model: model ?? catalog.current?.model ?? 'default',
      ...(state?.model?.variant !== undefined
        ? { variant: state.model.variant }
        : catalog.current?.variant !== undefined
          ? { variant: catalog.current.variant }
          : {}),
      ...(state?.model?.effort !== undefined
        ? { effort: state.model.effort }
        : catalog.current?.effort !== undefined
          ? { effort: catalog.current.effort }
          : {}),
      ...(state?.model?.thinking !== undefined
        ? { thinking: state.model.thinking }
        : catalog.current?.thinking !== undefined
          ? { thinking: catalog.current.thinking }
          : {}),
      ...(catalog.current?.agent !== undefined ? { agent: catalog.current.agent } : {}),
      mode: state?.mode ?? meta.mode,
    }
    return {
      configRev: meta.configRev,
      features,
      commands,
      models: this.catalogModels(),
      current,
      agents: (catalog.agents ?? []).slice(0, 256),
      skills: (catalog.skills ?? []).slice(0, 256),
      mcp: (catalog.mcp ?? []).slice(0, 256),
    }
  }

  /** 合成 `chat.catalog.models`（V6/V7）：本对话绑定的运行时目录 + 默认模型。 */
  catalogModels(): ChatCatalogModel[] {
    const runtime = this.ctx.getRuntime()
    const meta = this.ctx.getMeta()
    const defaultModel = runtime?.model
    const result: ChatCatalogModel[] = []
    const seen = new Set<string>()
    const toCatalogModel = (
      entry: NonNullable<EngineRuntime['models']>[number],
      isDefault: boolean,
    ): ChatCatalogModel => ({
      id: entry.id,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.thinking !== undefined ? { thinking: entry.thinking } : {}),
      ...(entry.efforts !== undefined ? { efforts: entry.efforts } : {}),
      ...(entry.variants !== undefined ? { variants: entry.variants } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(isDefault ? { default: true } : {}),
    })
    if (defaultModel !== undefined) {
      const matchedDefault = runtime?.models?.find(entry => entry.id === defaultModel)
      result.push(
        matchedDefault !== undefined
          ? toCatalogModel(matchedDefault, true)
          : { id: defaultModel, default: true },
      )
      seen.add(defaultModel)
    }
    for (const entry of runtime?.models ?? []) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      result.push(toCatalogModel(entry, false))
    }
    if (meta !== null && isSystemEngine(meta.engine)) {
      for (const entry of this.adapterCatalog?.models ?? []) {
        if (seen.has(entry.id)) continue
        seen.add(entry.id)
        result.push({ ...entry })
      }
    }
    return result.slice(0, 256)
  }
}
