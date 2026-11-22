import type {
  AgentConfig,
  AgentConfigSecretStatus,
  DeviceSummary,
  ImportScan,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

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

function makeFakeApi(
  config: AgentConfig,
  options: {
    secrets?: Record<string, AgentConfigSecretStatus>
    putError?: Error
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
    uploadAgentConfigSkillFile: vi.fn(async () => ({
      file: { path: 'a.sh', size: 3, sha256: 'a'.repeat(64), executable: true },
    })),
    testAgentConfigModel: vi.fn(async () => ({ ok: true, latencyMs: 400 })),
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
  }
  return fake
}

function renderView(api: FakeApi, options: { canWrite?: boolean } = {}): {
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
    />,
  )
  return { onToast, unmount: view.unmount }
}

async function waitForView(): Promise<void> {
  await screen.findByRole('heading', { name: /模型服务/ })
}

describe('AgentConfigView', () => {
  it('作用域切换：单独设置写字段补丁，圆点可恢复为全局值', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: '范围' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /alpha/ }))
    expect(await screen.findByText('沿用全局')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }))

    const name = screen.getByLabelText('名称') as HTMLInputElement
    expect(name.value).toBe('magpie')
    expect(name.disabled).toBe(false)
    fireEvent.change(name, { target: { value: 'magpie-dev' } })
    expect(screen.getByText('有 1 处未保存的更改（切换条目或范围不会丢失）')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '恢复为全局值' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '恢复为全局值' }))
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('magpie')

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.deviceOverrides['d-1']?.model?.mode).toBe('custom')
  })

  it('兼容卡：Codex 工具限制待确认、Claude MCP 工作目录部分生效、SSE 不可用', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^Subagents/ }))
    expect(await screen.findByText('按引擎的兼容情况')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Codex.*待确认/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '在 Codex 中仅用指令' }))
    expect(await screen.findByRole('button', { name: /Codex.*部分生效/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新选择' })).toBeInTheDocument()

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

  it('引擎表显示已就绪 / 需安装 / 失败，并可立即安装', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()

    fireEvent.click(screen.getByRole('button', { name: /^引擎版本/ }))
    expect((await screen.findAllByText('已就绪')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('需安装').length).toBeGreaterThan(0)
    expect(screen.getAllByText('失败').length).toBeGreaterThan(0)
    expect(screen.getByText('网络超时，已中止')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '立即安装' }).length).toBeGreaterThan(0)
    fireEvent.click(screen.getAllByRole('button', { name: '立即安装' })[0]!)
    await waitFor(() => expect(api.ensureDeviceEngine).toHaveBeenCalled())
  })

  it('引擎表把 Antigravity 显示为系统安装或未安装，没有安装/更新按钮', async () => {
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
    render(
      <AgentConfigView
        api={api}
        devices={devices}
        connection={null}
        connectionPhase="open"
        canWrite
        onToast={vi.fn()}
        onDirtyChange={() => undefined}
      />,
    )
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^引擎版本/ }))
    const table = await screen.findByRole('table')
    expect(within(table).getByRole('columnheader', { name: /Antigravity/ })).toHaveTextContent('系统安装')
    const rows = within(table).getAllByRole('row')
    const alpha = rows.find(row => row.textContent?.includes('alpha'))!
    const gamma = rows.find(row => row.textContent?.includes('gamma'))!
    const alphaAgy = within(alpha).getAllByRole('cell').at(-1)!
    const gammaAgy = within(gamma).getAllByRole('cell').at(-1)!
    expect(alphaAgy).toHaveTextContent('系统安装 · v1.5.14')
    expect(gammaAgy).toHaveTextContent('未安装')
    expect(gammaAgy).toHaveTextContent('在设备上安装 agy 并登录后可用')
    expect(within(alphaAgy).queryByRole('button')).toBeNull()
    expect(within(gammaAgy).queryByRole('button')).toBeNull()
  })

  it('Antigravity（系统安装）全局开关与设备覆盖随保存写入 systemEngines', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^引擎版本/ }))

    const global = await screen.findByRole('group', { name: 'Antigravity（系统安装）' })
    expect(within(global).getByRole('button', { name: '启用' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(global).getByRole('button', { name: '停用' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.calls.put).toBe(1))
    expect(api.lastPut?.systemEngines).toEqual({ agy: { enabled: false } })

    fireEvent.click(screen.getByRole('button', { name: '范围' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /alpha/ }))
    const device = await screen.findByRole('group', { name: 'Antigravity（系统安装）在 alpha 上' })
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

  it('MCP 条目是 SSE 时只读提示 Antigravity 不可用；停用 Antigravity 后不再提示', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api)
    await waitForView()
    fireEvent.click(screen.getByRole('button', { name: /^MCP 服务/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^wolai/ }))
    const note = screen.getByRole('note')
    expect(note).toHaveTextContent('Antigravity 不支持旧式 SSE 连接')
    expect(within(note).queryByRole('button')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^fs/ }))
    expect(screen.queryByRole('note')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^引擎版本/ }))
    const global = await screen.findByRole('group', { name: 'Antigravity（系统安装）' })
    fireEvent.click(within(global).getByRole('button', { name: '停用' }))
    fireEvent.click(screen.getByRole('button', { name: /^MCP 服务/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^wolai/ }))
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('只读时隐藏保存条与新建入口', async () => {
    const api = makeFakeApi(makeConfig())
    renderView(api, { canWrite: false })
    await waitForView()
    expect(screen.getByText('你当前只能查看，修改需要管理员登录。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(screen.getByLabelText('名称')).toBeDisabled()
  })
})
