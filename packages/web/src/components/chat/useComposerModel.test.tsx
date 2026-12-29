import { act, renderHook, waitFor } from '@testing-library/react'
import {
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_MODEL_LABEL,
  type ChatCatalogFeature,
  type ChatCatalogResponse,
} from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { groupModelCatalog, isOrchestratorModelId, resolveGroupedModelId } from './composerUtils'
import { useComposerModel } from './useComposerModel'

const FEATURES = new Set<ChatCatalogFeature>(['setModel'])

function makeCatalog(): ChatCatalogResponse {
  return {
    configRev: 1,
    features: ['setModel'],
    commands: [],
    skills: [],
    agents: [],
    mcp: [],
    current: { model: 'gpt-5-medium', effort: 'medium' },
    models: [
      { id: 'gpt-5-low', label: 'GPT-5 (Low)' },
      { id: 'gpt-5-medium', label: 'GPT-5 (Medium)' },
      { id: 'gpt-5-high', label: 'GPT-5 (High)' },
      {
        id: 'claude-sonnet',
        label: 'Claude Sonnet',
        thinking: true,
      },
    ],
  }
}

describe('useComposerModel', () => {
  it('切换分组模型、thinking 与 effort，失败时自动回滚到本地原状态', async () => {
    let resolveSetModel!: (ok: boolean) => void
    const onSetModel = vi.fn(
      () =>
        new Promise<boolean>(resolve => {
          resolveSetModel = resolve
        }),
    )

    const catalog = makeCatalog()
    const { result, rerender } = renderHook(
      props =>
        useComposerModel({
          features: FEATURES,
          catalog,
          model: props.model,
          modelLabel: undefined,
          busy: false,
          onSetModel,
        }),
      {
        initialProps: {
          model: { model: 'gpt-5-medium', effort: 'medium' } as
            | { model: string; variant?: string; effort?: string; thinking?: boolean }
            | undefined,
        },
      },
    )

    expect(result.current.modelGroups).toHaveLength(2)
    expect(result.current.activeGroupKey).toBe('group:GPT-5')
    expect(result.current.effortOptions.map(o => o.value)).toEqual(['low', 'medium', 'high'])
    expect(result.current.activeEffortValue).toBe('medium')

    // 切到 high 挡位 -> 失败回滚
    act(() => {
      result.current.pickEffortOption('high')
    })
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'gpt-5-high' })
    expect(result.current.activeEffortValue).toBe('high')

    await act(async () => {
      resolveSetModel(false)
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.activeEffortValue).toBe('medium'))

    // 切到 Claude 模型并打开 Thinking -> 成功保持
    const claudeGroup = result.current.modelGroups.find(group => group.key === 'claude-sonnet')!
    act(() => {
      result.current.pickModelGroup(claudeGroup)
    })
    expect(onSetModel).toHaveBeenLastCalledWith({
      model: 'claude-sonnet',
      thinking: false,
    })
    await act(async () => {
      resolveSetModel(true)
      await Promise.resolve()
    })

    act(() => {
      result.current.toggleThinking()
    })
    expect(onSetModel).toHaveBeenLastCalledWith({
      model: 'claude-sonnet',
      thinking: true,
    })
    await act(async () => {
      resolveSetModel(true)
      await Promise.resolve()
    })
    expect(result.current.activeThinking).toBe(true)

    // 外部服务端模型变化时清理本地临时选择
    rerender({ model: { model: 'gpt-5-low' } })
    expect(result.current.activeGroupKey).toBe('group:GPT-5')
    expect(result.current.activeEffortValue).toBe('low')
  })

  it('resolveGroupedModelId 与分组/多档模型切换在无当前档位时优先默认回退到 medium', () => {
    const { groups } = groupModelCatalog([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    ])
    const neonGroup = groups[0]!
    expect(neonGroup.label).toBe('Gemini 4 Neon')
    expect(resolveGroupedModelId(neonGroup, undefined)).toBe('gemini-4-neon-medium')
    expect(resolveGroupedModelId(neonGroup, 'nonexistent')).toBe('gemini-4-neon-medium')
    expect(resolveGroupedModelId(neonGroup, 'high')).toBe('gemini-4-neon-high')

    const onSetModel = vi.fn(async () => true)
    const catalog: ChatCatalogResponse = {
      configRev: 1,
      features: ['setModel'],
      commands: [],
      skills: [],
      agents: [],
      mcp: [],
      current: { model: 'gemini-pro-orchestrator-neon' },
      models: [
        { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
        { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
        { id: 'custom-4tier', label: 'Custom 4-Tier', efforts: ['low', 'medium', 'high', 'xhigh'] },
      ],
    }
    const { result } = renderHook(() =>
      useComposerModel({
        features: FEATURES,
        catalog,
        model: { model: 'gemini-pro-orchestrator-neon' },
        modelLabel: undefined,
        busy: false,
        onSetModel,
      }),
    )

    const neon = result.current.modelGroups.find(g => g.label === 'Gemini 4 Neon')!
    act(() => {
      result.current.pickModelGroup(neon)
    })
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'gemini-4-neon-medium' })

    const custom = result.current.modelGroups.find(g => g.key === 'custom-4tier')!
    act(() => {
      result.current.pickModelGroup(custom)
    })
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'custom-4tier', effort: 'medium' })
  })

  it('Orchestrator 模型自动标记分组与说明并隐藏 Effort，切回普通模型恢复 Effort 且保持默认模型不变 (AC-8)', () => {
    expect(DEFAULT_AGY_MODEL).toBe('gemini-4-neon-medium')
    expect(DEFAULT_AGY_MODEL_LABEL).toBe('Gemini 4 Neon (Medium)')
    expect(isOrchestratorModelId('gemini-pro-orchestrator-neon')).toBe(true)
    expect(isOrchestratorModelId('gemini-pro-orchestrator-carbon')).toBe(true)
    expect(isOrchestratorModelId('gemini-4-neon-medium')).toBe(false)

    const catalog: ChatCatalogResponse = {
      configRev: 1,
      features: ['setModel'],
      commands: [],
      skills: [],
      agents: [],
      mcp: [],
      current: { model: DEFAULT_AGY_MODEL },
      models: [
        { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
        { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', default: true },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        {
          id: 'gemini-pro-orchestrator-neon',
          label: 'Orchestrator (Neon)',
          efforts: ['low', 'medium', 'high'],
        },
        {
          id: 'gemini-pro-orchestrator-carbon',
          label: 'Orchestrator (Carbon)',
          note: '自定义编排说明',
        },
      ],
    }

    const { groups } = groupModelCatalog(catalog.models!)
    const orchNeon = groups.find(g => g.key === 'gemini-pro-orchestrator-neon')!
    const orchCarbon = groups.find(g => g.key === 'gemini-pro-orchestrator-carbon')!
    expect(orchNeon.category).toBe('orchestrator')
    expect(orchNeon.note).toBe(CHAT_UI.modelOrchestratorNote)
    expect(orchNeon.efforts).toBeUndefined()
    expect(orchNeon.groupedEfforts).toBeUndefined()
    expect(orchCarbon.category).toBe('orchestrator')
    expect(orchCarbon.note).toBe('自定义编排说明')

    const onSetModel = vi.fn(async () => true)
    const { result } = renderHook(() =>
      useComposerModel({
        features: FEATURES,
        catalog,
        model: { model: DEFAULT_AGY_MODEL },
        modelLabel: undefined,
        busy: false,
        onSetModel,
      }),
    )

    // 默认选中 Gemini 4 Neon (Medium)，展示 Effort
    expect(result.current.modelTitle).toBe('Gemini 4 Neon')
    expect(result.current.effortOptions.map(o => o.value)).toEqual(['low', 'medium', 'high'])
    expect(result.current.activeEffortValue).toBe('medium')

    // 切换到 Orchestrator (Neon)：不传 effort 且 effortOptions 为空
    act(() => {
      result.current.pickModelGroup(orchNeon)
    })
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'gemini-pro-orchestrator-neon' })
    expect(result.current.modelTitle).toBe('Orchestrator (Neon)')
    expect(result.current.effortOptions).toEqual([])

    // 切回 Gemini 4 Neon：恢复 Effort 且默认回落 medium
    const neonGroup = result.current.modelGroups.find(g => g.label === 'Gemini 4 Neon')!
    act(() => {
      result.current.pickModelGroup(neonGroup)
    })
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'gemini-4-neon-medium' })
    expect(result.current.effortOptions.map(o => o.value)).toEqual(['low', 'medium', 'high'])
    expect(result.current.activeEffortValue).toBe('medium')
  })
})
