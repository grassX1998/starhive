import type { AgentPluginDescriptor, EngineName } from '@starhive/protocol'

import type { IconName } from '../../../icons'

/** Web 侧 Agent 插件注册契约：由 `descriptor` 声明式驱动。 */
export interface WebAgentPlugin<TId extends EngineName = EngineName> {
  readonly descriptor: AgentPluginDescriptor<TId>
  readonly icon: IconName
}
