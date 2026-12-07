import {
  mergePreservedAgentConfigUnknownFields,
  parseStoredAgentConfig,
  type AgentConfig,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { AgentConfigManager } from './manager.js'
import type { GitSkillRepoSyncInput, GitSkillRepoSyncOutput } from './skillRepoSync.js'
import type { SkillSourcePeerTransport } from './skillSyncRemote.js'

export const REMOTE_PRECONDITION_ERROR_CODES = new Set([
  'BROKER_DISCONNECTED',
  'CONFLICT',
  'UNSUPPORTED_BY_DEVICE',
  'UNAUTHORIZED',
  'NOT_FOUND',
])

export interface WorkspaceAgentConfigServiceOptions {
  workspace: WorkspaceRuntime
  agentConfigManager: AgentConfigManager | null
  /** Git Skill 仓库本地浅克隆缓存目录（默认 `<root>/state/skill-repos`）。 */
  skillRepoCacheRoot?: string
  /** 可选注入：自定义 Git Skill 同步执行器（测试用）。 */
  syncSkillRepo?: (input: GitSkillRepoSyncInput) => Promise<GitSkillRepoSyncOutput>
  /** 可选注入：跨节点 Skill 仓库同步与在线节点探测传输层。 */
  getPeerTransport?: () => SkillSourcePeerTransport | null
  /** 自动同步轮询检查周期（毫秒，默认 60s）。 */
  autoSyncPollMs?: number
  /** 本地 apply 成功后回调（通知 ChatManager 刷新运行时或按需热重启空闲 host）。 */
  onApplied?: () => void
  logger?: Logger
  now?: () => Date
}

const EMPTY_UPDATED_AT = '1970-01-01T00:00:00.000Z'

export type StoredWorkspaceAgentConfigState =
  | { kind: 'empty'; config: AgentConfig }
  | { kind: 'ok'; config: AgentConfig; raw: unknown; hasUnknownFields: boolean }
  | { kind: 'incompatible'; error: string }

export function emptyWorkspaceAgentConfig(): AgentConfig {
  return {
    rev: 0,
    updatedAt: EMPTY_UPDATED_AT,
    model: {
      name: 'Default',
      baseUrl: 'https://api.anthropic.com',
      keySecret: { secretId: 'model' },
      defaultModels: {},
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {},
  }
}

export function readStoredWorkspaceAgentConfig(raw: unknown): StoredWorkspaceAgentConfigState {
  if (raw === undefined) return { kind: 'empty', config: emptyWorkspaceAgentConfig() }
  const parsed = parseStoredAgentConfig(raw)
  if (!parsed.ok) return { kind: 'incompatible', error: parsed.error }
  return {
    kind: 'ok',
    config: parsed.config,
    raw,
    hasUnknownFields: parsed.hasUnknownFields,
  }
}

export function incompatibleWorkspaceAgentConfigError(detail: string): BrokerRequestError {
  return new BrokerRequestError(
    'PROTOCOL_UNSUPPORTED',
    `当前节点版本过旧，无法解析工作区中的 Agent 配置（${detail}），已阻断写入以防覆盖，请先升级本节点`,
  )
}

export function preparePersistedWorkspaceAgentConfig(
  nextConfig: AgentConfig,
  state: StoredWorkspaceAgentConfigState,
): AgentConfig | Record<string, unknown> {
  return state.kind === 'ok' && state.hasUnknownFields
    ? mergePreservedAgentConfigUnknownFields(nextConfig, state.raw)
    : nextConfig
}
