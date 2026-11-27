import { ENGINE_LOCK } from '../engines.js'
import {
  ENGINE_COMPAT_REASONS,
  type AgentCompatItemView,
  type AgentConfigItemKind,
  type EngineCompatResult,
  type ManagedAgentPluginDescriptor,
} from './types.js'

export const CLAUDE_AGENT_PLUGIN: ManagedAgentPluginDescriptor<'claude'> = {
  id: 'claude',
  label: 'Claude',
  shortLabel: 'Claude',
  description: 'Anthropic Claude Code 引擎（Broker 统一托管版本与安装），支持原生 Plan 模式、工具受限 Subagents、Skills 与 MCP。',
  icon: 'claude',
  lifecycle: {
    kind: 'managed',
    binary: 'claude',
    updateArgs: ['update'],
    updateCommandDisplay: 'claude update',
    npmPackages: {
      'linux-x64': {
        pkg: '@anthropic-ai%2Fclaude-code-linux-x64',
        versionSuffix: '',
        bin: 'package/claude',
      },
      'darwin-arm64': {
        pkg: '@anthropic-ai%2Fclaude-code-darwin-arm64',
        versionSuffix: '',
        bin: 'package/claude',
      },
      'darwin-x64': {
        pkg: '@anthropic-ai%2Fclaude-code-darwin-x64',
        versionSuffix: '',
        bin: 'package/claude',
      },
    },
    defaultLock: ENGINE_LOCK.claude,
    supportsArbitraryVersion: true,
  },
  auth: {
    modes: ['provider', 'subscription'],
    defaultMode: 'provider',
    loginCommand: 'claude auth login',
    subscriptionModelPresets: [
      { value: 'sonnet', label: 'Claude Sonnet（自动最新 · sonnet）' },
      { value: 'opus', label: 'Claude Opus（自动最新 · opus）' },
      { value: 'haiku', label: 'Claude Haiku（自动最新 · haiku）' },
      { value: 'claude-opus-4-6', label: 'Claude Opus 4.6 (claude-opus-4-6)' },
      { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (claude-sonnet-4-6)' },
      { value: 'claude-haiku-4-5', label: 'Claude Haiku 4.5 (claude-haiku-4-5)' },
    ],
  },
  protocols: ['anthropic-messages'],
  capabilities: {
    instructions: {
      delivery: 'file',
      targetDisplay: 'CLAUDE.md',
      targetFiles: ['CLAUDE.md'],
      supportsPerAgentAppend: true,
    },
    skills: {
      delivery: 'directory',
      targetDisplay: 'skills/<name>/SKILL.md',
      supportsUserSkills: true,
      supportsBuiltinSkills: true,
    },
    mcp: {
      delivery: 'file',
      supportedTransports: ['stdio', 'http', 'sse'],
      supportsCwd: false,
      supportsTimeout: false,
      targetDisplay: 'mcp.json（stdio · http · sse）',
    },
    subagents: {
      supported: true,
      schemaKind: 'claude-md',
      supportsToolRestriction: true,
      targetDisplay: 'agents/<name>.md（支持工具白名单）',
    },
    extensions: [],
  },
  builtinSkillAdapter: {
    referenceSkillFile: true,
  },
  compat(kind: AgentConfigItemKind, item: AgentCompatItemView): EngineCompatResult {
    if (kind === 'mcp' && item.transport?.type === 'stdio' && item.transport.cwd !== undefined) {
      return { level: 'partial', reasons: [ENGINE_COMPAT_REASONS.claudeMcpCwd] }
    }
    return { level: 'full', reasons: [] }
  },
}
