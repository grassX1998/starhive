import { ENGINE_LOCK } from '../engines.js'
import {
  ENGINE_COMPAT_REASONS,
  type AgentCompatItemView,
  type AgentConfigItemKind,
  type EngineCompatResult,
  type ManagedAgentPluginDescriptor,
} from './types.js'

export const OPENCODE_AGENT_PLUGIN: ManagedAgentPluginDescriptor<'opencode'> = {
  id: 'opencode',
  label: 'OpenCode',
  shortLabel: 'OpenCode',
  description: 'OpenCode 引擎（Broker 统一托管版本与安装），支持多协议模型、轻量模型、oh-my-opencode-slim 角色编排与上下文压缩扩展。',
  icon: 'opencode',
  lifecycle: {
    kind: 'managed',
    binary: 'opencode',
    updateArgs: ['upgrade'],
    updateCommandDisplay: 'opencode upgrade',
    npmPackages: {
      'linux-x64': {
        pkg: '@opencode%2Fcli-linux-x64',
        versionSuffix: '',
        bin: 'package/bin/opencode',
      },
      'darwin-arm64': {
        pkg: '@opencode%2Fcli-darwin-arm64',
        versionSuffix: '',
        bin: 'package/bin/opencode',
      },
      'darwin-x64': {
        pkg: '@opencode%2Fcli-darwin-x64',
        versionSuffix: '',
        bin: 'package/bin/opencode',
      },
    },
    defaultLock: ENGINE_LOCK.opencode,
    supportsArbitraryVersion: true,
  },
  auth: {
    modes: ['provider', 'subscription'],
    defaultMode: 'provider',
    loginCommand: 'opencode auth login',
    subscriptionModelPresets: [
      { value: 'anthropic/claude-opus-4-6', label: 'Anthropic · Claude Opus 4.6' },
      { value: 'anthropic/claude-sonnet-4-6', label: 'Anthropic · Claude Sonnet 4.6' },
      { value: 'openai/gpt-5.4', label: 'OpenAI · GPT-5.4' },
      { value: 'openai/gpt-5-codex', label: 'OpenAI · GPT-5 Codex' },
    ],
  },
  protocols: ['anthropic-messages', 'openai-responses', 'openai-chat'],
  capabilities: {
    instructions: {
      delivery: 'file',
      targetDisplay: 'instructions.md（opencode.json）',
      targetFiles: ['instructions.md'],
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
      supportsCwd: false,
      supportsTimeout: true,
      targetDisplay: 'opencode.json（stdio · http）',
    },
    subagents: {
      supported: true,
      schemaKind: 'opencode-orchestrated',
      supportsToolRestriction: false,
      targetDisplay: 'oh-my-opencode-slim 角色编排 / agents/<name>.md',
    },
    extensions: ['opencode-plugins'],
  },
  builtinSkillAdapter: {
    referenceSkillFile: true,
  },
  compat(kind: AgentConfigItemKind, item: AgentCompatItemView): EngineCompatResult {
    if (kind === 'mcp' && item.transport?.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.opencodeMcpSse] }
    }
    return { level: 'full', reasons: [] }
  },
}
