import type { HostAgentModelOption, HostAgentUsage } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { HostAgentComposer } from './HostAgentComposer'
import { formatHostCompressToast } from './hostAgentQuickSend'
import { computeHostTurnStats, resolveHostModelProtocol } from './hostAgentUsage'

afterEach(() => {
  cleanup()
})

const MODELS: HostAgentModelOption[] = [
  {
    providerId: 'anthropic',
    providerName: 'Anthropic',
    protocol: 'anthropic-messages',
    model: 'claude-sonnet-4-5',
    contextWindow: 200_000,
  },
  {
    providerId: 'openai',
    providerName: 'OpenAI',
    protocol: 'openai-chat',
    model: 'gpt-5',
    contextWindow: 200_000,
  },
]

function renderComposer(opts: {
  resolvedProviderId: string
  resolvedModel: string
  lastUsage: HostAgentUsage
  compacting?: boolean
}) {
  return render(
    <HostAgentComposer
      scopeKind="device"
      online
      ready
      unsupported={false}
      isRunning={false}
      actionDisabled={false}
      draftText=""
      textareaRef={createRef<HTMLTextAreaElement>()}
      images={[]}
      uploadingImages={false}
      readyImageCount={0}
      models={MODELS}
      modelSelection={{}}
      resolvedProviderId={opts.resolvedProviderId}
      resolvedModel={opts.resolvedModel}
      compression={{
        estimatedTokens: 32_000,
        softBudgetTokens: 36_000,
        hardBudgetTokens: 60_000,
        compressedSpans: 2,
        prunedToolResults: 5,
        archiveDigestCount: 1,
        memoryBytes: 512,
      }}
      lastUsage={opts.lastUsage}
      onDraftChange={vi.fn()}
      onPasteImages={vi.fn()}
      onRemoveImage={vi.fn()}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      onSelectModel={vi.fn()}
      compacting={opts.compacting === true}
      onCompress={vi.fn()}
    />,
  )
}

describe('hostAgentUsage 口径统一', () => {
  it('解析当前激活模型协议', () => {
    expect(resolveHostModelProtocol(MODELS, {}, 'anthropic', 'claude-sonnet-4-5')).toBe(
      'anthropic-messages',
    )
    expect(resolveHostModelProtocol(MODELS, { providerId: 'openai', model: 'gpt-5' }, undefined, undefined)).toBe(
      'openai-chat',
    )
  })

  it('统一 Anthropic 与 OpenAI 多步累计输入与末步上下文水位', () => {
    // Anthropic: inputTokens 仅含非缓存输入，统一口径应加上 cacheRead + cacheWrite
    const anthropicStats = computeHostTurnStats(
      {
        inputTokens: 4_000,
        outputTokens: 1_500,
        cacheReadTokens: 110_000,
        cacheWriteTokens: 6_000,
        steps: 6,
        lastInputTokens: 34_200,
      },
      'anthropic-messages',
    )
    expect(anthropicStats).toEqual({
      lastInputTokens: 34_200,
      steps: 6,
      cumulativeInputTokens: 120_000,
    })

    // OpenAI: inputTokens (prompt_tokens) 本身已含 cached_tokens，不重复叠加
    const openaiStats = computeHostTurnStats(
      {
        inputTokens: 120_000,
        outputTokens: 1_500,
        cacheReadTokens: 110_000,
        steps: 6,
        lastInputTokens: 34_200,
      },
      'openai-chat',
    )
    expect(openaiStats).toEqual({
      lastInputTokens: 34_200,
      steps: 6,
      cumulativeInputTokens: 120_000,
    })
  })
})

describe('HostAgentComposer ContextRing 观测口径展示', () => {
  it('Anthropic 多步轮次并列展示末步上下文、本轮累计输入（含步数与缓存统一口径）及缓存写入', () => {
    renderComposer({
      resolvedProviderId: 'anthropic',
      resolvedModel: 'claude-sonnet-4-5',
      lastUsage: {
        inputTokens: 4_000,
        outputTokens: 1_800,
        cacheReadTokens: 110_000,
        cacheWriteTokens: 6_000,
        steps: 6,
        lastInputTokens: 34_200,
      },
    })

    fireEvent.click(screen.getByTestId('context-ring-trigger'))
    expect(screen.getByText(CHAT_UI.contextLastInput)).toBeInTheDocument()
    expect(screen.getByTestId('context-ring-last-input')).toHaveTextContent('34.2k')
    expect(screen.getByText(CHAT_UI.contextCumulativeInput(6))).toBeInTheDocument()
    expect(screen.getByTestId('context-ring-cumulative-input')).toHaveTextContent('120k')
    expect(screen.getByText(CHAT_UI.contextCacheWrite)).toBeInTheDocument()
    expect(screen.getByText('6.0k')).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.contextHostUsageNote)).toBeInTheDocument()
  })

  it('OpenAI 多步轮次与 Anthropic 保持一致的末步上下文与累计输入口径', () => {
    renderComposer({
      resolvedProviderId: 'openai',
      resolvedModel: 'gpt-5',
      lastUsage: {
        inputTokens: 120_000,
        outputTokens: 1_800,
        cacheReadTokens: 110_000,
        steps: 6,
        lastInputTokens: 34_200,
      },
    })

    fireEvent.click(screen.getByTestId('context-ring-trigger'))
    expect(screen.getByTestId('context-ring-last-input')).toHaveTextContent('34.2k')
    expect(screen.getByText('本轮累计输入（6 步）')).toBeInTheDocument()
    expect(screen.getByTestId('context-ring-cumulative-input')).toHaveTextContent('120k')
    const foot = screen.getByTestId('context-ring-foot')
    const compactBtn = screen.getByTestId('context-ring-compact-btn')
    expect(foot.contains(compactBtn)).toBe(true)
    expect(document.querySelector('.cctx-pop.cctx-ring-pop .cctx-pop-body')).not.toBeNull()
  })

  it('向 ContextRing 透传 compacting 加载态并按 compressedCount 区分压缩提示文案', () => {
    renderComposer({
      resolvedProviderId: 'anthropic',
      resolvedModel: 'claude-sonnet-4-5',
      compacting: true,
      lastUsage: { inputTokens: 1_000, outputTokens: 200 },
    })
    fireEvent.click(screen.getByTestId('context-ring-trigger'))
    const compactBtn = screen.getByTestId('context-ring-compact-btn')
    expect(compactBtn).toBeDisabled()
    expect(compactBtn).toHaveTextContent(CHAT_UI.contextCompactRunning)

    const baseStats = {
      estimatedTokens: 18_500,
      softBudgetTokens: 36_000,
      hardBudgetTokens: 60_000,
      compressedSpans: 3,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    }
    expect(formatHostCompressToast({ hostId: 'device:self', compression: baseStats, compressedCount: 0 })).toBe(
      '当前已是最新压缩状态，无需压缩',
    )
    expect(formatHostCompressToast({ hostId: 'device:self', compression: baseStats, compressedCount: 2 })).toBe(
      '已压缩上下文（新增 2 段），当前约 18.5k tokens',
    )
  })
})
