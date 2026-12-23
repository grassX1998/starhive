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
    deviceRoles: { 'dev-a': 'root', 'dev-b': 'member' },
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

  it('allows adding and fully editing a device-exclusive skill repo source directly in single-device scope', () => {
    const emptyCfg = emptyAgentConfig('2026-04-01T00:00:00.000Z')

    // 1. 单设备视角空态：顶栏与空态卡片的「新增仓库源」按钮均可点击
    const emptyPatch = vi.fn()
    const syncSpy = vi.fn().mockResolvedValue({
      ok: true,
      changed: true,
      rev: 2,
      added: 1,
      updated: 0,
      removed: 0,
      total: 1,
    })
    const { rerender } = render(
      <SkillsPanel
        {...makeCtx(emptyCfg, '__skill_sources__', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch: emptyPatch,
          api: { syncAgentConfigSkillSource: syncSpy } as unknown as AgentPanelContext['api'],
        })}
      />,
    )
    expect(screen.getByText(/可在此直接新增仅本机订阅的仓库源/)).toBeTruthy()
    const addButtons = screen.getAllByRole('button', { name: /新增仓库源/ })
    expect(addButtons).toHaveLength(2)
    for (const btn of addButtons) {
      expect((btn as HTMLButtonElement).disabled).toBe(false)
    }

    // 点击空态卡片「新增仓库源」：自动预填 devices=['dev-a']、syncDeviceId='dev-a' 与含 agy 的默认引擎
    fireEvent.click(addButtons[1]!)
    const afterAdd = runPatched(emptyPatch, emptyCfg)
    expect(afterAdd.skillSources).toHaveLength(1)
    const created = afterAdd.skillSources![0]!
    expect(created.devices).toEqual(['dev-a'])
    expect(created.syncDeviceId).toBe('dev-a')
    expect(created.defaultEngines.agy?.enabled).toBe(true)

    // 2. 渲染新建的当前设备专属源：展示「本机专属」徽章，全部表单控件与删除均可用
    const editPatch = vi.fn()
    rerender(
      <SkillsPanel
        {...makeCtx(afterAdd, '__skill_sources__', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch: editPatch,
          api: { syncAgentConfigSkillSource: syncSpy } as unknown as AgentPanelContext['api'],
        })}
      />,
    )
    expect(screen.getByText('本机专属')).toBeTruthy()
    const topAddBtn = screen.getByRole('button', { name: /新增仓库源/ }) as HTMLButtonElement
    expect(topAddBtn.disabled).toBe(false)

    const nameInput = screen.getByLabelText(`名称 ${created.id}`) as HTMLInputElement
    const urlInput = screen.getByLabelText(`仓库地址 ${created.id}`) as HTMLInputElement
    const refInput = screen.getByLabelText(`分支 / Tag ${created.id}`) as HTMLInputElement
    const subdirInput = screen.getByLabelText(`子目录 ${created.id}`) as HTMLInputElement
    const syncDeviceSelect = screen.getByLabelText(`执行拉取节点 ${created.id}`) as HTMLSelectElement
    const autoSyncSelect = screen.getByLabelText(`自动轮询同步 ${created.id}`) as HTMLSelectElement
    const deleteBtn = screen.getByRole('button', {
      name: `移除此仓库源 ${created.name}`,
    }) as HTMLButtonElement

    expect(nameInput.disabled).toBe(false)
    expect(urlInput.disabled).toBe(false)
    expect(refInput.disabled).toBe(false)
    expect(subdirInput.disabled).toBe(false)
    expect(syncDeviceSelect.disabled).toBe(false)
    expect(syncDeviceSelect.value).toBe('dev-a')
    expect(autoSyncSelect.disabled).toBe(false)
    expect(deleteBtn.disabled).toBe(false)

    // 输入名称、仓库地址、分支、子目录均可正常写入配置
    fireEvent.change(nameInput, { target: { value: 'alpha-private' } })
    let updated = runPatched(editPatch, afterAdd)
    fireEvent.change(urlInput, { target: { value: 'https://git.internal/alpha/skills.git' } })
    updated = runPatched(editPatch, updated)
    fireEvent.change(refInput, { target: { value: 'release' } })
    updated = runPatched(editPatch, updated)
    fireEvent.change(subdirInput, { target: { value: 'custom-skills' } })
    updated = runPatched(editPatch, updated)

    expect(updated.skillSources?.[0]).toMatchObject({
      name: 'alpha-private',
      url: 'https://git.internal/alpha/skills.git',
      ref: 'release',
      subdir: 'custom-skills',
      devices: ['dev-a'],
      syncDeviceId: 'dev-a',
    })

    // 填写 URL 并保存（dirty=false）后，单设备视角可直接点击「立即同步」
    rerender(
      <SkillsPanel
        {...makeCtx(updated, '__skill_sources__', {
          scope: 'dev-a',
          host: 'alpha-host',
          dirty: false,
          api: { syncAgentConfigSkillSource: syncSpy } as unknown as AgentPanelContext['api'],
        })}
      />,
    )
    const syncBtn = screen.getByRole('button', { name: /立即同步/ }) as HTMLButtonElement
    expect(syncBtn.disabled).toBe(false)
    fireEvent.click(syncBtn)
    expect(syncSpy).toHaveBeenCalledWith(created.id)
  })

  it('protects global and multi-device shared sources in single-device scope while allowing subscribe, sync, and switch-to-global', () => {
    const config: AgentConfig = {
      ...emptyAgentConfig('2026-04-01T00:00:00.000Z'),
      skillSources: [
        {
          id: 'global-shared',
          name: 'global-shared',
          url: 'https://git.example.com/global/skills.git',
          defaultEngines: ENGINES_ALL,
        },
        {
          id: 'multi-shared',
          name: 'multi-shared',
          url: 'https://git.example.com/multi/skills.git',
          defaultEngines: ENGINES_ALL,
          devices: ['dev-a', 'dev-b'],
        },
      ],
    }

    const patch = vi.fn()
    const onChangeScope = vi.fn()
    const syncSpy = vi.fn().mockResolvedValue({
      ok: true,
      changed: false,
      rev: 1,
      added: 0,
      updated: 0,
      removed: 0,
      total: 0,
    })

    render(
      <SkillsPanel
        {...makeCtx(config, '__skill_sources__', {
          scope: 'dev-a',
          host: 'alpha-host',
          patch,
          onChangeScope,
          api: { syncAgentConfigSkillSource: syncSpy } as unknown as AgentPanelContext['api'],
        })}
      />,
    )

    // 共享源元数据输入框与删除按钮仍受保护禁用
    expect((screen.getByLabelText('名称 global-shared') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('仓库地址 global-shared') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('名称 multi-shared') as HTMLInputElement).disabled).toBe(true)
    expect(
      (screen.getByRole('button', { name: '移除此仓库源 global-shared' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '移除此仓库源 multi-shared' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    // 展示「本机已订阅」徽章，提供取消本机订阅、立即同步与切换到全局编辑按钮
    expect(screen.getAllByText('本机已订阅')).toHaveLength(2)
    const unsubBtns = screen.getAllByRole('button', { name: '取消本机订阅' })
    expect(unsubBtns).toHaveLength(2)
    fireEvent.click(unsubBtns[0]!)
    const afterUnsub = runPatched(patch, config)
    expect(afterUnsub.skillSources?.find(s => s.id === 'global-shared')?.devices).toEqual(['dev-b'])

    const syncBtns = screen.getAllByRole('button', { name: /立即同步/ })
    expect(syncBtns).toHaveLength(2)
    expect((syncBtns[0] as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(syncBtns[0]!)
    expect(syncSpy).toHaveBeenCalledWith('global-shared')

    // 顶栏提示条 + 两张共享源卡片均有「切换到全局编辑」按钮
    const switchBtns = screen.getAllByRole('button', { name: '切换到全局编辑' })
    expect(switchBtns.length).toBeGreaterThanOrEqual(3)
    fireEvent.click(switchBtns[1]!)
    expect(onChangeScope).toHaveBeenCalledWith('global')
  })

  it('resets SkillScopeSection explicitSelected state when switching skills or clearing targets', () => {
    const config: AgentConfig = {
      ...emptyAgentConfig('2026-04-01T00:00:00.000Z'),
      skills: [
        {
          id: 'sk-selected',
          name: 'sk-selected',
          description: 'restricted skill',
          body: 'a',
          files: [],
          engines: ENGINES_ALL,
          onlyDevices: ['dev-a'],
        },
        {
          id: 'sk-all',
          name: 'sk-all',
          description: 'global skill',
          body: 'b',
          files: [],
          engines: ENGINES_ALL,
        },
        {
          id: 'sk-all-2',
          name: 'sk-all-2',
          description: 'second global skill',
          body: 'c',
          files: [],
          engines: ENGINES_ALL,
        },
      ],
    }

    // 1. 选中仅限指定设备的 Skill 后，切换到全局所有设备 Skill 不残留「指定设备」态
    const { rerender } = render(<SkillsPanel {...makeCtx(config, 'sk-selected')} />)
    expect(screen.getByRole('button', { name: '指定设备' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '所有设备' }).getAttribute('aria-pressed')).toBe('false')

    rerender(<SkillsPanel {...makeCtx(config, 'sk-all')} />)
    expect(screen.getByRole('button', { name: '所有设备' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '指定设备' }).getAttribute('aria-pressed')).toBe('false')

    // 2. 在无可用设备时显式点击「指定设备」触发 explicitSelected，再切到另一 Skill 应重置为「所有设备」
    rerender(<SkillsPanel {...makeCtx(config, 'sk-all', { devices: [] })} />)
    fireEvent.click(screen.getByRole('button', { name: '指定设备' }))
    expect(screen.getByRole('button', { name: '指定设备' }).getAttribute('aria-pressed')).toBe('true')

    rerender(<SkillsPanel {...makeCtx(config, 'sk-all-2', { devices: [] })} />)
    expect(screen.getByRole('button', { name: '所有设备' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '指定设备' }).getAttribute('aria-pressed')).toBe('false')

    // 3. 同一 Skill 外部清空 onlyDevices（如放弃修改/重载）后也应回落到「所有设备」
    rerender(<SkillsPanel {...makeCtx(config, 'sk-selected')} />)
    expect(screen.getByRole('button', { name: '指定设备' }).getAttribute('aria-pressed')).toBe('true')
    const clearedConfig: AgentConfig = {
      ...config,
      skills: config.skills.map(s => (s.id === 'sk-selected' ? { ...s, onlyDevices: undefined } : s)),
    }
    rerender(<SkillsPanel {...makeCtx(clearedConfig, 'sk-selected')} />)
    expect(screen.getByRole('button', { name: '所有设备' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '指定设备' }).getAttribute('aria-pressed')).toBe('false')
  })
})

