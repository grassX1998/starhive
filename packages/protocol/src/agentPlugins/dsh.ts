import {
  ENGINE_COMPAT_REASONS,
  type AgentCompatItemView,
  type AgentConfigItemKind,
  type EngineCompatResult,
  type ManagedAgentPluginDescriptor,
} from './types.js'

export const DSH_AGENT_PLUGIN: ManagedAgentPluginDescriptor<'dsh'> = {
  id: 'dsh',
  label: 'DeepSeek Harness',
  shortLabel: 'DSH',
  description:
    'DeepSeek Harness (dsh) 引擎，通过 ACP 协议接入，支持多协议 Provider 模型、自定义 Skills、Subagents 与 MCP。',
  icon: 'dsh',
  lifecycle: {
    kind: 'managed',
    binary: 'dsh',
    updateArgs: ['update'],
    updateCommandDisplay: 'dsh update',
    npmPackage: {
      packageName: '@deepseek-ai/dsh',
      encodedPackageName: '@deepseek-ai%2Fdsh',
      defaultDistTag: 'latest',
      distTags: ['latest', 'next', 'alpha'],
      bin: 'dsh',
      estimatedUnpackedSize: 120_000_000,
    },
    autoUpdateDefault: true,
    supportsArbitraryVersion: true,
  },
  auth: {
    modes: ['provider', 'subscription'],
    defaultMode: 'provider',
    loginCommand: 'dsh',
  },
  protocols: ['openai-chat', 'anthropic-messages'],
  capabilities: {
    instructions: {
      delivery: 'file',
      targetDisplay: 'instructions.md + starhive.patch.yml',
      targetFiles: ['instructions.md', 'starhive.patch.yml'],
      supportsPerAgentAppend: true,
    },
    skills: {
      delivery: 'directory',
      targetDisplay: 'skills/<name>/SKILL.md',
      supportsUserSkills: true,
      supportsBuiltinSkills: true,
    },
    mcp: {
      delivery: 'acp-runtime',
      supportedTransports: ['stdio', 'http'],
      supportsCwd: false,
      supportsTimeout: false,
      targetDisplay: 'ACP session/new（stdio · http）',
    },
    subagents: {
      supported: true,
      schemaKind: 'dsh-md',
      supportsToolRestriction: true,
      targetDisplay: 'agents/<name>.md',
    },
    extensions: [],
  },
  builtinSkillAdapter: {
    referenceSkillFile: true,
  },
  compat(kind: AgentConfigItemKind, item: AgentCompatItemView): EngineCompatResult {
    if (kind === 'mcp' && item.transport?.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.dshMcpSse] }
    }
    return { level: 'full', reasons: [] }
  },
}
