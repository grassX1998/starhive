import type { AgentPluginDescriptor, EngineName, ProviderConfig } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { IconName } from '../../../icons'
import type { AgentPanelContext } from '../panels/shared'

export interface WebAgentPluginRenderProps {
  ctx: AgentPanelContext
  providers: readonly ProviderConfig[]
}

/**
 * Web 侧 Agent 插件注册契约：
 * 通用能力（版本管理、自动热更新、鉴权与默认模型、统一 AGENTS.md、内置 Skills、设备矩阵）
 * 由 `descriptor` 声明式驱动；各插件按需注册专属扩展面板与独立 Subagents 面板。
 */
export interface WebAgentPlugin<TId extends EngineName = EngineName> {
  readonly descriptor: AgentPluginDescriptor<TId>
  readonly icon: IconName
  /** 插件专属扩展配置区（如 OpenCode 的 small_model / omo-slim / dcp）。 */
  readonly ExtensionsSection?: (props: WebAgentPluginRenderProps) => ReactNode
  /** 该插件独立设计的 Subagents 管理视图（不支持 Subagents 的插件省略）。 */
  readonly SubagentsSection?: (props: WebAgentPluginRenderProps) => ReactNode
}
