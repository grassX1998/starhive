import type { AgentConfig, DeviceSummary } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { emptyAgentConfig } from '../../../state/agent'
import { SkillsPanel } from './SkillsPanel'
import type { AgentPanelContext } from './shared'

afterEach(cleanup)

const ENGINES_ALL = {
  claude: { enabled: true },
  codex: { enabled: true },
  opencode: { enabled: true },
  agy: { enabled: true },
}

const SAMPLE_DEVICES: DeviceSummary[] = [
  {
    deviceId: 'dev-a',
    hostname: 'alpha-host',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'online',
    lastSeenAt: '2026-04-01T00:00:00.000Z',
  },
  {
    deviceId: 'dev-b',
    hostname: 'beta-host',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'offline',
    lastSeenAt: '2026-04-01T00:00:00.000Z',
  },
]

function makeCtx(
  config: AgentConfig,
  selectedId: string,
  overrides: Partial<AgentPanelContext> = {},
): AgentPanelContext {
  return {
    config,
    secrets: {},
    scope: 'global',
    host: 'all',
    canWrite: true,
    readOnly: false,
    dirty: false,
    devices: SAMPLE_DEVICES,
    deviceStatus: { 'dev-a': { supportsV6: true }, 'dev-b': { supportsV6: true } },
    deviceRoles: { 'dev-a': 'root', 'dev-b': 'untrusted' },
    liveEngines: {},
    selection: { skill: selectedId },
    onSelect: vi.fn(),
    onChangeScope: vi.fn(),
    patch: vi.fn(),
    saveSecret: vi.fn().mockResolvedValue(true),
    deleteSecret: vi.fn().mockResolvedValue(true),
    onToast: vi.fn(),
    onReloadConfig: vi.fn().mockResolvedValue(undefined),
    onOpenWizard: vi.fn(),
    onRetryLoad: vi.fn(),
    api: {} as AgentPanelContext['api'],
    ...overrides,
  }
}

function runPatched(patchSpy: ReturnType<typeof vi.fn>, base: AgentConfig): AgentConfig {
  const mutator = patchSpy.mock.calls.at(-1)?.[0] as
    | ((draft: AgentConfig) => AgentConfig | void)
    | undefined
  expect(mutator).toBeDefined()
  const draft = JSON.parse(JSON.stringify(base)) as AgentConfig
  return mutator!(draft) ?? draft
}

describe('SkillsPanel orphaned repo-managed skill delete button', () => {
  it('hides delete button for active repo-managed skill and enables delete button when source is missing', () => {
    const config: AgentConfig = {
      ...emptyAgentConfig('2026-01-01T00:00:00.000Z'),
      skillSources: [
        {
          id: 'active-src',
          name: 'Active Repo',
          url: 'https://git.example.com/active/skills.git',
          defaultEngines: ENGINES_ALL,
        },
      ],
      skills: [
        {
          id: 'managed-live',
          name: 'managed-live',
          description: 'from active source',
          body: 'hello',
          files: [],
          engines: ENGINES_ALL,
          source: { sourceId: 'active-src', relDir: 'managed-live' },
        },
        {
          id: 'managed-orphan',
          name: 'managed-orphan',
          description: 'from deleted source',
          body: 'orphan',
          files: [],
          engines: ENGINES_ALL,
          source: { sourceId: 'deleted-src', relDir: 'managed-orphan' },
        },
      ],
    }

    const { rerender } = render(<SkillsPanel {...makeCtx(config, 'managed-live')} />)
    expect(screen.queryByRole('button', { name: /删除/ })).toBeNull()

    const orphanCtx = makeCtx(config, 'managed-orphan')
    rerender(<SkillsPanel {...orphanCtx} />)
    const deleteBtn = screen.getByRole('button', { name: /删除/ })
    expect(deleteBtn).toBeTruthy()
    fireEvent.click(deleteBtn)
    expect(orphanCtx.patch).toHaveBeenCalled()
  })
})

describe('agentConfig.v6 SkillsPanel & SkillSourcesSection interactions', () => {
  it('supports repo source device multi-select, 0-device pause warning, offline sync warning, single-device quick subscribe, and legacy v6 notice', () => {
    const config: AgentConfig = {
      ...emptyAgentConfig('2026-04-01T00:00:00.000Z'),
      skillSources: [
        {
          id: 'team',
          name: 'team-repo',
          url: 'https://git.example.com/team/skills.git',
          defaultEngines: ENGINES_ALL,
          devices: [],
          syncDeviceId: 'dev-b',
        },
      ],
    }

    // 1. 全局视角：0 设备暂停警告 + 离线同步节点警告 + 非 v6 在线节点提示
    const globalPatch = vi.fn()
    const { rerender } = render(
      <SkillsPanel
        {...makeCtx(config, '__skill_sources__', {
          patch: globalPatch,
          deviceStatus: { 'dev-a': { supportsV6: false }, 'dev-b': { supportsV6: true } },
        })}
      />,
    )
    expect(screen.getByText('已暂停向所有设备下发')).toBeTruthy()
    expect(screen.getByText(/节点「beta-host」当前离线/)).toBeTruthy()
    expect(screen.getByText('部分在线节点尚未升级')).toBeTruthy()

    // 勾选 alpha-host 加入订阅设备
    fireEvent.click(screen.getByRole('button', { name: /alpha-host/ }))
    const afterSelect = runPatched(globalPatch, config)
    expect(afterSelect.skillSources?.[0]?.devices).toEqual(['dev-a'])

    // 2. 单设备视角（beta-host 未订阅）：展示本机未订阅徽章、一键订阅与切回全局按钮
    const devicePatch = vi.fn()
    const onChangeScope = vi.fn()
    rerender(
      <SkillsPanel
        {...makeCtx(afterSelect, '__skill_sources__', {
          scope: 'dev-b',
          host: 'beta-host',
          patch: devicePatch,
          onChangeScope,
        })}
      />,
    )
    expect(screen.getByText('本机未订阅')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '为本机订阅' }))
    const afterQuickSub = runPatched(devicePatch, afterSelect)
    expect(afterQuickSub.skillSources?.[0]?.devices).toEqual(['dev-a', 'dev-b'])

    fireEvent.click(screen.getAllByRole('button', { name: '切换到全局编辑' })[0]!)
    expect(onChangeScope).toHaveBeenCalledWith('global')
  })

  it('groups subscribed vs unsubscribed skills in device scope and supports one-click subscribe', () => {
    const config: AgentConfig = {
      ...emptyAgentConfig('2026-04-01T00:00:00.000Z'),
      skills: [
        {
          id: 'sk-sub',
          name: 'sk-sub',
          description: 'subscribed on dev-a',
          body: 'ok',
          files: [],
          engines: ENGINES_ALL,
        },
        {
          id: 'sk-unsub',
          name: 'sk-unsub',
          description: 'only on dev-b',
          body: 'other',
          files: [],
          engines: ENGINES_ALL,
          onlyDevices: ['dev-b'],
        },
      ],
    }

    const patch = vi.fn()
    render(
      <SkillsPanel
        {...makeCtx(config, 'sk-unsub', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch,
        })}
      />,
    )
    expect(screen.getByText('当前设备已订阅')).toBeTruthy()
    expect(screen.getByText('当前设备未订阅')).toBeTruthy()
    expect(screen.getByText('当前设备「alpha-host」未订阅此 Skill')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '将 alpha-host 加入订阅' }))
    const next = runPatched(patch, config)
    expect(next.skills.find(s => s.id === 'sk-unsub')?.onlyDevices).toEqual(['dev-b', 'dev-a'])
  })

  it('supports key-level Skill env inherit/override/mask/restore in device scope even for repo-managed skills', () => {
    const baseConfig: AgentConfig = {
      ...emptyAgentConfig('2026-04-01T00:00:00.000Z'),
      skillSources: [
        {
          id: 'team',
          name: 'team-repo',
          url: 'https://git.example.com/team/skills.git',
          defaultEngines: ENGINES_ALL,
        },
      ],
      skills: [
        {
          id: 'repo-sk',
          name: 'repo-sk',
          description: 'managed',
          body: 'readonly body',
          files: [],
          engines: ENGINES_ALL,
          source: { sourceId: 'team', relDir: 'repo-sk' },
          env: {
            ENDPOINT_URL: { literal: 'https://global.example.com' },
            MASK_KEY: { literal: 'global-val' },
          },
        },
      ],
    }

    // 1. 编辑继承键自动切入 custom 并只写入该键 diff
    const patch1 = vi.fn()
    const { rerender } = render(
      <SkillsPanel
        {...makeCtx(baseConfig, 'repo-sk', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch: patch1,
        })}
      />,
    )
    // 确认展示安全注入提示
    expect(screen.getByText(/独立终端运行的 agy CLI 需本机自行配置环境变量/)).toBeTruthy()
    const endpointInput = screen.getByLabelText('环境变量值 ENDPOINT_URL') as HTMLInputElement
    expect(endpointInput.disabled).toBe(false)
    fireEvent.change(endpointInput, { target: { value: 'https://local.example.com' } })
    const afterOverride = runPatched(patch1, baseConfig)
    expect(afterOverride.deviceOverrides['dev-a']?.['skill:repo-sk']).toEqual({
      mode: 'custom',
      fields: {
        env: {
          ENDPOINT_URL: { literal: 'https://local.example.com' },
        },
      },
    })

    // 2. 屏蔽另一条继承键 MASK_KEY -> 写入 null
    const patch2 = vi.fn()
    rerender(
      <SkillsPanel
        {...makeCtx(afterOverride, 'repo-sk', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch: patch2,
        })}
      />,
    )
    const maskButtons = screen.getAllByRole('button', { name: '屏蔽' })
    fireEvent.click(maskButtons[1]!)
    const afterMask = runPatched(patch2, afterOverride)
    expect(afterMask.deviceOverrides['dev-a']?.['skill:repo-sk']?.fields?.env).toEqual({
      ENDPOINT_URL: { literal: 'https://local.example.com' },
      MASK_KEY: null,
    })

    // 3. 恢复被屏蔽键与复原已覆写键
    const patch3 = vi.fn()
    rerender(
      <SkillsPanel
        {...makeCtx(afterMask, 'repo-sk', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch: patch3,
        })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    const afterUnmask = runPatched(patch3, afterMask)
    expect(afterUnmask.deviceOverrides['dev-a']?.['skill:repo-sk']?.fields?.env).toEqual({
      ENDPOINT_URL: { literal: 'https://local.example.com' },
    })

    const patch4 = vi.fn()
    rerender(
      <SkillsPanel
        {...makeCtx(afterUnmask, 'repo-sk', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch: patch4,
        })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '复原' }))
    const afterRestore = runPatched(patch4, afterUnmask)
    expect(afterRestore.deviceOverrides['dev-a']).toBeUndefined()
  })
})

