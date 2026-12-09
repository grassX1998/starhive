import { act, renderHook, waitFor } from '@testing-library/react'
import type { ChatCatalogFeature, ChatCatalogResponse } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { groupModelCatalog, resolveGroupedModelId } from './composerUtils'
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
        variants: ['fast', 'deep'],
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
      variant: 'fast',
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
      variant: 'fast',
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
})
