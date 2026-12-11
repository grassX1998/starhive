import { ENGINE_LOCK } from '../engines.js'
import {
  ENGINE_COMPAT_REASONS,
  type AgentCompatItemView,
  type AgentConfigItemKind,
  type EngineCompatResult,
  type ManagedAgentPluginDescriptor,
} from './types.js'

export const CODEX_AGENT_PLUGIN: ManagedAgentPluginDescriptor<'codex'> = {
  id: 'codex',
  label: 'Codex',
  shortLabel: 'Codex',
  description: 'OpenAI Codex CLI 引擎（Broker 统一托管版本与安装），使用 config.toml / instructions.md 与原生 TOML Subagents。',
  icon: 'codex',
  lifecycle: {
    kind: 'managed',
    binary: 'codex',
    updateArgs: ['update'],
    updateCommandDisplay: 'codex update',
    npmPackages: {
      'linux-x64': {
        pkg: '@openai%2Fcodex',
        versionSuffix: '-linux-x64',
        bin: 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
      },
      'darwin-arm64': {
        pkg: '@openai%2Fcodex',
        versionSuffix: '-darwin-arm64',
        bin: 'package/vendor/aarch64-apple-darwin/bin/codex',
      },
      'darwin-x64': {
        pkg: '@openai%2Fcodex',
        versionSuffix: '-darwin-x64',
        bin: 'package/vendor/x86_64-apple-darwin/bin/codex',
      },
    },
    defaultLock: ENGINE_LOCK.codex,
    supportsArbitraryVersion: true,
  },
  auth: {
    modes: ['provider', 'subscription'],
    defaultMode: 'provider',
    loginCommand: 'codex login',
    subscriptionModelPresets: [
      { value: 'gpt-5.4', label: 'GPT-5.4 (gpt-5.4)' },
      { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex (gpt-5.3-codex)' },
      { value: 'gpt-5.2-codex', label: 'GPT-5.2 Codex (gpt-5.2-codex)' },
      { value: 'gpt-5-codex', label: 'GPT-5 Codex (gpt-5-codex)' },
      { value: 'gpt-5', label: 'GPT-5 (gpt-5)' },
      { value: 'gpt-5-mini', label: 'GPT-5 mini (gpt-5-mini)' },
    ],
  },
  protocols: ['openai-responses', 'openai-chat'],
  capabilities: {
    instructions: {
      delivery: 'file',
      targetDisplay: 'instructions.md（model_instructions_file）',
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
      supportsCwd: true,
      supportsTimeout: true,
      targetDisplay: 'config.toml（stdio · http）',
    },
    subagents: {
      supported: true,
      schemaKind: 'codex-toml',
      supportsToolRestriction: false,
      targetDisplay: 'agents/<name>.toml（名称 / 说明 / 指令）',
    },
    extensions: [],
  },
  builtinSkillAdapter: {
    referenceSkillFile: true,
  },
  compat(kind: AgentConfigItemKind, item: AgentCompatItemView): EngineCompatResult {
    if (kind === 'agent' && item.tools !== undefined && item.tools !== 'all') {
      return { level: 'confirm', reasons: [ENGINE_COMPAT_REASONS.codexAgentTools] }
    }
    if (kind === 'mcp' && item.transport?.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.codexMcpSse] }
    }
    return { level: 'full', reasons: [] }
  },
}
