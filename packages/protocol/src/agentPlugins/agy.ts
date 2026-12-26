import { ENGINE_LOCK } from '../engines.js'
import {
  ENGINE_COMPAT_REASONS,
  type AgentCompatItemView,
  type AgentConfigItemKind,
  type EngineCompatResult,
  type SystemAgentPluginDescriptor,
} from './types.js'

/** Antigravity 默认基础模型（Neon）。 */
export const DEFAULT_AGY_BASE_MODEL = 'gemini-4-neon'
/** Antigravity 默认思考档位（Medium）。 */
export const DEFAULT_AGY_EFFORT = 'medium'
/** Antigravity 默认 ACP/CLI 组合模型 ID（Neon + Medium）。 */
export const DEFAULT_AGY_MODEL = `${DEFAULT_AGY_BASE_MODEL}-${DEFAULT_AGY_EFFORT}` as const
/** Antigravity 默认模型展示名（与本机 settings.json 的 model 字段一致）。 */
export const DEFAULT_AGY_MODEL_LABEL = 'Gemini 4 Neon (Medium)'

export const AGY_AGENT_PLUGIN: SystemAgentPluginDescriptor<'agy'> = {
  id: 'agy',
  label: 'Antigravity',
  shortLabel: 'Antigravity',
  description: 'Google Antigravity 引擎（Broker 统一托管版本与安装），支持 ACP 协议、自定义 Skills/Subagents 与 MCP。',
  icon: 'agy',
  lifecycle: {
    kind: 'managed',
    binary: 'agy',
    updateArgs: ['update'],
    updateCommandDisplay: 'agy update',
    manifest: {
      baseUrl: 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app',
      platforms: {
        'linux-x64': {
          path: '/manifests/linux_amd64.json',
          bin: 'antigravity',
          estimatedUnpackedSize: 320_000_000,
        },
        'darwin-arm64': {
          path: '/manifests/darwin_arm64.json',
          bin: 'antigravity',
          estimatedUnpackedSize: 320_000_000,
        },
        'darwin-x64': {
          path: '/manifests/darwin_amd64.json',
          bin: 'antigravity',
          estimatedUnpackedSize: 320_000_000,
        },
        'win32-x64': {
          path: '/manifests/windows_amd64.json',
          bin: 'antigravity.exe',
          estimatedUnpackedSize: 320_000_000,
        },
      },
    },
    autoUpdateDefault: true,
    defaultLock: ENGINE_LOCK.agy,
    supportsArbitraryVersion: false,
  },
  auth: {
    modes: ['subscription'],
    defaultMode: 'subscription',
    loginCommand: 'agy',
  },
  protocols: [],
  capabilities: {
    instructions: {
      delivery: 'runtime-append',
      targetDisplay: 'ACP systemPrompt.append',
      targetFiles: [],
      supportsPerAgentAppend: true,
    },
    skills: {
      delivery: 'directory',
      targetDisplay: '.agents/skills/<name>/SKILL.md',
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
      schemaKind: 'agy-md',
      supportsToolRestriction: true,
      targetDisplay: 'agents/<name>.md + ACP 指令引导',
    },
    extensions: [],
  },
  builtinSkillAdapter: {
    nativePlanHint:
      '优先写入原生 artifact 目录（`brain/<conversation-id>/`）或持续调用 `update_steps`；共享目录用 `$STARHIVE_PLAN_DIR`。',
    questionToolName: 'ask_question',
    referenceSkillFile: true,
  },
  compat(kind: AgentConfigItemKind, item: AgentCompatItemView): EngineCompatResult {
    if (kind === 'mcp' && item.transport?.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.agyMcpSse] }
    }
    return { level: 'full', reasons: [] }
  },
}
