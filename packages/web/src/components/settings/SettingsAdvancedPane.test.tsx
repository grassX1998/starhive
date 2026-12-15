import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { AgentConfig, DeviceSummary, HostAgentMemoryInspectResponse } from '@starhive/protocol'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import { SettingsAdvancedPane } from './SettingsAdvancedPane'

function makeAgentConfig(): AgentConfig {
  return {
    rev: 5,
    updatedAt: '2026-12-15T10:00:00Z',
    model: {
      name: 'default',
      baseUrl: 'https://api.example.invalid',
      keySecret: { secretId: 'k1' },
      defaultModels: { claude: 'group/main' },
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
    deviceOverrides: {},
    providers: [
      {
        id: 'magpie',
        name: 'Magpie',
        baseUrl: 'https://api.example.invalid',
        keySecret: { secretId: 'k1' },
        models: {
          claude: [
            { id: 'group/main', label: 'Main' },
            { id: 'group/fast-dream', label: 'Fast Dream' },
          ],
        },
      },
    ],
    hostAgent: {
      defaultModel: { providerId: 'magpie', model: 'group/main' },
    },
  }
}

function makeDevice(): DeviceSummary {
  return {
    deviceId: 'dev-1',
    hostname: 'dev-box',
    status: 'online',
    version: '1.0.0',
    os: 'Linux',
    arch: 'x86_64',
    protocol: 1,
    lastSeenAt: '2026-12-15T10:00:00Z',
    caps: ['fs', 'git', 'chat'],
  } as unknown as DeviceSummary
}

function makeInspectResponse(): HostAgentMemoryInspectResponse {
  return {
    scopes: [
      {
        target: { kind: 'global' },
        label: '设备全局记忆',
        indexMd: '# 长期记忆索引\n- ui-verify: UI 规范',
        coreRules: ['回复使用中文'],
        topics: [
          {
            slug: 'ui-verify',
            title: 'UI Playwright 验证',
            summary: 'UI 改动需在隔离环境跑 Playwright',
            origin: 'explicit',
            confidence: 0.95,
            updatedAt: '2026-12-15',
            ttlDays: null,
            bytes: 512,
          },
        ],
        topicCount: 1,
        maxTopics: 20,
        totalBytes: 512,
        maxBytes: 48 * 1024,
        inboxCount: 0,
        lastDreamAt: '2026-12-15T09:00:00Z',
        recentDreams: [],
      },
    ],
    totalTopics: 1,
    totalBytes: 512,
    lastDreamAt: '2026-12-15T09:00:00Z',
  }
}

describe('SettingsAdvancedPane', () => {
  it('默认折叠记忆诊断面板且不发请求，展开后支持只读浏览、删除单条、重置作用域与配置 Dream 模型覆盖', async () => {
    const initialConfig = makeAgentConfig()
    const putAgentConfig = vi.fn(async ({ config: _config }: { rev: number; config: AgentConfig }) => ({
      rev: 6,
      updatedAt: '2026-12-15T10:05:00Z',
    }))
    const api = {
      getAgentConfig: vi.fn(async () => ({ config: initialConfig, secrets: {} })),
      putAgentConfig,
    } as unknown as ApiClient

    const inspectMemory = vi.fn(async () => makeInspectResponse())
    const readMemoryTopic = vi.fn(async () => ({
      topic: {
        slug: 'ui-verify',
        title: 'UI Playwright 验证',
        summary: 'UI 改动需在隔离环境跑 Playwright',
        origin: 'explicit' as const,
        confidence: 0.95,
        updatedAt: '2026-12-15',
        ttlDays: null,
        bytes: 512,
        body: '- 必须在隔离 broker + web 实例上验证',
      },
      hits: 3,
      lastReadAt: '2026-12-15T09:30:00Z',
    }))
    const deleteMemoryTopic = vi.fn(async () => ({ deleted: true }))
    const clearMemoryScope = vi.fn(async () => ({ clearedTopics: 1, clearedInboxFiles: 0 }))
    const uiConnection = {
      hostAgent: {
        inspectMemory,
        readMemoryTopic,
        deleteMemoryTopic,
        clearMemoryScope,
      },
    } as unknown as UiConnection

    const onToast = vi.fn()
    render(
      <SettingsAdvancedPane
        devices={[makeDevice()]}
        api={api}
        uiConnection={uiConnection}
        canWrite={true}
        onToast={onToast}
      />,
    )

    // 1. 默认折叠：未展开时不调用 inspectMemory
    expect(screen.getByTestId('memory-diagnostics-toggle').getAttribute('aria-expanded')).toBe('false')
    expect(inspectMemory).not.toHaveBeenCalled()

    // 2. 配置 Dreaming 低成本模型覆盖项，且保留原有 defaultModel
    const dreamSelect = screen.getByTestId('dream-model-select') as HTMLSelectElement
    await waitFor(() => expect(dreamSelect.disabled).toBe(false))
    fireEvent.change(dreamSelect, { target: { value: 'magpie::group/fast-dream' } })
    await waitFor(() => expect(putAgentConfig).toHaveBeenCalledTimes(1))
    const savedCfg = putAgentConfig.mock.calls[0]![0].config
    expect(savedCfg.hostAgent?.dreamModelSelection).toEqual({
      providerId: 'magpie',
      model: 'group/fast-dream',
    })
    expect(savedCfg.hostAgent?.defaultModel).toEqual({
      providerId: 'magpie',
      model: 'group/main',
    })

    // 3. 展开记忆兜底面板并只读预览 topic
    fireEvent.click(screen.getByTestId('memory-diagnostics-toggle'))
    await waitFor(() => expect(inspectMemory).toHaveBeenCalledWith('dev-1'))
    expect(await screen.findByTestId('memory-diagnostics-summary')).toBeTruthy()

    fireEvent.click(screen.getByTestId('memory-topic-toggle-ui-verify'))
    await waitFor(() => expect(readMemoryTopic).toHaveBeenCalledWith('dev-1', { kind: 'global' }, 'ui-verify'))
    expect((await screen.findByTestId('memory-topic-body-ui-verify')).textContent).toContain(
      '必须在隔离 broker + web 实例上验证',
    )

    // 4. 删除单条 topic
    fireEvent.click(screen.getByTestId('memory-topic-delete-ui-verify'))
    await waitFor(() =>
      expect(deleteMemoryTopic).toHaveBeenCalledWith('dev-1', { kind: 'global' }, 'ui-verify'),
    )

    // 5. 重置作用域（需二次确认）
    fireEvent.click(screen.getByTestId('memory-clear-global'))
    fireEvent.click(screen.getByTestId('memory-clear-confirm-global'))
    await waitFor(() => expect(clearMemoryScope).toHaveBeenCalledWith('dev-1', { kind: 'global' }))
  })
})
