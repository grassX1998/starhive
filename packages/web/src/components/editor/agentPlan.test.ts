import { describe, expect, it } from 'vitest'

import type { ChatItem } from '../../state/chatStore'
import { extractAgentPlan } from '../../state/chat/agentPlan'

describe('extractAgentPlan', () => {
  it('抽取 exit_plan_mode 计划标题与主要步骤', () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', text: '帮忙规划一下' },
      {
        kind: 'tool',
        id: 't1',
        toolId: 'call_plan_old',
        name: 'exit_plan_mode',
        status: 'succeeded',
        summary: 'Run exit_plan_mode',
        input: JSON.stringify({
          plan: '# 旧计划\n\n## Step 1: 旧步骤',
        }),
      },
      {
        kind: 'tool',
        id: 't2',
        toolId: 'call_plan_new',
        name: 'exit_plan_mode',
        status: 'succeeded',
        summary: 'Run exit_plan_mode',
        input: JSON.stringify({
          plan: '# Stage 1 Plan: Agent 配置中心 v2\n\n## Step 1: 编写架构与交互设计文档\n详细说明\n## Step 2: 编写 3 张高保真暗黑 Demo\n截图验收\n## Re-plan if:\n- 有新增需求',
          filePath: '/home/u/.gemini/plan.md',
        }),
      },
    ]

    expect(extractAgentPlan(items)).toEqual({
      latestPlan: {
        toolId: 'call_plan_new',
        title: 'Stage 1 Plan: Agent 配置中心 v2',
        steps: ['Step 1: 编写架构与交互设计文档', 'Step 2: 编写 3 张高保真暗黑 Demo'],
        status: 'succeeded',
        filePath: '/home/u/.gemini/plan.md',
      },
      artifacts: [],
    })
  })

  it('抽取 UserFacing Artifact，edit_file 去重保留 Metadata 并根据后续用户回复更新待确认状态', () => {
    const artifactPath = '/home/u/.gemini/brain/conv-1/agent_center_v2_design.md'
    const baseItems: ChatItem[] = [
      { kind: 'user', id: 'u1', text: '给出设计方案' },
      {
        kind: 'tool',
        id: 't1',
        toolId: 'call_w1',
        name: 'write_file',
        status: 'succeeded',
        summary: '写入设计文档',
        input: JSON.stringify({
          Path: artifactPath,
          Content: '# design',
          ArtifactMetadata: {
            UserFacing: true,
            RequestFeedback: true,
            Summary: 'Agent 配置中心 v2 架构设计与原型',
          },
        }),
      },
      {
        kind: 'tool',
        id: 't2',
        toolId: 'call_e1',
        name: 'edit_file',
        status: 'succeeded',
        summary: '更新设计文档',
        input: JSON.stringify({
          Path: artifactPath,
          Target: '# design',
          Replacement: '# design v2',
        }),
      },
    ]

    expect(extractAgentPlan(baseItems).artifacts).toEqual([
      {
        path: artifactPath,
        name: 'agent_center_v2_design.md',
        summary: 'Agent 配置中心 v2 架构设计与原型',
        awaitingFeedback: true,
        toolId: 'call_e1',
      },
    ])

    const afterReply = extractAgentPlan([
      ...baseItems,
      { kind: 'user', id: 'u2', text: '可以，继续' },
    ])
    expect(afterReply.artifacts[0]?.awaitingFeedback).toBe(false)
  })

  it('忽略 UserFacing=false 与 scratch 目录文档，并识别 .claude/plans 与 brain/*.md', () => {
    const items: ChatItem[] = [
      {
        kind: 'tool',
        id: 't1',
        toolId: 'call_scratch',
        name: 'write_file',
        status: 'succeeded',
        summary: '写草稿',
        input: JSON.stringify({
          Path: '/home/u/.gemini/brain/conv-1/scratch/notes.md',
          ArtifactMetadata: { UserFacing: true, Summary: '草稿' },
        }),
      },
      {
        kind: 'tool',
        id: 't2',
        toolId: 'call_hidden',
        name: 'write_file',
        status: 'succeeded',
        summary: '内部笔记',
        input: JSON.stringify({
          Path: '/home/u/.gemini/brain/conv-1/internal.md',
          ArtifactMetadata: { UserFacing: false, Summary: '不展示给用户' },
        }),
      },
      {
        kind: 'tool',
        id: 't3',
        toolId: 'call_claude_plan',
        name: 'Write',
        status: 'succeeded',
        summary: '写计划',
        input: JSON.stringify({
          file_path: '/home/u/.claude/plans/shiny-fox.md',
          content: '# Claude Plan',
        }),
      },
      {
        kind: 'tool',
        id: 't4',
        toolId: 'call_brain_plan',
        name: 'write_file',
        status: 'succeeded',
        summary: '写实施计划',
        input: JSON.stringify({
          Path: '/home/u/.gemini/brain/conv-1/implementation_plan.md',
        }),
      },
    ]

    expect(extractAgentPlan(items).artifacts).toEqual([
      {
        path: '/home/u/.gemini/brain/conv-1/implementation_plan.md',
        name: 'implementation_plan.md',
        awaitingFeedback: false,
        toolId: 'call_brain_plan',
      },
      {
        path: '/home/u/.claude/plans/shiny-fox.md',
        name: 'shiny-fox.md',
        awaitingFeedback: false,
        toolId: 'call_claude_plan',
      },
    ])
  })

  it('当 H2 仅为容器标题且 H3 包含具体 Step 时提取 H3 步骤，并根据后续工具活动自动推断执行进度', () => {
    const planMd = [
      '# Phase 1 + Phase 2 实施计划',
      '',
      '## 执行顺序与精确改动清单',
      '',
      '### Step 1：创建主题引擎（`packages/web/src/theme/`）',
      '- `packages/web/src/theme/types.ts`',
      '- `packages/web/src/theme/registry.ts`',
      '',
      '### Step 2：接入外观状态',
      '- `packages/web/src/state/appearance.ts`',
      '- `packages/web/src/hooks/useScheme.ts`',
      '',
      '### Step 3：ESLint 与单元测试',
      '- `eslint.config.mjs`',
      '',
      '## 注意事项与已知坑点',
      '- 避免破坏向后兼容',
      '## Re-plan if:',
      '- 测试大面积失败',
    ].join('\n')

    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', text: '开始重构' },
      {
        kind: 'tool',
        id: 't-plan',
        toolId: 'call_exit_plan',
        name: 'exit_plan_mode',
        status: 'succeeded',
        summary: '提交执行计划',
        input: JSON.stringify({ plan: planMd }),
      },
      {
        kind: 'tool',
        id: 't-w1',
        toolId: 'call_w1',
        name: 'write_file',
        status: 'succeeded',
        summary: '写入 types.ts',
        detail: { path: '/repo/packages/web/src/theme/types.ts' },
      },
      {
        kind: 'tool',
        id: 't-w2',
        toolId: 'call_w2',
        name: 'write_file',
        status: 'succeeded',
        summary: '写入 registry.ts',
        detail: { path: '/repo/packages/web/src/theme/registry.ts' },
      },
      {
        kind: 'tool',
        id: 't-e1',
        toolId: 'call_e1',
        name: 'edit_file',
        status: 'succeeded',
        summary: '修改 appearance.ts',
        detail: { path: '/repo/packages/web/src/state/appearance.ts' },
      },
    ]

    const extracted = extractAgentPlan(items, { turnState: 'running' })
    expect(extracted.latestPlan).toEqual({
      toolId: 'call_exit_plan',
      title: 'Phase 1 + Phase 2 实施计划',
      steps: [
        'Step 1：创建主题引擎（packages/web/src/theme/）',
        'Step 2：接入外观状态',
        'Step 3：ESLint 与单元测试',
      ],
      stepItems: [
        { text: 'Step 1：创建主题引擎（packages/web/src/theme/）', status: 'completed' },
        { text: 'Step 2：接入外观状态', status: 'in_progress' },
        { text: 'Step 3：ESLint 与单元测试', status: 'pending' },
      ],
      status: 'succeeded',
    })
  })
})
