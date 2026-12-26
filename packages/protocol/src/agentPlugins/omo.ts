import { ENGINE_LOCK } from '../engines.js'
import {
  ENGINE_COMPAT_REASONS,
  type AgentCompatItemView,
  type AgentConfigItemKind,
  type EngineCompatResult,
  type ManagedAgentPluginDescriptor,
} from './types.js'

export const OMO_AGENT_PLUGIN: ManagedAgentPluginDescriptor<'omo'> = {
  id: 'omo',
  label: 'OmO Native',
  shortLabel: 'OmO',
  description:
    'OmO Native（oh-my-openagent）原生单文件引擎，基于 Senpi RPC 协议接入，支持多协议 Provider 模型、自定义 Skills、Subagents 与 MCP。',
  icon: 'omo',
  lifecycle: {
    kind: 'managed',
    binary: 'omo',
    updateArgs: ['update'],
    updateCommandDisplay: 'omo update',
    githubBinaryRelease: {
      repo: 'code-yeongyu/oh-my-openagent',
      channelUrl: 'https://get.omo.dev/channels/latest',
      tagPrefix: 'v',
      checksumAsset: 'SHA256SUMS',
      platforms: {
        'linux-x64': {
          assetName: 'omo-linux-x64',
          bin: 'omo',
          estimatedUnpackedSize: 280_000_000,
        },
        'darwin-arm64': {
          assetName: 'omo-darwin-arm64',
          bin: 'omo',
          estimatedUnpackedSize: 250_000_000,
        },
        'darwin-x64': {
          assetName: 'omo-darwin-x64',
          bin: 'omo',
          estimatedUnpackedSize: 260_000_000,
        },
        'win32-x64': {
          assetName: 'omo-windows-x64.exe',
          bin: 'omo.exe',
          estimatedUnpackedSize: 280_000_000,
        },
      },
    },
    autoUpdateDefault: true,
    ...(ENGINE_LOCK.omo !== undefined ? { defaultLock: ENGINE_LOCK.omo } : {}),
    supportsArbitraryVersion: true,
  },
  auth: {
    modes: ['provider', 'subscription'],
    defaultMode: 'provider',
    loginCommand: 'omo login --device --no-browser',
  },
  protocols: ['openai-chat', 'openai-responses', 'anthropic-messages'],
  capabilities: {
    instructions: {
      delivery: 'file',
      targetDisplay: 'instructions.md + models.json',
      targetFiles: ['instructions.md', 'models.json'],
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
      supportedTransports: ['stdio', 'http'],
      supportsCwd: true,
      supportsTimeout: false,
      targetDisplay: 'omo.jsonc（stdio · http）',
    },
    subagents: {
      supported: true,
      schemaKind: 'omo-md',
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
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.omoMcpSse] }
    }
    return { level: 'full', reasons: [] }
  },
}
