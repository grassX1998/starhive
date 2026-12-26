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
  claude: { enabled: true },
  codex: { enabled: true },
  opencode: { enabled: true },
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 5,
    updatedAt: NOW,
    model: {
      name: 'magpie',
      baseUrl: 'http://10.0.0.1:3425',
      keySecret: { secretId: 'model.key' },
      defaultModels: { claude: 'main' },
    },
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
    agents: [
      {
        id: 'fixer',
        name: 'fixer',
        description: '有界实现',
        prompt: '先写测试',
        tools: ['read', 'edit'],
        engines,
      },
    ],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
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
        claude: { status: 'ready', activeVersion: '2.1.330' },
        codex: { status: 'missing' },
        opencode: { status: 'failed', error: '网络超时，已中止' },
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
  calls: {
    get: number
    put: number
    scan: number
    apply: number
  }
  lastPut: AgentConfig | undefined
}

const DEFAULT_UPDATES: EngineVersionsCheckResponse = {
  checkedAt: NOW,
  engines: [
    { engine: 'claude', lockedVersion: '2.1.330', configuredVersion: '2.1.330', latestVersion: '2.1.400' },
    { engine: 'codex', lockedVersion: '0.162.1', configuredVersion: '0.162.1', latestVersion: '0.162.1' },
    { engine: 'opencode', lockedVersion: '1.2.15', configuredVersion: '1.2.15', latestVersion: '1.2.15' },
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
          engines: ['claude'],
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
        {
          projectKey: 'd-1:__unmatched__',
          projectPath: '__unmatched__',
          projectName: '其他目录',
          matched: false,
          engines: ['claude'],
          inputTokens: 300_000,
          outputTokens: 100_000,
          reasoningTokens: 0,
          cacheReadTokens: 50_000,
          cacheWriteTokens: 0,
          totalTokens: 450_000,
          providerCostUsd: 0,
          subscriptionValueUsd: 5.25,
          chats: 1,
          turns: 3,
        },
      ],
    },
  ],
  byEngine: [
    {
      engine: 'claude',
      authMode: 'provider',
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
  ],
  byModel: [
    {
      engine: 'claude',
      authMode: 'provider',
      model: 'claude-sonnet-4-6',
      pricingSource: 'custom',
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
      engines: { claude: { status: 'ready' as const }, codex: { status: 'missing' as const }, opencode: { status: 'missing' as const } },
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
    updateEngineVersions: vi.fn(async body => ({
      rev: 6,
      updatedAt: NOW,
      dispatched: body.targets.claude ? [{ deviceId: 'd-1', engine: 'claude' as const, version: body.targets.claude }] : [],
      engineVersions: {
        ...(body.targets.claude ? { claude: { version: body.targets.claude, entries: {} } } : {}),
      },
    })),
    probeDeviceEngineAuth: vi.fn(async () => ({
      engines: {
        claude: { status: 'ready' as const, activeVersion: '2.1.330', auth: { loggedIn: true, account: 'alice@example.com' } },
        codex: { status: 'ready' as const, activeVersion: '0.162.1', auth: { loggedIn: false } },
        opencode: { status: 'missing' as const },
      },
    })),
    startDeviceEngineLogin: vi.fn(async (_deviceId: string, engine, body) => ({
      session: {
        sessionId: `login-${engine}-${body?.method ?? 'default'}`,
        engine,
        method: body?.method ?? (engine === 'codex' ? 'device' : 'google'),
        status: 'awaiting_browser' as const,
        authUrl:
          engine === 'codex'
            ? body?.method === 'browser'
              ? 'https://auth.openai.com/oauth/authorize?state=1'
              : 'https://auth.openai.com/codex/device'
            : 'https://accounts.google.com/o/oauth2/auth?state=1',
        ...(engine === 'codex' && body?.method !== 'browser' ? { userCode: '55RE-U8ULF' } : {}),
        needsInput: engine !== 'codex' || body?.method === 'browser',
        inputHint: '粘贴授权码或回调链接',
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
        { engine: 'claude' as const, effectiveEnabled: false, status: 'idle' as const },
        { engine: 'codex' as const, effectiveEnabled: false, status: 'idle' as const },
        { engine: 'opencode' as const, effectiveEnabled: false, status: 'idle' as const },
        { engine: 'agy' as const, effectiveEnabled: false, status: 'idle' as const },
      ],
    })),
    runEngineAutoUpdate: vi.fn(async () => ({
      checkedAt: NOW,
      items: [
        {
          engine: 'claude' as const,
          effectiveEnabled: true,
          status: 'updated' as const,
          fromVersion: '2.1.330',
          toVersion: '2.1.400',
          dispatchedDevices: 1,
          updatedAt: NOW,
        },
        { engine: 'codex' as const, effectiveEnabled: false, status: 'skipped' as const, updatedAt: NOW },
        { engine: 'opencode' as const, effectiveEnabled: false, status: 'skipped' as const, updatedAt: NOW },
        { engine: 'agy' as const, effectiveEnabled: false, status: 'skipped' as const, updatedAt: NOW },
      ],
    })),
    getUsage: vi.fn(async () => options.usageReport ?? DEFAULT_USAGE),
  }
  return fake
}

function renderView(
  api: FakeApi,
  options: { canWrite?: boolean; onOpenLoginTerminal?: ReturnType<typeof vi.fn> } = {},
): {
  onToast: ReturnType<typeof vi.fn>
  unmount: () => void
} {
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
  await screen.findByRole('heading', { name: /magpie|Provider/ })
}

describe('AgentConfigView', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('作用域切换：单独设置写字段补丁，圆点可恢复为全局值', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Skills/ }))
    fireEvent.click(screen.getByRole('button', { name: '范围' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /alpha/ }))
    expect(await screen.findByText('沿用全局')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }))

    const name = screen.getByLabelText('名称') as HTMLInputElement
    expect(name.value).toBe('commit-zh')
    expect(name.disabled).toBe(false)
    fireEvent.change(name, { target: { value: 'commit-zh2' } })
    expect(screen.getByText('有 1 处未保存的更改（切换条目或范围不会丢失）')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '恢复为全局值' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '恢复为全局值' }))
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('commit-zh')

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.deviceOverrides['d-1']?.['skill:commit-zh']?.mode).toBe('custom')
  })

  it('兼容卡：Claude MCP 工作目录部分生效、SSE 不可用；Subagents 已按插件独立设计', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    // 左侧导航不再出现独立 Subagents，统一收归在 Agents 下
    expect(screen.queryByRole('button', { name: /^Subagents/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^MCP 服务/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^fs/ }))
    expect(screen.getByRole('button', { name: /Claude.*部分生效/ })).toBeInTheDocument()
    expect(
      screen.getByText(/Claude 不支持单独的工作目录，Claude 对话里会忽略这一项/),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^wolai/ }))
    const codexSse = screen.getByRole('button', { name: /Codex.*不可用/ })
    expect(codexSse).toBeDisabled()
  })

  it('密钥只显示状态，不回显原文；未设置时提示需要填写', async () => {
    const first = makeFakeApi(makeConfig())
    const firstRender = renderView(first)
    await waitForView()
    expect(screen.getByText(/已配置/)).toBeInTheDocument()
    expect(screen.queryByDisplayValue('super-secret')).toBeNull()
    expect(screen.getByRole('button', { name: '替换' })).toBeInTheDocument()
    firstRender.unmount()

    const second = makeFakeApi(makeConfig(), { secrets: {} })
    renderView(second)
    await waitForView()
    expect(screen.getByText('需要填写')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '填写' })).toBeInTheDocument()
  })

  it('导入向导四步：读取、勾选、密钥、导入', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /从设备导入/ }))
    const dialog = await screen.findByRole('dialog', { name: '导入现有配置' })
    for (const label of ['选择设备', '选择内容', '补填密钥', '确认导入']) {
      expect(within(dialog).getByText(new RegExp(label))).toBeInTheDocument()
    }
    fireEvent.click(within(dialog).getByRole('button', { name: '读取配置' }))
    expect(await within(dialog).findByText(/全局指令 ·/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '下一步' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: '下一步' }))
    expect(await within(dialog).findByText('作为全局配置（推荐）')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: /导入/ }))
    await waitFor(() => expect(api.calls.apply).toBe(1))
    expect(api.calls.scan).toBe(1)
  })

  it('保存遇到 409 时提示并在别处修改后重新载入', async () => {
    const api = makeFakeApi(makeConfig(), {
      putError: new ApiError(409, 'CONFLICT', 'rev mismatch'),
    })
    const { onToast } = renderView(api)
    await waitForView()

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'magpie2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    await waitFor(() => expect(api.calls.get).toBe(2))
    expect(onToast).toHaveBeenCalledWith('配置已在别处修改，已重新载入，请核对后再保存。')
  })

  it('插件化运行态总览支持按插件/按设备双视角、错误日志抽屉与按设备触发原生自更新', async () => {
    const api = makeFakeApi(makeConfig())
    const { onToast } = renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))

    // 默认「按插件」视角：含失败设备的 OpenCode 自动展开，展示失败摘要并可打开全宽日志抽屉
    expect(await screen.findByText('安装失败')).toBeInTheDocument()
    expect(screen.getByText('网络超时，已中止')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看原因' }))
    expect(screen.getByRole('button', { name: '复制错误' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '收起' }))

    // 展开 Claude 插件卡片：设备版本低于目标版本时显示「同步」按钮，点击调用 ensureDeviceEngine
    fireEvent.click(screen.getByRole('button', { name: /Claude.*目标 v/ }))
    expect(await screen.findByText(/已安装 · v/)).toBeInTheDocument()
    const syncClaudeBtn = screen.getByRole('button', { name: '同步 alpha 上的 Claude' })
    fireEvent.click(syncClaudeBtn)
    await waitFor(() => expect(api.ensureDeviceEngine).toHaveBeenCalledWith('d-1', 'claude'))
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining('已向 alpha 下发 Claude'))

    // 切换到「按设备」视角，可查看各设备下的插件明细与安装策略
    const groupSwitch = screen.getByRole('group', { name: '运行状态分组视角' })
    fireEvent.click(within(groupSwitch).getByRole('button', { name: /按设备/ }))
    expect(await screen.findByRole('button', { name: /alpha.*linux/i })).toBeInTheDocument()
    expect(screen.getAllByText(/未安装 \(\d+\)：/).length).toBeGreaterThan(0)

    // 筛选「仅看异常」仅保留失败项
    const filterGroup = screen.getByRole('group', { name: '状态筛选' })
    fireEvent.click(within(filterGroup).getByRole('button', { name: /仅看异常/ }))
    expect(screen.getByText('网络超时，已中止')).toBeInTheDocument()
  })

  it('按插件卡片展示目标版本，支持全部同步、未安装设备一键安装及单设备版本同步', async () => {
    const api = makeFakeApi(makeConfig())
    const devices = makeDevices()
    devices[0] = {
      ...devices[0]!,
      engines: { ...devices[0]!.engines!, agy: { status: 'ready', activeVersion: '1.5.14' } },
    }
    devices.push(
      makeDevice({
        deviceId: 'd-3',
        hostname: 'gamma',
        status: 'online',
        engines: {
          claude: { status: 'ready', activeVersion: '2.1.330' },
          codex: { status: 'ready', activeVersion: '0.162.1' },
          opencode: { status: 'ready', activeVersion: '2.2.1' },
        },
      }),
    )
    const onToast = vi.fn()
    render(
      <AgentConfigView
        api={api}
        devices={devices}
        connection={null}
        connectionPhase="open"
        canWrite
        onToast={onToast}
        onDirtyChange={() => undefined}
      />,
    )
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))

    // 插件卡片头部汇总版本与目标锁版本
    expect(await screen.findByText('v1.5.14 · 1/2 在线已装')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '全部同步 Antigravity' }))
    await waitFor(() => expect(api.updateSystemEngineAll).toHaveBeenCalledWith({ engine: 'agy' }))
    expect(onToast).toHaveBeenCalledWith('已向 1 台在线设备下发 Antigravity 安装/同步')

    // 展开 Antigravity 插件卡片：已安装旧版设备显示「同步」，未安装设备展开后可直接点击「安装」
    fireEvent.click(screen.getByRole('button', { name: /Antigravity.*目标 v/ }))
    const agyCard = screen
      .getByRole('button', { name: /Antigravity.*目标 v/ })
      .closest('.rt-card') as HTMLElement
    expect(within(agyCard).getByText('已安装 · v1.5.14')).toBeInTheDocument()
    expect(within(agyCard).getByText(/未安装 \(1 台\)：/)).toBeInTheDocument()

    fireEvent.click(within(agyCard).getByRole('button', { name: '展开明细' }))
    const rows = within(agyCard).getAllByRole('row')
    const gammaRow = rows.find(row => row.textContent?.includes('gamma'))!
    expect(gammaRow).toHaveTextContent('未安装')
    const installAgyBtn = within(gammaRow).getByRole('button', { name: '安装 gamma 上的 Antigravity' })
    fireEvent.click(installAgyBtn)
    await waitFor(() => expect(api.ensureDeviceEngine).toHaveBeenCalledWith('d-3', 'agy'))

    fireEvent.click(
      within(agyCard).getByRole('button', { name: '同步 alpha 上的 Antigravity' }),
    )
    await waitFor(() => expect(api.ensureDeviceEngine).toHaveBeenCalledWith('d-1', 'agy'))

    // 触发非 Antigravity 引擎同步同样走 ensureDeviceEngine
    fireEvent.click(screen.getByRole('button', { name: /Claude.*目标 v/ }))
    const claudeCard = screen
      .getByRole('button', { name: /Claude.*目标 v/ })
      .closest('.rt-card') as HTMLElement
    fireEvent.click(
      within(claudeCard).getByRole('button', { name: '同步 alpha 上的 Claude' }),
    )
    await waitFor(() => expect(api.ensureDeviceEngine).toHaveBeenCalledWith('d-1', 'claude'))
  })

  it('未安装引擎展示一键安装入口，安装/状态错误可展开查看原因', async () => {
    const api = makeFakeApi(makeConfig())
    const devices = makeDevices().map(device =>
      device.deviceId === 'd-1'
        ? {
            ...device,
            engines: {
              claude: { status: 'missing' as const },
              codex: { status: 'ready' as const, activeVersion: '0.162.1' },
              opencode: {
                status: 'missing' as const,
                error: 'download failed with HTTP 503',
              },
              agy: { status: 'missing' as const },
            },
          }
        : device,
    )
    render(
      <AgentConfigView
        api={api}
        devices={devices}
        connection={null}
        connectionPhase="open"
        canWrite
        onToast={() => undefined}
        onDirtyChange={() => undefined}
      />,
    )
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))

    // OpenCode 存在错误，自动展开并在全宽错误抽屉展示错误日志，同时可直接点击「安装」
    const opencodeCard = (
      await screen.findByRole('button', { name: /OpenCode.*目标 v/ })
    ).closest('.rt-card') as HTMLElement
    expect(
      within(opencodeCard).getByRole('button', { name: '安装 alpha 上的 OpenCode' }),
    ).toBeInTheDocument()
    fireEvent.click(within(opencodeCard).getByRole('button', { name: '查看原因' }))
    expect(within(opencodeCard).getByRole('button', { name: '复制错误' })).toBeInTheDocument()
    expect(within(opencodeCard).getAllByText('download failed with HTTP 503').length).toBeGreaterThan(0)

    // 切换到「按设备」并展开未安装项，验证 Claude / Antigravity 均提供「安装」按钮
    const groupSwitch = screen.getByRole('group', { name: '运行状态分组视角' })
    fireEvent.click(within(groupSwitch).getByRole('button', { name: /按设备/ }))
    fireEvent.click(await screen.findByRole('button', { name: /alpha.*linux/i }))
    const alphaCard = screen
      .getByRole('button', { name: /alpha.*linux/i })
      .closest('.rt-card') as HTMLElement
    fireEvent.click(within(alphaCard).getByRole('button', { name: '展开明细' }))
    expect(
      within(alphaCard).getByRole('button', { name: '安装 alpha 上的 Claude' }),
    ).toBeInTheDocument()
    expect(
      within(alphaCard).getByRole('button', { name: '安装 alpha 上的 Antigravity' }),
    ).toBeInTheDocument()
  })

  it('Antigravity 插件全局开关与设备覆盖随保存写入 systemEngines，且支持 Subagents 标签页', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    const pluginList = await screen.findByRole('complementary', { name: 'Agent 插件列表' })
    fireEvent.click(within(pluginList).getByRole('button', { name: /Antigravity/ }))

    // Antigravity 已拉齐为一等公民插件，支持独立 Subagents 标签页
    expect(screen.getByRole('tab', { name: /Subagents/ })).toBeInTheDocument()

    const global = await screen.findByRole('group', { name: 'Antigravity 启用状态' })
    expect(within(global).getByRole('button', { name: '启用' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(global).getByRole('button', { name: '停用' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.systemEngines).toEqual({ agy: { enabled: false } })

    fireEvent.click(screen.getByRole('button', { name: '范围' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /alpha/ }))
    const device = await screen.findByRole('group', { name: 'Antigravity 在 alpha 上' })
    expect(within(device).getByRole('button', { name: '跟随全局（停用）' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    fireEvent.click(within(device).getByRole('button', { name: '启用' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(2))
    expect(api.lastPut?.systemEngines).toEqual({
      agy: { enabled: false, devices: { 'd-1': { enabled: true } } },
    })

    fireEvent.click(within(device).getByRole('button', { name: '跟随全局（停用）' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(3))
    expect(api.lastPut?.systemEngines).toEqual({ agy: { enabled: false } })
  })

  it('读到的 systemEngines 在修改别处后原样保存', async () => {
    const stored = { agy: { enabled: true, devices: { 'd-2': { enabled: false } } } }
    const api = makeFakeApi(makeConfig({ systemEngines: stored }))
    renderView(api)
    await waitForView()
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'magpie2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.systemEngines).toEqual(stored)
  })

  it('MCP 条目中 Antigravity 具备独立引擎开关；SSE 时在兼容卡提示不可用并禁用开关', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^MCP 服务/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^wolai/ }))
    const engineGroup = screen.getByRole('group', { name: '在这些引擎中使用' })
    const agySseBtn = within(engineGroup).getByRole('button', { name: /Antigravity/ })
    expect(agySseBtn).toBeDisabled()
    expect(screen.getByText(/Antigravity 不支持旧式 SSE 连接/)).toBeInTheDocument()

    // 切到 stdio MCP（fs），Antigravity 开关可点击独立切换
    fireEvent.click(screen.getByRole('button', { name: /^fs/ }))
    const agyStdioBtn = within(screen.getByRole('group', { name: '在这些引擎中使用' })).getByRole(
      'button',
      { name: /Antigravity/ },
    )
    expect(agyStdioBtn).not.toBeDisabled()
    fireEvent.click(agyStdioBtn)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.mcp.find(item => item.id === 'fs')?.engines.agy).toEqual({ enabled: false })
  })

  it('只读时隐藏保存条与新建入口', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api, { canWrite: false })
    await waitForView()
    expect(screen.getByText('你当前只能查看，修改需要管理员登录。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(screen.getByLabelText('名称')).toBeDisabled()
  })

  it('v2 Provider 新增、模型单价编辑与指定 providerId 连通测试', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: '新增 Provider' }))
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'anthropic-direct' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://api.anthropic.com' } })
    fireEvent.click(screen.getByRole('button', { name: /为 Claude 添加模型/ }))
    fireEvent.change(screen.getByLabelText('Claude 模型 ID 1'), { target: { value: 'claude-sonnet-4-6' } })
    fireEvent.change(screen.getByLabelText('Claude 输入 $/1M 1'), { target: { value: '3' } })
    fireEvent.change(screen.getByLabelText('Claude 输出 $/1M 1'), { target: { value: '15' } })

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    const savedProviders = api.lastPut?.providers ?? []
    expect(savedProviders.map(p => p.name)).toEqual(['magpie', 'anthropic-direct'])
    expect(savedProviders[1]?.models?.claude?.[0]?.pricing).toEqual({
      inputPer1M: 3,
      outputPer1M: 15,
    })

    // 切回 magpie 测试连通性，传出对应 providerId
    fireEvent.click(screen.getByRole('button', { name: /magpie/ }))
    fireEvent.click(screen.getByRole('button', { name: '测试连通性' }))
    await waitFor(() => expect(api.testAgentConfigModel).toHaveBeenCalledWith({ providerId: 'magpie' }))
  })

  it('v2 引擎鉴权切换、全引擎统一系统自更新与设备官方订阅探测/网页登录（含 Codex）', async () => {
    const onOpenLoginTerminal = vi.fn(async () => undefined)
    const openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window)
    try {
      const api = makeFakeApi(makeConfig())
      renderView(api, { onOpenLoginTerminal })
      await waitForView()

      fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))

      // 1. 总览中全部四个引擎均支持一键同步全部在线设备
      fireEvent.click(await screen.findByRole('button', { name: '全部同步 Claude' }))
      await waitFor(() =>
        expect(api.updateSystemEngineAll).toHaveBeenCalledWith({ engine: 'claude' }),
      )

      // 2. 切到 Codex 插件详情切换官方订阅登录并保存
      const pluginList = screen.getByRole('complementary', { name: 'Agent 插件列表' })
      fireEvent.click(within(pluginList).getByRole('button', { name: /Codex/ }))
      const codexMode = await screen.findByRole('group', { name: 'Codex 鉴权方式' })
      fireEvent.click(within(codexMode).getByRole('button', { name: '官方订阅登录' }))
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
      await waitFor(() => expect(api.calls.put).toBe(1))
      expect(api.lastPut?.engineAuth?.codex?.mode).toBe('subscription')

      // 3. 切到「设备状态」探测登录态并点开未登录 Codex 的「网页登录」弹窗
      fireEvent.click(screen.getByRole('tab', { name: '设备状态' }))
      fireEvent.click(await screen.findByRole('button', { name: '刷新登录态' }))
      await waitFor(() => expect(api.probeDeviceEngineAuth).toHaveBeenCalledWith('d-1'))
      fireEvent.click(await screen.findByRole('button', { name: '网页登录' }))

      const dialog = await screen.findByRole('dialog', { name: 'Codex 网页登录' })
      await waitFor(() =>
        expect(api.startDeviceEngineLogin).toHaveBeenCalledWith('d-1', 'codex', { method: 'device' }),
      )
      expect(within(dialog).getByText('55RE-U8ULF')).toBeInTheDocument()

      // 点击「复制验证码并打开登录网页」直接弹出官方授权页
      fireEvent.click(within(dialog).getByRole('button', { name: '复制验证码并打开登录网页' }))
      expect(openSpy).toHaveBeenCalledWith(
        'https://auth.openai.com/codex/device',
        '_blank',
        'noopener,noreferrer',
      )

      // 仍保留「改用终端登录」兜底入口
      fireEvent.click(within(dialog).getByRole('button', { name: '改用终端登录' }))
      await waitFor(() =>
        expect(onOpenLoginTerminal).toHaveBeenCalledWith('d-1', 'codex', 'codex login'),
      )
    } finally {
      openSpy.mockRestore()
    }
  })

  it('v2 引擎默认模型走下拉选择：展示 Provider 目录、空目录提示跳转、切换官方订阅预设并可清空', async () => {
    const cfg = makeConfig({
      model: {
        name: 'magpie',
        baseUrl: 'http://10.0.0.1:3425',
        keySecret: { secretId: 'model.key' },
        defaultModels: { claude: 'group/main', codex: 'group/main', opencode: 'group/main' },
        models: {
          claude: [
            { id: 'group/main', label: '主力模型' },
            { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
          ],
        },
      },
    })
    const api = makeFakeApi(cfg)
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    const pluginList = await screen.findByRole('complementary', { name: 'Agent 插件列表' })

    // 选 Claude 插件：默认模型应为 <select>（combobox）且包含 Provider 目录项
    fireEvent.click(within(pluginList).getByRole('button', { name: /Claude/ }))
    const claudeSelect = (await screen.findByRole('combobox', {
      name: 'Claude 默认模型',
    })) as HTMLSelectElement
    expect(claudeSelect.tagName).toBe('SELECT')
    expect(claudeSelect.value).toBe('group/main')
    const claudeOptionLabels = Array.from(claudeSelect.options).map(o => o.textContent)
    expect(claudeOptionLabels).toContain('未指定（跟随后端默认）')
    expect(claudeOptionLabels).toContain('主力模型 (group/main)')
    expect(claudeOptionLabels).toContain('Claude Sonnet 4.6 (claude-sonnet-4-6)')

    fireEvent.change(claudeSelect, { target: { value: 'claude-sonnet-4-6' } })
    expect(claudeSelect.value).toBe('claude-sonnet-4-6')
    fireEvent.change(claudeSelect, { target: { value: '' } })
    expect(claudeSelect.value).toBe('')

    // 切 Codex 插件：无目录但保留原值 group/main，并显示「去 Provider 添加」跳转入口
    fireEvent.click(within(pluginList).getByRole('button', { name: /Codex/ }))
    const codexSelect = (await screen.findByRole('combobox', {
      name: 'Codex 默认模型',
    })) as HTMLSelectElement
    expect(codexSelect.value).toBe('group/main')
    expect(screen.getByText(/当前 Provider 暂未配置该引擎的模型目录/)).toBeInTheDocument()

    // 切换 Codex 为官方订阅登录，下拉列表切换为 Codex 官方订阅预设
    const codexMode = screen.getByRole('group', { name: 'Codex 鉴权方式' })
    fireEvent.click(within(codexMode).getByRole('button', { name: '官方订阅登录' }))
    expect(codexSelect.value).toBe('')
    const subOptionValues = Array.from(codexSelect.options).map(o => o.value)
    expect(subOptionValues).toContain('gpt-5.4')
    expect(subOptionValues).toContain('gpt-5.3-codex')
    fireEvent.change(codexSelect, { target: { value: 'gpt-5.4' } })
    expect(codexSelect.value).toBe('gpt-5.4')

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.engineAuth?.claude).toEqual({ mode: 'provider', providerId: 'magpie' })
    expect(api.lastPut?.engineAuth?.codex).toEqual({ mode: 'subscription', defaultModel: 'gpt-5.4' })

    // 切到 OpenCode 空目录插件并点「去 Provider 添加」跳回 Provider 页
    fireEvent.click(within(pluginList).getByRole('button', { name: /OpenCode/ }))
    fireEvent.click(await screen.findByRole('button', { name: '去 Provider 添加' }))
    expect(await screen.findByLabelText('Base URL')).toBeInTheDocument()
  })

  it('v2 用量与费用面板展示双栏账单、设备→项目树及筛选条件', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^用量与费用/ }))
    expect((await screen.findAllByText('1.70M')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('$8.40').length).toBeGreaterThan(0)
    expect(screen.getAllByText('$5.25').length).toBeGreaterThan(0)
    expect(screen.getByText('starhive')).toBeInTheDocument()
    expect(screen.getByText('其他目录')).toBeInTheDocument()
    expect(screen.getByText('自定义单价')).toBeInTheDocument()

    // 折叠 alpha 设备下的项目
    fireEvent.click(screen.getByRole('button', { name: /alpha/ }))
    expect(screen.queryByText('/work/starhive')).toBeNull()

    // 切换时间范围、设备、通道筛选
    fireEvent.click(screen.getByRole('button', { name: '近 30 天' }))
    fireEvent.change(screen.getByLabelText('全部通道'), { target: { value: 'subscription' } })
    await waitFor(() =>
      expect(api.getUsage).toHaveBeenCalledWith({ range: '30d', authMode: 'subscription' }),
    )
  })

  it('ProvidersPanel 点「同步模型」直接展示模型与支持协议，可勾选协议与展开编辑保存', async () => {
    let current = makeConfig()
    const syncedModels = [
      {
        id: 'group/main',
        label: 'main',
        contextWindow: 1000000,
        thinking: true,
        efforts: ['high'],
        pricing: { inputPer1M: 4, outputPer1M: 20 },
      },
      {
        id: 'vm2apicc/claude-fable-5-2',
        label: 'Claude Fable 5.2',
        contextWindow: 1000000,
        protocols: ['anthropic-messages' as const],
        pricing: { inputPer1M: 8, outputPer1M: 40 },
      },
      {
        id: 'deepseek/deepseek-flash',
        label: 'DeepSeek-V4.1-Flash',
        protocols: ['anthropic-messages' as const, 'openai-responses' as const],
        pricing: { inputPer1M: 0.15, outputPer1M: 0.6 },
      },
    ]
    const api = makeFakeApi(current)
    api.getAgentConfig = vi.fn(async () => ({
      config: JSON.parse(JSON.stringify(current)) as AgentConfig,
      secrets: { 'model.key': { set: true, updatedAt: NOW } },
      devices: {},
    }))
    api.syncAgentConfigProviderModels = vi.fn(async () => {
      current = {
        ...current,
        rev: current.rev + 1,
        providers: [
          {
            id: 'magpie',
            name: 'magpie',
            baseUrl: current.model.baseUrl,
            keySecret: current.model.keySecret,
            protocols: ['anthropic-messages', 'openai-responses', 'openai-chat'],
            models: { claude: syncedModels, codex: syncedModels, opencode: syncedModels },
          },
        ],
      }
      return {
        rev: current.rev,
        updatedAt: NOW,
        changed: true,
        results: [{ providerId: 'magpie', ok: true, count: 3, models: syncedModels }],
      }
    })

    const { onToast } = renderView(api)
    await waitForView()

    // 直接展示「支持协议」区域与对应端点 URL
    const protoGroup = screen.getByRole('group', { name: '支持协议' })
    expect(within(protoGroup).getByText('Anthropic Messages')).toBeInTheDocument()
    expect(within(protoGroup).getByText('http://10.0.0.1:3425/v1/messages')).toBeInTheDocument()
    expect(within(protoGroup).getByText('http://10.0.0.1:3425/v1/responses')).toBeInTheDocument()
    expect(within(protoGroup).getByText('http://10.0.0.1:3425/v1/chat/completions')).toBeInTheDocument()

    // 点「同步模型」后直接在摘要列表展示模型名、ID、协议标签与单价
    fireEvent.click(screen.getAllByRole('button', { name: '同步模型' })[0]!)
    await waitFor(() =>
      expect(api.syncAgentConfigProviderModels).toHaveBeenCalledWith({
        providerId: 'magpie',
        persist: true,
      }),
    )
    expect(await screen.findByText('DeepSeek-V4.1-Flash')).toBeInTheDocument()
    expect(screen.getByText('deepseek/deepseek-flash')).toBeInTheDocument()
    expect(screen.getByText('$0.15 / $0.6')).toBeInTheDocument()
    expect(screen.getAllByText('Messages').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Responses').length).toBeGreaterThan(0)
    expect(screen.getAllByText('全协议').length).toBeGreaterThan(0)
    expect(onToast).toHaveBeenCalledWith('已从接口同步 3 个模型')

    // 点「编辑」可展开表单修改，取消勾选 OpenAI Chat 并保存
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!)
    expect(screen.getByLabelText('Claude 模型 ID 1')).toHaveValue('group/main')
    fireEvent.click(within(protoGroup).getByLabelText('OpenAI Chat'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.providers?.[0]?.protocols).toEqual([
      'anthropic-messages',
      'openai-responses',
    ])
  })

  it('EnginesPanel 点「同步 Provider 模型」后三个引擎的默认模型下拉立即出现同步模型并可保存', async () => {
    const cfg = makeConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'http://10.0.0.1:3425',
          keySecret: { secretId: 'model.key' },
        },
      ],
    })
    let stored = cfg
    const syncedModels = [
      { id: 'group/main', label: 'main' },
      { id: 'zhipu/glm-5.4', label: 'GLM-5.4' },
    ]
    const api = makeFakeApi(cfg)
    api.getAgentConfig = vi.fn(async () => ({
      config: JSON.parse(JSON.stringify(stored)) as AgentConfig,
      secrets: { 'model.key': { set: true, updatedAt: NOW } },
      devices: {},
    }))
    api.syncAgentConfigProviderModels = vi.fn(async () => {
      stored = {
        ...stored,
        rev: stored.rev + 1,
        providers: [
          {
            ...stored.providers![0]!,
            models: { claude: syncedModels, codex: syncedModels, opencode: syncedModels },
          },
        ],
      }
      return {
        rev: stored.rev,
        updatedAt: NOW,
        changed: true,
        results: [{ providerId: 'magpie', ok: true, count: 2, models: syncedModels }],
      }
    })

    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    const pluginList = await screen.findByRole('complementary', { name: 'Agent 插件列表' })
    fireEvent.click(within(pluginList).getByRole('button', { name: /Codex/ }))
    fireEvent.click(await screen.findByRole('button', { name: '同步 Provider 模型' }))
    await waitFor(() => expect(api.syncAgentConfigProviderModels).toHaveBeenCalledWith({ persist: true }))

    const codexSelect = (await screen.findByRole('combobox', {
      name: 'Codex 默认模型',
    })) as HTMLSelectElement
    await waitFor(() => {
      expect(Array.from(codexSelect.options).map(o => o.value)).toContain('zhipu/glm-5.4')
    })

    fireEvent.change(codexSelect, { target: { value: 'zhipu/glm-5.4' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.engineAuth?.codex?.defaultModel).toBe('zhipu/glm-5.4')
  })

  it('各插件独立 Subagents 面板：OpenCode 加载目录模型，Codex 仅展示 TOML 字段，Claude 展示工具限制', async () => {
    const api = makeFakeApi(
      makeConfig({
        providers: [
          {
            id: 'magpie',
            name: 'magpie',
            baseUrl: 'https://magpie.example',
            keySecret: { secretId: 'magpie-key' },
            models: {
              opencode: [
                { id: 'group/explorer', label: 'explorer' },
                { id: 'group/fixer', label: 'fixer' },
              ],
            },
          },
        ],
        agents: [
          {
            id: 'explorer',
            name: 'explorer',
            description: '探索代理',
            prompt: 'read only',
            model: 'group/explorer',
            modelByEngine: { opencode: 'custom/special-model' },
            tools: ['read'],
            engines: {
              claude: { enabled: true },
              codex: { enabled: true },
              opencode: { enabled: true },
            },
          },
        ],
      }),
    )
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    const pluginList = await screen.findByRole('complementary', { name: 'Agent 插件列表' })

    // OpenCode Subagents
    fireEvent.click(within(pluginList).getByRole('button', { name: /OpenCode/ }))
    fireEvent.click(await screen.findByRole('tab', { name: /Subagents/ }))
    const ocSelect = (await screen.findByRole('combobox', {
      name: 'OpenCode Subagent 模型',
    })) as HTMLSelectElement
    expect(ocSelect.value).toBe('custom/special-model')
    expect(Array.from(ocSelect.options).map(o => o.value)).toContain('group/fixer')

    // Codex Subagents（不出现工具权限限制）
    fireEvent.click(within(pluginList).getByRole('button', { name: /Codex/ }))
    fireEvent.click(await screen.findByRole('tab', { name: /Subagents/ }))
    expect(await screen.findByText(/Codex 专属 Subagents/)).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: '工具与权限' })).toBeNull()

    // Claude Subagents（包含工具权限限制）
    fireEvent.click(within(pluginList).getByRole('button', { name: /Claude/ }))
    fireEvent.click(await screen.findByRole('tab', { name: /Subagents/ }))
    expect(await screen.findByRole('group', { name: '工具与权限' })).toBeInTheDocument()
  })

  it('v4 新能力：内置 Skills 支持全局/按插件启停，统一 AGENTS.md 支持 Antigravity 追加与实时预览，版本支持自动热更新下发', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    // 1. Agents 总览开启全局自动热更新并触发立即热更新
    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    const autoGroup = await screen.findByRole('group', { name: '全局默认自动热更新' })
    fireEvent.click(within(autoGroup).getByRole('button', { name: '开启' }))
    fireEvent.click(screen.getByRole('button', { name: '立即检查并热更新' }))
    await waitFor(() => expect(api.runEngineAutoUpdate).toHaveBeenCalledWith({}))

    // 2. Skills 面板内置 starhive-plan 支持按插件停用（如停用 Antigravity）
    fireEvent.click(screen.getByRole('button', { name: /^Skills/ }))
    const builtinBtn = await screen.findByRole('button', { name: /starhive-plan/ })
    expect(within(builtinBtn).getByText('系统内置')).toBeInTheDocument()
    fireEvent.click(builtinBtn)
    expect(await screen.findByText('各 Agent 插件投递与启停')).toBeInTheDocument()
    const agySkillToggle = screen.getByRole('group', {
      name: 'starhive-plan 在 Antigravity 的开关',
    })
    fireEvent.click(within(agySkillToggle).getByRole('button', { name: '停用' }))

    // 3. 统一 AGENTS.md 支持 Antigravity 追加，且预览实时反映内置 Skill 停用结果
    fireEvent.click(screen.getByRole('button', { name: /^统一 AGENTS\.md/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Antigravity 追加/ }))
    const editor = await screen.findByLabelText('markdown')
    fireEvent.change(editor, { target: { value: 'Agy 专属指令内容' } })
    const previewText = document.querySelector('.preview-box')?.textContent ?? ''
    expect(previewText).toContain('Agy 专属指令内容')
    expect(previewText).not.toContain('starhive-plan')
    expect(previewText).not.toContain('starhive-cross-task')
    expect(previewText).toContain('starhive-task-delivery')

    // 4. 保存后核对 v4 配置字段完整落盘
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.engineAutoUpdate?.enabled).toBe(true)
    expect(api.lastPut?.builtinSkills?.['starhive-plan']?.engines?.agy?.enabled).toBe(false)
    expect(api.lastPut?.instructions.byEngine?.agy?.append).toBe('Agy 专属指令内容')
  })

  it('Skills 面板置顶展示只读系统内置 starhive-plan，不显示删除且支持预览正文', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Skills/ }))
    const builtinBtn = await screen.findByRole('button', { name: /starhive-plan/ })
    expect(within(builtinBtn).getByText('系统内置')).toBeInTheDocument()
    const slimmingBtn = await screen.findByRole('button', { name: /starhive-prompt-slimming/ })
    expect(within(slimmingBtn).getByText('系统内置')).toBeInTheDocument()

    fireEvent.click(builtinBtn)
    expect(await screen.findByText('Starhive 全局内置 Skill（只读）')).toBeInTheDocument()
    expect(screen.getByLabelText('名称')).toBeDisabled()
    expect(screen.queryByRole('button', { name: /删除/ })).not.toBeInTheDocument()

    fireEvent.click(slimmingBtn)
    expect(await screen.findByDisplayValue('starhive-prompt-slimming')).toBeDisabled()
    expect(document.querySelector('.preview-box')?.textContent ?? '').toContain('按需静默挂载')
    expect(await screen.findByRole('button', { name: /starhive-tailnet-ops/ })).toBeInTheDocument()
  })

  it('Antigravity 排在第一位，且可在按设备运行状态表格中一键开关每台机器启用的 Agent', async () => {
    const api = makeFakeApi(makeConfig())
    const devices = [
      makeDevice({
        deviceId: 'd-1',
        hostname: 'alpha',
        status: 'online',
        engines: {
          claude: { status: 'ready', activeVersion: '2.1.330' },
          codex: { status: 'ready', activeVersion: '0.172.0' },
          opencode: { status: 'ready', activeVersion: '2.4.2' },
          agy: { status: 'ready', activeVersion: '1.5.18' },
        },
      }),
    ]
    render(
      <AgentConfigView
        api={api}
        devices={devices}
        connection={null}
        connectionPhase="open"
        canWrite
        onToast={() => undefined}
        onDirtyChange={() => undefined}
      />,
    )
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))

    // 插件列表顺序：Antigravity 排在第一，Claude 仍保留
    const pluginList = await screen.findByRole('complementary', { name: 'Agent 插件列表' })
    const pluginNames = Array.from(pluginList.querySelectorAll('.it .n'))
      .map(el => el.textContent?.trim())
      .filter(name => name !== '全部 Agent 与运行状态')
    expect(pluginNames).toEqual([
      'Antigravity',
      'Claude',
      'Codex',
      'OpenCode',
      'DeepSeek Harness',
      'OmO Native',
    ])

    // 切到「按设备」并展开 alpha，单独停用 Claude 与 Antigravity
    const groupSwitch = screen.getByRole('group', { name: '运行状态分组视角' })
    fireEvent.click(within(groupSwitch).getByRole('button', { name: /按设备/ }))
    fireEvent.click(await screen.findByRole('button', { name: /alpha.*linux/i }))

    const claudeSwitch = screen.getByRole('switch', { name: '在 alpha 上启用 Claude' })
    const agySwitch = screen.getByRole('switch', { name: '在 alpha 上启用 Antigravity' })
    expect(claudeSwitch).toHaveAttribute('aria-checked', 'true')
    expect(agySwitch).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(claudeSwitch)
    fireEvent.click(agySwitch)
    expect(claudeSwitch).toHaveAttribute('aria-checked', 'false')
    expect(agySwitch).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.deviceOverrides['d-1']?.['engineAuth:claude']).toEqual({ mode: 'off' })
    expect(api.lastPut?.systemEngines?.agy).toEqual({
      enabled: true,
      devices: { 'd-1': { enabled: false } },
    })
  })

  it('Skills 面板支持管理 Git 仓库源、一键同步，并展示仓库托管 Skill 来源标记与只读提示', async () => {
    const cfg = makeConfig()
    cfg.skillSources = [
      {
        id: 'ops-repo',
        name: 'Team Skills',
        url: 'git@git.example.com:team/skills.git',
        ref: 'main',
        subdir: 'skills',
        auth: { type: 'ssh' },
        defaultEngines: {
          claude: { enabled: true },
          codex: { enabled: true },
          opencode: { enabled: true },
          agy: { enabled: true },
        },
        lastSync: {
          commit: 'abcdef1234567890abcdef1234567890abcdef12',
          syncedAt: NOW,
          skillIds: ['repo-ops-repo-diag'],
        },
      },
    ]
    cfg.skills.push({
      id: 'repo-ops-repo-diag',
      name: 'cluster-diag',
      description: 'Cluster diagnostic helper',
      body: '# Diag\n',
      files: [],
      engines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
        agy: { enabled: true },
      },
      source: {
        sourceId: 'ops-repo',
        relDir: 'cluster-diag',
        commit: 'abcdef1234567890abcdef1234567890abcdef12',
      },
    })

    const api = makeFakeApi(cfg)
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Skills/ }))

    // 1. 仓库托管 Skill 显示「仓库托管」标记，正文只读但允许调整引擎开关
    const managedBtn = await screen.findByRole('button', { name: /cluster-diag/ })
    expect(within(managedBtn).getByText('仓库托管')).toBeInTheDocument()
    fireEvent.click(managedBtn)
    expect(await screen.findByText('由 Git 仓库源「Team Skills」托管')).toBeInTheDocument()
    expect(screen.getByLabelText('名称')).toBeDisabled()

    // 2. 点击「Git 仓库源」查看源配置并触发「立即同步」
    const sourcesBtn = screen.getByRole('button', { name: /Git 仓库源/ })
    fireEvent.click(sourcesBtn)
    expect(await screen.findByDisplayValue('git@git.example.com:team/skills.git')).toBeInTheDocument()
    const syncBtn = screen.getByRole('button', { name: /立即同步/ })
    fireEvent.click(syncBtn)
    await waitFor(() => expect(api.syncAgentConfigSkillSource).toHaveBeenCalledWith('ops-repo'))
  })

  it('Provider 代理模式（自动 / 直连 / 走代理 + 自定义代理地址）保存与分协议连通测试明细展示', async () => {
    const api = makeFakeApi(makeConfig())
    api.testAgentConfigModel = vi.fn(async () => ({
      ok: false,
      kind: 'network' as const,
      message: 'OpenAI Responses (Codex) (codex/gpt-6.2-sol): HTTP 503',
      latencyMs: 140,
      checks: [
        { protocol: 'anthropic-messages' as const, model: 'group/main', ok: true, status: 200, latencyMs: 65 },
        {
          protocol: 'openai-responses' as const,
          model: 'codex/gpt-6.2-sol',
          ok: false,
          status: 503,
          latencyMs: 140,
          kind: 'network' as const,
          message: 'HTTP 503: Service Unavailable',
        },
      ],
    }))

    renderView(api)
    await waitForView()

    // 切换 Provider 代理模式为「走代理」并填写专用代理地址
    fireEvent.click(screen.getByRole('button', { name: '走代理' }))
    const proxyInput = screen.getByLabelText('专用代理地址（可选）')
    fireEvent.change(proxyInput, { target: { value: 'http://100.64.0.2:10808' } })

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.providers?.[0]?.proxyMode).toBe('proxy')
    expect(api.lastPut?.providers?.[0]?.proxyUrl).toBe('http://100.64.0.2:10808')

    // 切回「自动（推荐）」时清理冗余代理字段
    fireEvent.click(screen.getByRole('button', { name: '自动（推荐）' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(2))
    expect(api.lastPut?.providers?.[0]?.proxyMode).toBeUndefined()
    expect(api.lastPut?.providers?.[0]?.proxyUrl).toBeUndefined()

    // 点击测试连通性，展示逐协议明细（Anthropic 成功 + OpenAI Responses 503）
    fireEvent.click(screen.getByRole('button', { name: '测试连通性' }))
    expect(await screen.findByText('HTTP 503: Service Unavailable')).toBeInTheDocument()
    expect(screen.getByText('codex/gpt-6.2-sol')).toBeInTheDocument()
    expect(screen.getByText('65ms')).toBeInTheDocument()
  })

  it('Agents 总览支持配置与清空全局 Host Agent 默认模型（不影响引擎默认模型）', async () => {
    const api = makeFakeApi(
      makeConfig({
        providers: [
          {
            id: 'magpie',
            name: 'magpie',
            baseUrl: 'https://magpie.example',
            keySecret: { secretId: 'model.key' },
            protocols: ['anthropic-messages', 'openai-chat'],
            models: {
              claude: [
                { id: 'group/main', label: 'main', protocols: ['anthropic-messages'] },
                { id: 'group/neon', label: 'neon', protocols: ['anthropic-messages'] },
              ],
            },
          },
        ],
        engineAuth: {
          claude: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
        },
      }),
    )
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    const hostSelect = (await screen.findByRole('combobox', {
      name: 'Host Agent 默认模型',
    })) as HTMLSelectElement
    expect(hostSelect.value).toBe('')
    expect(Array.from(hostSelect.options).map(o => o.value)).toContain('magpie::group/neon')

    fireEvent.change(hostSelect, { target: { value: 'magpie::group/neon' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.hostAgent).toEqual({
      defaultModel: { providerId: 'magpie', model: 'group/neon' },
    })
    expect(api.lastPut?.engineAuth?.claude?.defaultModel).toBe('group/main')

    fireEvent.change(hostSelect, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(2))
    expect(api.lastPut?.hostAgent).toBeUndefined()
  })

  it('4 节点集群（1 Root + 1 管理 + 2 成员）新增指定成员设备的 skills-repo 在全局与单设备视角均保存成功，后端报错透传错误详情与 error 级 Toast', async () => {
    const fourDevices = [
      makeDevice({ deviceId: 'dev-root', hostname: 'root-node', status: 'online' }),
      makeDevice({ deviceId: 'dev-trusted', hostname: 'trusted-node', status: 'online' }),
      makeDevice({ deviceId: 'dev-member-1', hostname: 'member-one', status: 'online' }),
      makeDevice({ deviceId: 'dev-member-2', hostname: 'member-two', status: 'online' }),
    ]
    const api = makeFakeApi(makeConfig())
    api.getWorkspaceStatus = vi.fn(async () => ({
      workspaceId: 'ws-4',
      deviceId: 'dev-root',
      role: 'root' as const,
      canWrite: true,
      isRoot: true,
      configEpoch: 1,
      memberCount: 4,
      revokedCount: 0,
      pendingJoinCount: 0,
      members: [
        { deviceId: 'dev-root', label: 'root-node', role: 'root' as const, revoked: false, approvedAt: NOW, approvedBy: 'dev-root' },
        { deviceId: 'dev-trusted', label: 'trusted-node', role: 'member' as const, revoked: false, approvedAt: NOW, approvedBy: 'dev-root' },
        { deviceId: 'dev-member-1', label: 'member-one', role: 'member' as const, revoked: false, approvedAt: NOW, approvedBy: 'dev-root' },
        { deviceId: 'dev-member-2', label: 'member-two', role: 'member' as const, revoked: false, approvedAt: NOW, approvedBy: 'dev-root' },
      ],
      pendingRequests: [],
    }))

    const onToast = vi.fn()
    render(
      <AgentConfigView
        api={api}
        devices={fourDevices}
        connection={null}
        connectionPhase="open"
        canWrite
        onToast={onToast}
      />,
    )
    await waitForView()

    // 1. 全局视角新增 Git 仓库源并填写完整表单
    fireEvent.click(screen.getByRole('button', { name: /^Skills/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Git 仓库源/ }))
    fireEvent.click(screen.getAllByRole('button', { name: '新增仓库源' })[0]!)

    fireEvent.change(screen.getByLabelText('仓库地址 skills-repo'), {
      target: { value: '  git@example.com:team/skills.git  ' },
    })
    fireEvent.click(
      within(screen.getByRole('group', { name: '订阅设备 skills-repo' })).getByRole('button', {
        name: '指定设备',
      }),
    )
    fireEvent.click(
      within(screen.getByRole('group', { name: '订阅设备选择 skills-repo' })).getByRole('button', {
        name: /member-one/,
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.skillSources?.[0]).toEqual({
      id: 'skills-repo',
      name: 'skills-repo',
      url: 'git@example.com:team/skills.git',
      subdir: 'skills',
      auth: { type: 'ssh' },
      defaultEngines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
        dsh: { enabled: true },
        agy: { enabled: true },
        omo: { enabled: true },
      },
      devices: ['dev-member-1'],
    })

    // 2. 切到成员设备视角新增专属仓库源并保存
    fireEvent.click(screen.getByRole('button', { name: /范围/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /member-one/ }))
    fireEvent.click(screen.getAllByRole('button', { name: '新增仓库源' })[0]!)
    fireEvent.change(screen.getByLabelText('仓库地址 skills-repo-2'), {
      target: { value: 'git@example.com:team/member-skills.git' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(2))
    expect(api.lastPut?.skillSources?.[1]).toMatchObject({
      id: 'skills-repo-2',
      url: 'git@example.com:team/member-skills.git',
      devices: ['dev-member-1'],
      syncDeviceId: 'dev-member-1',
    })

    // 3. 模拟旧节点 400 Unrecognized key 报错：toast 必须带 error tone 且提示升级节点
    api.putAgentConfig = vi.fn(async () => {
      throw new ApiError(
        400,
        'BAD_REQUEST',
        "config.skillSources.0: Unrecognized key(s) in object: 'devices'",
        "config.skillSources.0: Unrecognized key(s) in object: 'devices'",
      )
    })
    fireEvent.change(screen.getByLabelText('名称 skills-repo-2'), {
      target: { value: 'skills-repo-renamed' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        expect.stringContaining('当前连接的节点服务版本较旧'),
        undefined,
        undefined,
        'error',
      ),
    )

    // 4. 模拟 403 非管理节点报错：透传后端具体权限说明 + error tone
    api.putAgentConfig = vi.fn(async () => {
      throw new ApiError(
        403,
        'UNAUTHORIZED',
        '当前节点为非管理角色（untrusted），无权修改 Agent 配置；请在 Root / Trusted 管理节点执行',
        '当前节点为非管理角色（untrusted），无权修改 Agent 配置；请在 Root / Trusted 管理节点执行',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        expect.stringContaining('当前节点为非管理角色（untrusted），无权修改 Agent 配置'),
        undefined,
        undefined,
        'error',
      ),
    )
  })

  it('surfaces backend error message and HTTP status in toast when ensure or bulk engine install fails', async () => {
    const api = makeFakeApi(makeConfig())
    api.ensureDeviceEngine = vi.fn(async () => {
      throw new ApiError(
        409,
        'BROKER_DISCONNECTED',
        'device d-1 is offline',
        'device d-1 is offline',
      )
    })
    api.updateSystemEngineAll = vi.fn(async () => {
      throw new ApiError(501, 'UNSUPPORTED_BY_DEVICE', 'bulk engine update unavailable')
    })

    const onToast = vi.fn()
    render(
      <AgentConfigView
        api={api}
        devices={[
          makeDevice({
            deviceId: 'd-1',
            hostname: 'VM-0-5-ubuntu',
            status: 'online',
            engines: {
              claude: { status: 'missing' },
              codex: { status: 'missing' },
              opencode: { status: 'missing' },
              agy: { status: 'missing' },
            },
          }),
        ]}
        connection={null}
        connectionPhase="open"
        canWrite
        onToast={onToast}
      />,
    )
    await waitForView()

    // 切换到 Agents 面板，展开 Antigravity 插件卡片，点击单设备安装与批量全部同步
    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    fireEvent.click(await screen.findByRole('button', { name: '全部同步 Antigravity' }))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        '批量下发 Antigravity 安装/同步失败：HTTP 501 UNSUPPORTED_BY_DEVICE',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: /Antigravity.*目标 v/ }))
    const agyCard = screen
      .getByRole('button', { name: /Antigravity.*目标 v/ })
      .closest('.rt-card') as HTMLElement
    fireEvent.click(
      within(agyCard).getByRole('button', { name: '安装 VM-0-5-ubuntu 上的 Antigravity' }),
    )
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        '向 VM-0-5-ubuntu 下发安装 Antigravity 失败：device d-1 is offline (HTTP 409)',
      ),
    )
  })

  it('DeepSeek Harness 插件支持绑定 Provider、选择模型、展示设备探活状态并管理专属 Subagents', async () => {
    const base = makeConfig({
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://gateway.example.com',
          keySecret: { secretId: 'model.key' },
          models: {
            dsh: [{ id: 'group/ds', label: 'DeepSeek Group' }],
          },
        },
      ],
    })
    const api = makeFakeApi(base, { secrets: { 'model.key': { set: true } } })

    render(
      <AgentConfigView
        api={api}
        devices={[
          makeDevice({
            deviceId: 'win-1',
            hostname: 'WIN-NODE',
            os: 'win32',
            arch: 'x64',
            status: 'online',
            engines: {
              claude: { status: 'missing' },
              codex: { status: 'missing' },
              opencode: { status: 'missing' },
              dsh: { status: 'ready', activeVersion: '0.12.0' },
              agy: { status: 'ready', activeVersion: '1.5.0' },
            },
          }),
        ]}
        connection={null}
        connectionPhase="open"
        canWrite
        onToast={() => undefined}
      />,
    )
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Agents/ }))
    const dshButtons = await screen.findAllByRole('button', { name: /DeepSeek Harness/ })
    fireEvent.click(dshButtons[0]!)

    // 绑定 Provider 与默认模型
    const modelSelect = await screen.findByLabelText('DeepSeek Harness 默认模型')
    fireEvent.change(modelSelect, { target: { value: 'group/ds' } })

    // 切到 Subagents 子标签并新建专属 Subagent
    fireEvent.click(screen.getByRole('tab', { name: /Subagents/ }))
    fireEvent.click(await screen.findByRole('button', { name: /新建 DeepSeek Harness Subagent/ }))
    const nameInput = await screen.findByLabelText('DeepSeek Harness Subagent 名称')
    expect((nameInput as HTMLInputElement).value).toBe('dsh-agent')

    // 切到设备状态子标签验证探活版本展示
    fireEvent.click(screen.getByRole('tab', { name: /设备状态/ }))
    expect(await screen.findByText(/WIN-NODE/)).toBeInTheDocument()
    expect(screen.getByText(/0\.12\.0/)).toBeInTheDocument()

    // 保存并校验落盘内容
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.engineAuth?.dsh).toMatchObject({
      mode: 'provider',
      providerId: 'magpie',
      defaultModel: 'group/ds',
    })
    expect(api.lastPut?.agents.some(item => item.id === 'dsh-agent' && item.engines.dsh?.enabled)).toBe(true)
  })
})
