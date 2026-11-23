import { describe, expect, it } from 'vitest'

import {
  buildModelsEndpointUrl,
  deriveProviderProtocols,
  mergeSyncedProviderModels,
  parseProviderModelsPayload,
} from './providerModels.js'

const MAGPIE_SAMPLE = {
  object: 'list',
  data: [
    {
      id: 'group/main',
      display_name: 'main',
      magpie_label: 'main',
      context_window: 1000000,
      reasoning: true,
      reasoning_levels: ['high'],
      native_endpoints: null,
      pricing: {
        prompt: '0.000004',
        completion: '0.00002',
        input_cache_read: '0.0000002',
        input_cache_write: '0.000005',
      },
    },
    {
      id: 'vm2apicc/claude-fable-5-2',
      display_name: 'Claude Fable 5.2',
      context_window: 1000000,
      reasoning: true,
      reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      native_endpoints: ['/v1/messages'],
      pricing: {
        prompt: '0.000008',
        completion: '0.00004',
      },
    },
    {
      id: 'codex/gpt-6.2-sol',
      display_name: 'GPT-6.2-Sol',
      context_window: 500000,
      reasoning: true,
      reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      native_endpoints: ['/v1/responses'],
    },
    {
      id: 'zhipu/glm-5.4',
      display_name: 'GLM-5.4',
      context_window: 1000000,
      reasoning: true,
      reasoning_levels: ['low', 'high', 'max'],
      native_endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/messages'],
    },
    {
      id: 'group/oracle',
      display_name: 'oracle',
      magpie_label: 'oracle',
      context_length: 922000,
      reasoning: true,
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }, { effort: 'high' }],
      pricing: null,
    },
    {
      id: 'deepseek/deepseek-flash',
      display_name: 'DeepSeek-V4.1-Flash',
      max_input_tokens: 1048576,
      reasoning: true,
      reasoning_levels: ['none', 'low', 'high', 'max'],
      native_endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/messages'],
      pricing: {
        prompt: '0.00000015',
        completion: '0.0000006',
        input_cache_read: '0.000000003',
      },
    },
    {
      id: 'group/main',
      display_name: 'duplicate-ignored',
    },
  ],
}

describe('providerModels', () => {
  it('buildModelsEndpointUrl 兼容末尾斜杠与已带 /v1 的地址', () => {
    expect(buildModelsEndpointUrl('http://10.156.217.223:3425')).toBe(
      'http://10.156.217.223:3425/v1/models',
    )
    expect(buildModelsEndpointUrl('http://10.156.217.223:3425/')).toBe(
      'http://10.156.217.223:3425/v1/models',
    )
    expect(buildModelsEndpointUrl('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/models',
    )
    expect(buildModelsEndpointUrl('https://api.openai.com/v1/')).toBe(
      'https://api.openai.com/v1/models',
    )
  })

  it('parseProviderModelsPayload 解析 Magpie 字段、协议、单价换算与 OpenAI 简版响应', () => {
    const parsed = parseProviderModelsPayload(MAGPIE_SAMPLE)
    expect(parsed).toHaveLength(6)
    expect(parsed[0]).toEqual({
      id: 'group/main',
      label: 'main',
      contextWindow: 1000000,
      thinking: true,
      efforts: ['high'],
      pricing: {
        inputPer1M: 4,
        outputPer1M: 20,
        cacheReadPer1M: 0.2,
        cacheWritePer1M: 5,
      },
    })
    expect(parsed[1]?.protocols).toEqual(['anthropic-messages'])
    expect(parsed[2]?.protocols).toEqual(['openai-responses'])
    expect(parsed[3]?.protocols).toEqual([
      'anthropic-messages',
      'openai-responses',
      'openai-chat',
    ])
    expect(parsed[4]).toEqual({
      id: 'group/oracle',
      label: 'oracle',
      contextWindow: 922000,
      thinking: true,
      efforts: ['high', 'max'],
    })
    expect(parsed[5]).toEqual({
      id: 'deepseek/deepseek-flash',
      label: 'DeepSeek-V4.1-Flash',
      contextWindow: 1048576,
      thinking: true,
      efforts: ['none', 'low', 'high', 'max'],
      protocols: ['anthropic-messages', 'openai-responses', 'openai-chat'],
      pricing: {
        inputPer1M: 0.15,
        outputPer1M: 0.6,
        cacheReadPer1M: 0.003,
      },
    })

    expect(deriveProviderProtocols(parsed)).toEqual([
      'anthropic-messages',
      'openai-responses',
      'openai-chat',
    ])
    expect(
      deriveProviderProtocols([
        { id: 'claude-1', protocols: ['anthropic-messages'] },
        { id: 'gpt-1', protocols: ['openai-responses'] },
      ]),
    ).toEqual(['anthropic-messages', 'openai-responses'])

    const openaiSimple = parseProviderModelsPayload({
      data: [{ id: 'gpt-4o' }, { id: 'o3', name: 'o3' }, { id: '' }],
    })
    expect(openaiSimple).toEqual([{ id: 'gpt-4o' }, { id: 'o3' }])
  })

  it('mergeSyncedProviderModels 同步三引擎并保留已有自定义单价与 variants', () => {
    const merged = mergeSyncedProviderModels(
      {
        claude: [
          {
            id: 'group/oracle',
            variants: ['fast', 'deep'],
            pricing: { inputPer1M: 8, outputPer1M: 40 },
          },
        ],
      },
      [
        { id: 'group/main', label: 'main', pricing: { inputPer1M: 4, outputPer1M: 20 } },
        { id: 'group/oracle', label: 'oracle' },
      ],
    )

    expect(merged.claude).toEqual([
      { id: 'group/main', label: 'main', pricing: { inputPer1M: 4, outputPer1M: 20 } },
      {
        id: 'group/oracle',
        label: 'oracle',
        variants: ['fast', 'deep'],
        pricing: { inputPer1M: 8, outputPer1M: 40 },
      },
    ])
    expect(merged.codex).toEqual(merged.claude)
    expect(merged.opencode).toEqual(merged.claude)
  })
})
