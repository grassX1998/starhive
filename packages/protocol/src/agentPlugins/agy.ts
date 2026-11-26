import {
  ENGINE_COMPAT_REASONS,
  type AgentCompatItemView,
  type AgentConfigItemKind,
  type EngineCompatResult,
  type SystemAgentPluginDescriptor,
} from './types.js'

export const AGY_AGENT_PLUGIN: SystemAgentPluginDescriptor<'agy'> = {
  id: 'agy',
  label: 'Antigravity',
  shortLabel: 'Antigravity',
  description: '系统自管 ACP 引擎，由设备本机安装并通过 `agy update` 自更新，使用本机官方登录凭据。',
  icon: 'agy',
  lifecycle: {
    kind: 'system-cli',
    binary: 'agy',
    updateArgs: ['update'],
    updateCommandDisplay: 'agy update',
  },
  auth: {
    modes: ['subscription'],
    defaultMode: 'subscription',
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
      delivery: 'prompt-inline',
      targetDisplay: '内联注入统一指令流',
      supportsUserSkills: false,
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
      supported: false,
      supportsToolRestriction: false,
      targetDisplay: '由 Antigravity 原生自管',
    },
    extensions: [],
  },
  builtinSkillAdapter: {
    nativePlanHint:
      '优先将方案文档（如 `implementation_plan.md`）与任务清单（`task.md`，使用 `- [ ]` / `- [/]` / `- [x]`）写入当前会话的原生 artifact 目录（`brain/<conversation-id>/`），或在执行每一步前后持续调用 `update_steps` 更新状态，Starhive 会实时读取并在「PLAN / 计划进度」面板展示计划文档与当前执行步骤；若需写入共享目录可使用 `$STARHIVE_PLAN_DIR`。',
    questionToolName: 'ask_question',
    referenceSkillFile: false,
  },
  compat(kind: AgentConfigItemKind, item: AgentCompatItemView): EngineCompatResult {
    if (kind !== 'mcp') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.agyUnsupported] }
    }
    if (item.transport?.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.agyMcpSse] }
    }
    return { level: 'full', reasons: [] }
  },
}
