import {
  createEmptyTailnetPolicyModel,
  type TailnetPolicyStateResponse,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { NetworkPolicyView } from './NetworkPolicyView'

function makeState(
  overrides: Partial<TailnetPolicyStateResponse> = {},
): TailnetPolicyStateResponse {
  const model = {
    ...createEmptyTailnetPolicyModel(),
    customTags: [
      { name: 'tag:role-gpu', label: 'GPU 算力' },
      { name: 'tag:role-personal', label: '个人终端' },
    ],
    nodePolicies: {
      '4': {
        customTags: ['tag:role-gpu'],
        exposures: [
          {
            id: 'ex-1',
            name: 'vLLM API',
            ports: '8000',
            proto: 'tcp' as const,
            sources: ['tag:role-personal'],
            enabled: true,
          },
        ],
        routes: {},
        exitNodeApproved: false,
        exitNodeSources: [],
      },
      '5': {
        customTags: ['tag:role-personal'],
        exposures: [],
        routes: {},
        exitNodeApproved: false,
        exitNodeSources: [],
      },
    },
  }

  return {
    enabled: true,
    controlMode: 'database',
    relayConverged: true,
    driftDetected: false,
    revision: 2,
    updatedAt: '2026-11-27T05:00:00Z',
    model,
    compiledPolicy: '{\n  "acls": []\n}\n',
    nodes: [
      {
        nodeId: '1',
        hostname: 'magpie',
        givenName: 'magpie',
        hostAlias: 'magpie',
        ipAddresses: ['100.64.0.1'],
        primaryIp: '100.64.0.1',
        dnsName: 'magpie.hive.internal',
        online: true,
        kind: 'relay',
        sysTags: ['tag:starhive-relay'],
        customTags: [],
        availableRoutes: [],
        exitNodeAdvertised: false,
        exitNodeApproved: false,
      },
      {
        nodeId: '4',
        deviceId: 'dev-research',
        hostname: 'glu-research',
        givenName: 'glu-research',
        hostAlias: 'glu-research',
        ipAddresses: ['100.64.0.4'],
        primaryIp: '100.64.0.4',
        dnsName: 'glu-research.hive.internal',
        online: true,
        kind: 'device',
        sysTags: ['tag:starhive-device'],
        customTags: ['tag:role-gpu'],
        availableRoutes: [
          { cidr: '192.168.50.0/24', approved: false, danger: false },
          { cidr: '10.156.217.0/24', approved: false, danger: true, dangerReason: 'ZeroTier 冲突' },
        ],
        exitNodeAdvertised: false,
        exitNodeApproved: false,
      },
      {
        nodeId: '5',
        deviceId: 'dev-mac',
        hostname: 'grassdemacbook-air',
        givenName: 'grassdemacbook-air',
        hostAlias: 'grassdemacbook-air',
        ipAddresses: ['100.64.0.5'],
        primaryIp: '100.64.0.5',
        dnsName: 'grassdemacbook-air.hive.internal',
        online: true,
        kind: 'device',
        sysTags: ['tag:starhive-device'],
        customTags: ['tag:role-personal'],
        availableRoutes: [],
        exitNodeAdvertised: false,
        exitNodeApproved: false,
      },
    ],
    baselineRules: [
      {
        id: 'device-hub',
        title: 'Broker 连 Hub',
        src: 'tag:starhive-device',
        dst: 'tag:starhive-hub:8443',
        reason: '控制通道',
      },
    ],
    history: [
      {
        revision: 2,
        message: '开放 vLLM 8000',
        changes: ['+ 新增 glu-research 接口 vLLM API'],
        compiledSha256: 'abc',
        createdAt: '2026-11-27T05:00:00Z',
      },
      {
        revision: 1,
        message: '初始收敛中继权限',
        changes: [],
        compiledSha256: 'def',
        createdAt: '2026-11-26T05:00:00Z',
      },
    ],
    ...overrides,
  }
}

describe('NetworkPolicyView', () => {
  it('renders devices/exposures, adds an exposure to draft, validates and publishes', async () => {
    const initialState = makeState()
    const publishedState = makeState({ revision: 3 })
    const api = {
      getTailnetPolicy: vi.fn().mockResolvedValue(initialState),
      validateTailnetPolicy: vi.fn().mockResolvedValue({
        valid: true,
        errors: [],
        warnings: [],
        gates: [
          { id: 'baseline', title: '系统保护基线与危险路由校验', ok: true, detail: '通过' },
          { id: 'hs', title: 'Headscale 运行时仿真校验', ok: true, detail: '通过' },
        ],
        changes: ['+ 新增「glu-research」接口 Jupyter (:8888/TCP)'],
        compiledPolicy: '{\n  "acls": ["new"]\n}\n',
        previousCompiledPolicy: '{\n  "acls": []\n}\n',
      }),
      publishTailnetPolicy: vi.fn().mockResolvedValue({
        revision: 3,
        updatedAt: '2026-11-27T06:00:00Z',
        changes: ['+ 新增「glu-research」接口 Jupyter (:8888/TCP)'],
        warnings: [],
        state: publishedState,
      }),
      rollbackTailnetPolicy: vi.fn(),
      simulateTailnetPolicy: vi.fn().mockResolvedValue({
        allowed: true,
        reason: '命中 vLLM API',
        matchedRule: '设备暴露接口 · vLLM API',
      }),
    }
    const toasts: string[] = []

    render(<NetworkPolicyView api={api} canWrite onToast={m => toasts.push(m)} />)

    expect(await screen.findByText('vLLM API')).toBeTruthy()
    expect(screen.getByText('✓ 中继权限已收敛')).toBeTruthy()

    // 新增域内暴露接口
    fireEvent.click(screen.getByRole('button', { name: '+ 暴露新接口' }))
    fireEvent.change(screen.getByLabelText('服务名称'), { target: { value: 'Jupyter' } })
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '8888' } })
    fireEvent.click(screen.getByRole('button', { name: '加入草稿' }))

    expect(screen.getByText('Jupyter')).toBeTruthy()
    expect(screen.getByText('草稿未发布')).toBeTruthy()

    // 预检并发布
    fireEvent.click(screen.getByRole('button', { name: '预检并发布变更' }))
    await waitFor(() => expect(api.validateTailnetPolicy).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('全部通过')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '确认发布到 Headscale' }))
    await waitFor(() => expect(api.publishTailnetPolicy).toHaveBeenCalledTimes(1))
    expect(toasts.some(t => t.includes('v3'))).toBe(true)
  })

  it('shows read-only banner in file mode and runs connectivity simulator', async () => {
    const api = {
      getTailnetPolicy: vi.fn().mockResolvedValue(
        makeState({ controlMode: 'file', relayConverged: false }),
      ),
      validateTailnetPolicy: vi.fn(),
      publishTailnetPolicy: vi.fn(),
      rollbackTailnetPolicy: vi.fn(),
      simulateTailnetPolicy: vi.fn().mockResolvedValue({
        allowed: false,
        reason: '已拦截：中继权限已收敛',
        matchedRule: '默认拒绝（中继安全隔离）',
      }),
    }

    render(<NetworkPolicyView api={api} canWrite onToast={() => undefined} />)

    expect(await screen.findByText(/policy\.mode: file/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '+ 暴露新接口' }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '连通性测试' }))
    fireEvent.click(screen.getByRole('button', { name: '执行测试' }))
    expect(await screen.findByText('✕ 拒绝访问 (DENY)')).toBeTruthy()
  })

  it('merges hub-tagged nodes into peer devices without a Hub group and enforces untrusted read-only role', async () => {
    const state = makeState({
      providerHostname: 'glu-server',
      providerKind: 'headscale',
      nodes: [
        {
          nodeId: '3',
          deviceId: 'dev-glu-server',
          hostname: 'glu-server',
          givenName: 'glu-server',
          hostAlias: 'glu-server',
          ipAddresses: ['100.64.0.3'],
          primaryIp: '100.64.0.3',
          dnsName: 'glu-server.hive.internal',
          online: true,
          kind: 'hub',
          sysTags: ['tag:starhive-hub'],
          customTags: [],
          availableRoutes: [],
          exitNodeAdvertised: false,
          exitNodeApproved: false,
        },
        ...makeState().nodes,
      ],
    })
    const api = {
      getTailnetPolicy: vi.fn().mockResolvedValue(state),
      validateTailnetPolicy: vi.fn(),
      publishTailnetPolicy: vi.fn(),
      rollbackTailnetPolicy: vi.fn(),
      simulateTailnetPolicy: vi.fn(),
    }

    render(
      <NetworkPolicyView
        api={api}
        canWrite
        workspaceRole="untrusted"
        onToast={() => undefined}
      />,
    )

    expect(await screen.findByText('工作区设备')).toBeTruthy()
    expect(screen.queryByText('控制面 Hub')).toBeNull()
    expect(screen.getByText('glu-server')).toBeTruthy()
    expect(screen.getByText(/当前节点非管理角色（untrusted，只读）/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '+ 暴露新接口' }).hasAttribute('disabled')).toBe(true)
  })
})
