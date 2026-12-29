import type {
  AgentConfig,
  AgentConfigSecretStatus,
  DeviceSummary,
  EngineVersionsCheckResponse,
  ImportScan,
  UsageQueryResponse,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '../../api/client'
import { makeDevice } from '../../test/fixtures'
import { AgentConfigView } from './AgentConfigView'
import type { AgentConfigApi } from './agentApi'

vi.mock('../editor/MonacoPane', () => ({
  default: (props: {
    value?: string
    readOnly?: boolean
    onChange?: (value: string) => void
  }) => (
    <textarea
      aria-label="markdown"
      value={props.value ?? ''}
      readOnly={props.readOnly}
      onChange={event => props.onChange?.(event.target.value)}
    />
  ),
}))

const NOW = '2026-11-21T10:00:00.000Z'

const engines = {
  codex: { enabled: true },
  dsh: { enabled: true },
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 5,
    updatedAt: NOW,
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://10.0.0.1:3425',
        keySecret: { secretId: 'model.key' },
        models: [
          { id: 'group/main', label: '主力模型' },
          { id: 'group/fast-dream', label: 'Fast Dream' },
        ],
      },
    ],
    instructions: { text: '全局说明' },
    skills: [
      {
        id: 'commit-zh',
        name: 'commit-zh',
        description: '中文提交信息',
        body: '用中文写提交信息',
        files: [],
        engines,
      },
    ],
    mcp: [
      {
        id: 'fs',
        name: 'fs',
        transport: { type: 'stdio', command: 'npx', cwd: '/srv' },
        engines,
      },
      {
        id: 'wolai',
        name: 'wolai',
        transport: { type: 'sse', url: 'https://mcp.example/mcp' },
        engines,
      },
    ],
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
    },
    deviceOverrides: {},
    ...overrides,
  }
}

function makeDevices(): DeviceSummary[] {
  return [
    makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      status: 'online',
      engines: {
        agy: { status: 'ready', activeVersion: '1.5.14', auth: { loggedIn: false } },
        codex: { status: 'ready', activeVersion: '0.160.0' },
        dsh: { status: 'failed', error: '网络超时，已中止' },
      },
    }),
    makeDevice({ deviceId: 'd-2', hostname: 'beta', status: 'offline', engines: undefined }),
  ]
}

const SCAN: ImportScan = {
  scanId: 'scan-1',
  model: { name: 'magpie', baseUrl: 'http://10.0.0.1:3425', needsSecret: false },
  instructions: { text: '导入的全局指令' },
  skills: [
    {
      id: 'imported-skill',
      name: 'imported-skill',
      description: '从设备导入',
      body: '正文',
      files: [],
    },
  ],
  mcp: [],
  agents: [],
  plugins: [],
  hooks: [],
}

interface FakeApi extends AgentConfigApi {
  calls: { get: number; put: number; scan: number; apply: number }
  lastPut: AgentConfig | undefined
}

const DEFAULT_UPDATES: EngineVersionsCheckResponse = {
  checkedAt: NOW,
  engines: [
    { engine: 'agy', lockedVersion: '2.1.330', configuredVersion: '2.1.330', latestVersion: '2.1.400' },
    { engine: 'codex', lockedVersion: '0.162.1', configuredVersion: '0.162.1', latestVersion: '0.162.1' },
    { engine: 'dsh', lockedVersion: '1.2.15', configuredVersion: '1.2.15', latestVersion: '1.2.15' },
  ],
}

const DEFAULT_USAGE: UsageQueryResponse = {
  generatedAt: NOW,
  range: '7d',
  totals: {
    inputTokens: 1_200_000,
    outputTokens: 300_000,
    reasoningTokens: 0,
    cacheReadTokens: 200_000,
    cacheWriteTokens: 0,
    totalTokens: 1_700_000,
    providerCostUsd: 8.4,
    subscriptionValueUsd: 5.25,
    chats: 4,
    turns: 11,
  },
  devices: [
    {
      deviceId: 'd-1',
      hostname: 'alpha',
      os: 'linux',
      inputTokens: 1_200_000,
      outputTokens: 300_000,
      reasoningTokens: 0,
      cacheReadTokens: 200_000,
      cacheWriteTokens: 0,
      totalTokens: 1_700_000,
      providerCostUsd: 8.4,
      subscriptionValueUsd: 5.25,
      chats: 4,
      turns: 11,
      projects: [
        {
          projectKey: 'd-1:/work/starhive',
          projectPath: '/work/starhive',
          projectName: 'starhive',
          matched: true,
          engines: ['codex'],
          inputTokens: 900_000,
          outputTokens: 200_000,
          reasoningTokens: 0,
          cacheReadTokens: 150_000,
          cacheWriteTokens: 0,
          totalTokens: 1_250_000,
          providerCostUsd: 8.4,
          subscriptionValueUsd: 0,
          chats: 3,
          turns: 8,
        },
      ],
    },
  ],
  byEngine: [
    {
      engine: 'agy',
      authMode: 'subscription',
      inputTokens: 1_200_000,
      outputTokens: 300_000,
      reasoningTokens: 0,
      cacheReadTokens: 200_000,
      cacheWriteTokens: 0,
      totalTokens: 1_700_000,
      providerCostUsd: 0,
      subscriptionValueUsd: 5.25,
      chats: 4,
      turns: 11,
    },
  ],
  byModel: [
    {
      engine: 'agy',
      authMode: 'subscription',
      model: 'gemini-4-neon',
      pricingSource: 'custom',
      inputTokens: 900_000,
      outputTokens: 200_000,
      reasoningTokens: 0,
      cacheReadTokens: 150_000,
      cacheWriteTokens: 0,
      totalTokens: 1_250_000,
      providerCostUsd: 0,
      subscriptionValueUsd: 5.25,
      chats: 3,
      turns: 8,
    },
  ],
}

function makeFakeApi(
  config: AgentConfig,
  options: {
    secrets?: Record<string, AgentConfigSecretStatus>
    putError?: Error
    usageReport?: UsageQueryResponse
  } = {},
): FakeApi {
  const calls = { get: 0, put: 0, scan: 0, apply: 0 }
  const fake: FakeApi = {
    calls,
    lastPut: undefined,
    getAgentConfig: vi.fn(async () => {
      calls.get += 1
      return {
        config: JSON.parse(JSON.stringify(config)) as AgentConfig,
        secrets: options.secrets ?? { 'model.key': { set: true, updatedAt: NOW } },
        devices: {},
      }
    }),
    putAgentConfig: vi.fn(async body => {
      calls.put += 1
      fake.lastPut = body.config
      if (options.putError !== undefined) throw options.putError
      return { rev: body.rev + 1, updatedAt: NOW }
    }),
    putAgentConfigSecret: vi.fn(async () => ({ set: true as const, updatedAt: NOW })),
    deleteAgentConfigSecret: vi.fn(async () => ({ set: false as const })),
    uploadAgentConfigSkillFile: vi.fn(async (_id, body) => ({
      file: {
        path: body.relativePath,
        size: 3,
        sha256: 'a'.repeat(64),
        executable: body.executable ?? false,
      },
    })),
    syncAgentConfigSkillSource: vi.fn(async sourceId => ({
      sourceId,
      ok: true,
      rev: config.rev + 1,
      updatedAt: NOW,
      changed: true,
      commit: '1234567890abcdef1234567890abcdef12345678',
      added: 1,
      updated: 0,
      removed: 0,
      total: 1,
      skillIds: ['repo-skills-repo-demo'],
    })),
    testAgentConfigModel: vi.fn(async () => ({ ok: true, latencyMs: 400 })),
    syncAgentConfigProviderModels: vi.fn(async () => ({
      rev: config.rev,
      updatedAt: NOW,
      changed: false,
      results: [{ providerId: 'magpie', ok: true, count: 0, models: [] }],
    })),
    scanAgentConfigImport: vi.fn(async () => {
      calls.scan += 1
      return SCAN
    }),
    applyAgentConfigImport: vi.fn(async () => {
      calls.apply += 1
      return { ok: true as const }
    }),
    getDeviceEngines: vi.fn(async () => ({
      policy: 'auto' as const,
      engines: { codex: { status: 'missing' as const }, dsh: { status: 'missing' as const } },
    })),
    updateDeviceEnginePolicy: vi.fn(async () => ({ policy: 'auto' as const })),
    ensureDeviceEngine: vi.fn(async () => ({ engine: 'codex' as const, version: '0.162.1' })),
    updateDeviceSystemEngine: vi.fn(async () => ({ engine: 'agy' as const, accepted: true as const })),
    updateSystemEngineAll: vi.fn(async () => ({
      engine: 'agy' as const,
      dispatched: ['d-1'],
      results: [{ deviceId: 'd-1', hostname: 'alpha', status: 'accepted' as const }],
    })),
    checkEngineUpdates: vi.fn(async () => DEFAULT_UPDATES),
    updateEngineVersions: vi.fn(async () => ({
      rev: 6,
      updatedAt: NOW,
      dispatched: [],
      engineVersions: {},
    })),
    probeDeviceEngineAuth: vi.fn(async () => ({
      engines: {
        codex: { status: 'ready' as const, activeVersion: '0.162.1', auth: { loggedIn: false } },
        dsh: { status: 'missing' as const },
      },
    })),
    startDeviceEngineLogin: vi.fn(async (_deviceId: string, engine, body) => ({
      session: {
        sessionId: `login-${engine}-${body?.method ?? 'default'}`,
        engine,
        method: body?.method ?? (engine === 'codex' ? 'device' : 'google'),
        status: 'awaiting_browser' as const,
        authUrl: 'https://auth.openai.com/codex/device',
        userCode: '55RE-U8ULF',
        needsInput: false,
        message: '请在网页完成授权',
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    })),
    pollDeviceEngineLogin: vi.fn(async (_deviceId: string, sessionId: string) => ({
      session: {
        sessionId,
        engine: 'codex' as const,
        method: 'device' as const,
        status: 'awaiting_browser' as const,
        authUrl: 'https://auth.openai.com/codex/device',
        userCode: '55RE-U8ULF',
        needsInput: false,
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    })),
    submitDeviceEngineLogin: vi.fn(async (_deviceId: string, sessionId: string) => ({
      session: {
        sessionId,
        engine: 'codex' as const,
        method: 'browser' as const,
        status: 'succeeded' as const,
        needsInput: true,
        auth: { loggedIn: true, account: 'bob@openai.example', source: 'host-auth-json' },
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    })),
    cancelDeviceEngineLogin: vi.fn(async () => ({ ok: true as const })),
    getEngineAutoUpdateStatus: vi.fn(async () => ({
      running: false,
      items: [
        { engine: 'agy' as const, effectiveEnabled: false, status: 'idle' as const },
        { engine: 'codex' as const, effectiveEnabled: false, status: 'idle' as const },
        { engine: 'dsh' as const, effectiveEnabled: false, status: 'idle' as const },
      ],
    })),
    runEngineAutoUpdate: vi.fn(async () => ({
      checkedAt: NOW,
      items: [
        {
          engine: 'agy' as const,
          effectiveEnabled: true,
          status: 'updated' as const,
          fromVersion: '2.1.330',
          toVersion: '2.1.400',
          dispatchedDevices: 1,
          updatedAt: NOW,
        },
      ],
    })),
    getUsage: vi.fn(async () => options.usageReport ?? DEFAULT_USAGE),
  }
  return fake
}

function renderView(
  api: FakeApi,
  options: { canWrite?: boolean; onOpenLoginTerminal?: ReturnType<typeof vi.fn> } = {},
): { onToast: ReturnType<typeof vi.fn>; unmount: () => void } {
  const onToast = vi.fn()
  const view = render(
    <AgentConfigView
      api={api}
      devices={makeDevices()}
      connection={null}
      connectionPhase="open"
      canWrite={options.canWrite ?? true}
      onToast={onToast}
      onDirtyChange={() => undefined}
      {...(options.onOpenLoginTerminal === undefined
        ? {}
        : { onOpenLoginTerminal: options.onOpenLoginTerminal })}
    />,
  )
  return { onToast, unmount: view.unmount }
}

async function waitForView(): Promise<void> {
  await screen.findByTestId('agent-nav-engines')
}

describe('AgentConfigView（极简 4 分栏）', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('左侧导航仅展示 4 分栏（引擎 / 模型服务 / 能力 / 用量），无 Subagents 与内置 Skill 矩阵', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    expect(screen.getByTestId('agent-nav-engines')).toBeInTheDocument()
    expect(screen.getByTestId('agent-nav-providers')).toBeInTheDocument()
    expect(screen.getByTestId('agent-nav-capabilities')).toBeInTheDocument()
    expect(screen.getByTestId('agent-nav-usage')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Subagents/ })).toBeNull()

    // 引擎页：3 张引擎卡 + 顶部全局自动保持最新 + 高级折叠 DSH 通道
    expect(screen.getByTestId('engine-auto-update-bar')).toBeInTheDocument()
    expect(screen.getByTestId('dsh-channel-advanced')).toBeInTheDocument()
    expect(screen.getByTestId('engine-card-agy')).toBeInTheDocument()
    expect(screen.getByTestId('engine-card-codex')).toBeInTheDocument()
    expect(screen.getByTestId('engine-card-dsh')).toBeInTheDocument()
    expect(screen.queryByLabelText('自动热更新检查周期')).toBeNull()
  })

  it('引擎分栏：支持全局自动保持最新开关、DSH 高级通道、引擎启停/鉴权/默认模型、节点同步与网页登录', async () => {
    const api = makeFakeApi(makeConfig())
    const { onToast } = renderView(api)
    await waitForView()

    // 开启自动保持最新 & 触发立即检查
    const autoGroup = screen.getByRole('group', { name: '自动保持最新' })
    fireEvent.click(within(autoGroup).getByRole('button', { name: '开启' }))
    fireEvent.click(screen.getByRole('button', { name: '立即检查' }))
    await waitFor(() => expect(api.runEngineAutoUpdate).toHaveBeenCalledWith({}))

    // 修改 DSH 发布通道（高级折叠）
    fireEvent.change(screen.getByLabelText('DSH 发布通道'), { target: { value: 'next' } })

    // 停用 Antigravity，切换 Codex 为官方订阅登录并选择默认模型
    const agyToggle = screen.getByRole('group', { name: 'Antigravity 启用状态' })
    fireEvent.click(within(agyToggle).getByRole('button', { name: '停用' }))

    const codexMode = screen.getByRole('group', { name: 'Codex 鉴权方式' })
    fireEvent.click(within(codexMode).getByRole('button', { name: '官方订阅登录' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Codex 默认模型' }), {
      target: { value: 'gpt-5.4' },
    })

    // 节点一键同步（Codex 版本未对齐）
    fireEvent.click(screen.getByRole('button', { name: '同步 alpha 上的 Codex' }))
    await waitFor(() => expect(api.ensureDeviceEngine).toHaveBeenCalledWith('d-1', 'codex'))
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining('已向 alpha 下发 Codex'))

    // 节点网页登录（Antigravity 未登录）
    fireEvent.click(screen.getByRole('button', { name: '登录 alpha 上的 Antigravity' }))
    const loginDialog = await screen.findByRole('dialog', { name: 'Antigravity 网页登录' })
    fireEvent.click(within(loginDialog).getByRole('button', { name: '关闭' }))

    // 保存并校验落盘结构
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.engineUpdate).toEqual({ autoUpdate: true, dshChannel: 'next' })
    expect(api.lastPut?.engines.agy).toEqual({ enabled: false, authMode: 'subscription' })
    expect(api.lastPut?.engines.codex).toEqual({
      enabled: true,
      authMode: 'subscription',
      defaultModel: 'gpt-5.4',
    })
  })

  it('模型服务分栏：顶部合并 Bot & Dreaming 模型路由卡 + 单选协议 + 扁平模型目录与连通测试', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByTestId('agent-nav-providers'))
    expect(await screen.findByTestId('bot-model-routing-card')).toBeInTheDocument()

    // 配置 Bot 默认模型与 Dreaming 模型（统一草稿保存）
    fireEvent.change(screen.getByTestId('host-agent-default-model-select'), {
      target: { value: 'magpie::group/main' },
    })
    fireEvent.change(screen.getByTestId('dream-model-select'), {
      target: { value: 'magpie::group/fast-dream' },
    })

    // 新增 Provider，选择单一协议并添加模型单价
    fireEvent.click(screen.getByRole('button', { name: '新增 Provider' }))
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'anthropic-direct' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://api.anthropic.com' } })
    fireEvent.change(screen.getByTestId('provider-protocol-select'), {
      target: { value: 'anthropic-messages' },
    })
    fireEvent.click(screen.getByRole('button', { name: /添加模型/ }))
    fireEvent.change(screen.getByPlaceholderText('模型 ID'), { target: { value: 'claude-sonnet-4-6' } })
    fireEvent.change(screen.getByPlaceholderText('输入 $/1M'), { target: { value: '3' } })
    fireEvent.change(screen.getByPlaceholderText('输出 $/1M'), { target: { value: '15' } })

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.hostAgent).toEqual({
      defaultModel: { providerId: 'magpie', model: 'group/main' },
      dreamModel: { providerId: 'magpie', model: 'group/fast-dream' },
    })
    const savedProviders = api.lastPut?.providers ?? []
    expect(savedProviders.map(p => p.name)).toEqual(['magpie', 'anthropic-direct'])
    expect(savedProviders[1]?.protocols).toEqual(['anthropic-messages'])
    expect(savedProviders[1]?.models?.[0]?.pricing).toEqual({ inputPer1M: 3, outputPer1M: 15 })

    // 切回 magpie 测试连通性
    fireEvent.click(screen.getByRole('button', { name: /magpie/ }))
    fireEvent.click(screen.getByRole('button', { name: '测试连通性' }))
    await waitFor(() => expect(api.testAgentConfigModel).toHaveBeenCalledWith({ providerId: 'magpie' }))
  })

  it('能力分栏：支持全局指令单编辑器、自定义 Skills（无内置矩阵）与 MCP 兼容性检查及设备覆盖', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByTestId('agent-nav-capabilities'))

    // 1. 全局指令单编辑器
    const editor = await screen.findByLabelText('markdown')
    fireEvent.change(editor, { target: { value: '统一全局指令内容' } })
    expect(document.querySelector('.preview-box')?.textContent ?? '').toContain('统一全局指令内容')

    // 2. Skills 子 Tab：只展示 Git 仓库源与自定义 Skill，不再展示内置 Skill 矩阵
    fireEvent.click(screen.getByTestId('cap-tab-skills'))
    expect(await screen.findByRole('button', { name: /commit-zh/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Git 仓库源/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /starhive-plan/ })).toBeNull()

    // 切设备范围并测试 Skill 设备覆盖
    fireEvent.click(screen.getByRole('button', { name: '范围' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /alpha/ }))
    fireEvent.click(await screen.findByRole('button', { name: '单独设置' }))
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'commit-zh2' } })
    expect(screen.getByRole('button', { name: '恢复为全局值' })).toBeInTheDocument()

    // 3. MCP 子 Tab：SSE 在 Codex / Antigravity 不可用
    fireEvent.click(screen.getByTestId('cap-tab-mcp'))
    fireEvent.click(await screen.findByRole('button', { name: /^wolai/ }))
    expect(screen.getByRole('button', { name: /Codex.*不可用/ })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.instructions.text).toBe('统一全局指令内容')
    expect(api.lastPut?.deviceOverrides['d-1']?.['skill:commit-zh']?.mode).toBe('custom')
  })

  it('用量分栏、导入向导、只读模式与 409 冲突处理', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    // 用量分栏
    fireEvent.click(screen.getByTestId('agent-nav-usage'))
    expect((await screen.findAllByText('1.70M')).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: '近 30 天' }))
    await waitFor(() => expect(api.getUsage).toHaveBeenCalledWith({ range: '30d' }))

    // 导入向导四步
    fireEvent.click(screen.getByRole('button', { name: /从设备导入/ }))
    const dialog = await screen.findByRole('dialog', { name: '导入现有配置' })
    fireEvent.click(within(dialog).getByRole('button', { name: '读取配置' }))
    expect(await within(dialog).findByText(/全局指令 ·/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '下一步' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: '下一步' }))
    fireEvent.click(within(dialog).getByRole('button', { name: /导入/ }))
    await waitFor(() => expect(api.calls.apply).toBe(1))
  })

  it('保存遇到 409 时提示并重载；只读模式禁用编辑', async () => {
    const conflictApi = makeFakeApi(makeConfig(), {
      putError: new ApiError(409, 'CONFLICT', 'rev mismatch'),
    })
    const { onToast, unmount } = renderView(conflictApi)
    await waitForView()

    fireEvent.click(screen.getByTestId('agent-nav-providers'))
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'magpie2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(conflictApi.calls.put).toBe(1))
    await waitFor(() => expect(conflictApi.calls.get).toBe(2))
    expect(onToast).toHaveBeenCalledWith('配置已在别处修改，已重新载入，请核对后再保存。')
    unmount()

    const roApi = makeFakeApi(makeConfig())
    renderView(roApi, { canWrite: false })
    await waitForView()
    expect(screen.getByText('你当前只能查看，修改需要管理员登录。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
  })
})
