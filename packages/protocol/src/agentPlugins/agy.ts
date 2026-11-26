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
  description: 'Google Antigravity 系统 CLI 引擎，支持 ACP 协议、自定义 Skills/Subagents 与 MCP。',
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
      targetFiles: ['AGENTS.md'],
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
      '优先将方案文档（如 `implementation_plan.md`）与任务清单（`task.md`，使用 `- [ ]` / `- [/]` / `- [x]`）写入当前会话的原生 artifact 目录（`brain/<conversation-id>/`），或在执行每一步前后持续调用 `update_steps` 更新状态，Starhive 会实时读取并在「PLAN / 计划进度」面板展示计划文档与当前执行步骤；若需写入共享目录可使用 `$STARHIVE_PLAN_DIR`。',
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
