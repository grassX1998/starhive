import {
  compileTailnetPolicy,
  createEmptyTailnetPolicyModel,
  type TailnetPolicyStateResponse,
  type TailnetRawAclRule,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ApiError } from '../../api/client'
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
        hostname: 'gpu-node',
        givenName: 'gpu-node',
        hostAlias: 'gpu-node',
        ipAddresses: ['100.64.0.4'],
        primaryIp: '100.64.0.4',
        dnsName: 'gpu-node.hive.internal',
        online: true,
        kind: 'device',
        sysTags: ['tag:starhive-device'],
        customTags: ['tag:role-gpu'],
        availableRoutes: [
          { cidr: '192.168.50.0/24', approved: false, danger: false },
          { cidr: '169.254.0.0/16', approved: false, danger: true, dangerReason: '链路本地地址段冲突' },
        ],
        exitNodeAdvertised: false,
        exitNodeApproved: false,
      },
      {
        nodeId: '5',
        deviceId: 'dev-mac',
        hostname: 'dev-macbook-air',
        givenName: 'dev-macbook-air',
        hostAlias: 'dev-macbook-air',
        ipAddresses: ['100.64.0.5'],
        primaryIp: '100.64.0.5',
        dnsName: 'dev-macbook-air.hive.internal',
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
        changes: ['+ 新增 gpu-node 接口 vLLM API'],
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
        changes: ['+ 新增「gpu-node」接口 Jupyter (:8888/TCP)'],
        compiledPolicy: '{\n  "acls": ["new"]\n}\n',
        previousCompiledPolicy: '{\n  "acls": []\n}\n',
      }),
      publishTailnetPolicy: vi.fn().mockResolvedValue({
        revision: 3,
        updatedAt: '2026-11-27T06:00:00Z',
        changes: ['+ 新增「gpu-node」接口 Jupyter (:8888/TCP)'],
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
      providerHostname: 'hub-node',
      providerKind: 'headscale',
      nodes: [
        {
          nodeId: '3',
          deviceId: 'dev-hub-node',
          hostname: 'hub-node',
          givenName: 'hub-node',
          hostAlias: 'hub-node',
          ipAddresses: ['100.64.0.3'],
          primaryIp: '100.64.0.3',
          dnsName: 'hub-node.hive.internal',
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
        canWrite={false}
        workspaceRole="member"
        onToast={() => undefined}
      />,
    )

    expect(await screen.findByText('工作区设备')).toBeTruthy()
    expect(screen.queryByText('控制面 Hub')).toBeNull()
    expect(screen.getByText('hub-node')).toBeTruthy()
    expect(screen.getByRole('button', { name: '+ 暴露新接口' }).hasAttribute('disabled')).toBe(true)
  })

  it('imports unmanaged_live_policy rules, shows collapsible fallback summary, and publishes lossless v1 without overrideDrift', async () => {
    const baseState = makeState({ revision: 0, model: createEmptyTailnetPolicyModel(), history: [] })
    const unmanagedAcls: TailnetRawAclRule[] = [
      { action: 'accept', proto: 'tcp', src: ['tag:role-dev'], dst: ['100.64.0.4:8000'] },
      { action: 'accept', proto: 'icmp', src: ['tag:role-dev'], dst: ['gpu-node:*'] },
    ]
    const baseCompiled = compileTailnetPolicy({
      model: baseState.model,
      nodes: baseState.nodes,
      user: 'starhive',
    })
    const livePolicyRaw = JSON.stringify(
      {
        ...baseCompiled.policy,
        tagOwners: { ...baseCompiled.policy.tagOwners, 'tag:role-dev': ['starhive@'] },
        acls: [...baseCompiled.policy.acls, ...unmanagedAcls],
      },
      null,
      2,
    )
    const driftState: TailnetPolicyStateResponse = {
      ...baseState,
      driftDetected: true,
      driftKind: 'unmanaged_live_policy',
      unmanagedAcls,
      driftSummary: '检测到 Headscale 现网存在 2 条未纳管 ACL 规则，首次纳管前已禁止静默覆盖',
      livePolicySha256: 'sha-live-v0',
      livePolicyRaw,
      compiledPolicy: baseCompiled.serialized,
    }
    const publishedState = makeState({ revision: 1, driftDetected: false, driftKind: 'none' })
    const api = {
      getTailnetPolicy: vi.fn().mockResolvedValue(driftState),
      validateTailnetPolicy: vi.fn().mockResolvedValue({
        valid: true,
        errors: [],
        warnings: [],
        gates: [{ id: 'baseline', title: '系统保护基线与危险路由校验', ok: true, detail: '通过' }],
        changes: ['+ 新增「gpu-node」接口 现网导入 :8000 (:8000/TCP)'],
        compiledPolicy: '{\n  "acls": ["v1"]\n}\n',
        previousCompiledPolicy: livePolicyRaw,
      }),
      publishTailnetPolicy: vi.fn().mockResolvedValue({
        revision: 1,
        updatedAt: '2026-12-22T06:00:00Z',
        changes: [],
        warnings: [],
        state: publishedState,
      }),
      rollbackTailnetPolicy: vi.fn(),
      simulateTailnetPolicy: vi.fn(),
    }

    render(<NetworkPolicyView api={api} canWrite onToast={() => undefined} />)

    expect(await screen.findByText('待首次纳管')).toBeTruthy()
    expect(screen.getByText('待首次纳管现网策略')).toBeTruthy()

    // 一键导入现网规则草稿
    fireEvent.click(screen.getByRole('button', { name: '一键导入现网规则草稿' }))

    // 1A：可折叠导入摘要条 + 绿色无损就绪横幅
    expect(await screen.findByText('现网规则导入摘要')).toBeTruthy()
    expect(screen.getByText('可无损纳管 v1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /查看降级明细 \(1\)/ }))
    expect(screen.getByText(/包含非 tcp\/udp 协议/)).toBeTruthy()

    // 跳转编译预览，验证 Raw Append 编辑器已同步更新
    fireEvent.click(screen.getByRole('button', { name: '前往编译预览审阅' }))
    const rawEditor = (await screen.findByLabelText('高级附加 ACL JSON')) as HTMLTextAreaElement
    expect(rawEditor.value).toContain('"proto": "icmp"')

    // 打开弹窗：应免勾选 overrideDrift 直接可点「无损纳管并发布 v1」
    fireEvent.click(screen.getByRole('button', { name: '无损发布为 v1' }))
    await waitFor(() => expect(api.validateTailnetPolicy).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('已就绪 · 无损首次纳管')).toBeTruthy()
    expect(screen.queryByRole('checkbox')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '无损纳管并发布 v1' }))
    await waitFor(() => expect(api.publishTailnetPolicy).toHaveBeenCalledTimes(1))
    expect(api.publishTailnetPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 0,
        expectedLivePolicySha256: 'sha-live-v0',
      }),
    )
    expect(api.publishTailnetPolicy.mock.calls[0]?.[0]).not.toHaveProperty('forceOverrideDrift')
  })

  it('enforces Fail-Closed for unparseable_live_policy and hides one-click import', async () => {
    const api = {
      getTailnetPolicy: vi.fn().mockResolvedValue(
        makeState({
          revision: 0,
          driftDetected: true,
          driftKind: 'unparseable_live_policy',
          driftSummary: 'Headscale 现网策略无法解析为标准 JSON',
          livePolicyRaw: '// hujson\n{ "acls": [] }',
        }),
      ),
      validateTailnetPolicy: vi.fn().mockResolvedValue({
        valid: true,
        errors: [],
        warnings: [],
        gates: [{ id: 'baseline', title: '系统保护基线', ok: true, detail: '通过' }],
        changes: [],
        compiledPolicy: '{}',
        previousCompiledPolicy: '// hujson',
      }),
      publishTailnetPolicy: vi.fn(),
      rollbackTailnetPolicy: vi.fn(),
      simulateTailnetPolicy: vi.fn(),
    }

    render(<NetworkPolicyView api={api} canWrite onToast={() => undefined} />)

    expect(await screen.findByText('现网策略无法解析（Fail-Closed 保护）')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '一键导入现网规则草稿' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '审阅并强制覆盖' }))
    expect(await screen.findByText(/Fail-Closed 保护/)).toBeTruthy()
    const publishBtn = screen.getByRole('button', { name: '确认发布到 Headscale' })
    expect(publishBtn.hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /我已确认差异/ }))
    expect(publishBtn.hasAttribute('disabled')).toBe(false)
  })

  it('supports 3A import in external_modification and 2A refresh-and-recheck on 409 CONFLICT while keeping draft', async () => {
    const unmanagedAcls: TailnetRawAclRule[] = [
      { action: 'accept', proto: 'tcp', src: ['tag:role-personal'], dst: ['100.64.0.4:9090'] },
    ]
    const initialState = makeState({
      revision: 2,
      driftDetected: true,
      driftKind: 'external_modification',
      unmanagedAcls,
      livePolicySha256: 'sha-old',
      livePolicyRaw: '{\n  "acls": []\n}',
    })
    const refreshedState = makeState({
      revision: 3,
      driftDetected: false,
      driftKind: 'none',
      livePolicySha256: 'sha-fresh',
      livePolicyRaw: '{\n  "acls": []\n}',
    })
    const api = {
      getTailnetPolicy: vi
        .fn()
        .mockResolvedValueOnce(initialState)
        .mockResolvedValueOnce(refreshedState),
      validateTailnetPolicy: vi.fn().mockResolvedValue({
        valid: true,
        errors: [],
        warnings: [],
        gates: [{ id: 'baseline', title: '系统保护基线', ok: true, detail: '通过' }],
        changes: ['+ 新增「gpu-node」接口 现网导入 :9090 (:9090/TCP)'],
        compiledPolicy: '{\n  "acls": ["new"]\n}\n',
        previousCompiledPolicy: '{\n  "acls": []\n}\n',
      }),
      publishTailnetPolicy: vi
        .fn()
        .mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'conflict', '现网策略指纹已变化'))
        .mockResolvedValueOnce({
          revision: 4,
          updatedAt: '2026-12-22T07:00:00Z',
          changes: [],
          warnings: [],
          state: makeState({ revision: 4 }),
        }),
      rollbackTailnetPolicy: vi.fn(),
      simulateTailnetPolicy: vi.fn(),
    }

    render(<NetworkPolicyView api={api} canWrite onToast={() => undefined} />)

    expect((await screen.findAllByText('检测到外部策略漂移')).length).toBeGreaterThanOrEqual(2)
    // 3A：external_modification 下同样提供一键导入按钮
    fireEvent.click(screen.getByRole('button', { name: '一键导入现网规则草稿' }))
    expect(await screen.findByText('现网导入 :9090')).toBeTruthy()

    // 打开发布弹窗并勾选覆盖
    fireEvent.click(screen.getByRole('button', { name: '审阅并覆盖发布' }))
    await waitFor(() => expect(api.validateTailnetPolicy).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('checkbox', { name: /我已确认差异/ }))
    fireEvent.click(screen.getByRole('button', { name: '确认发布到 Headscale' }))

    // 2A：409 CONFLICT 后出现「刷新现网状态并重新核对」
    const refreshBtn = await screen.findByRole('button', { name: '刷新现网状态并重新核对' })
    fireEvent.click(refreshBtn)
    await waitFor(() => expect(api.getTailnetPolicy).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(api.validateTailnetPolicy).toHaveBeenCalledTimes(2))

    // 确认草稿仍保留（9090 接口还在）且再次发布携带最新 revision & sha256
    expect(screen.getByText('现网导入 :9090')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '确认发布到 Headscale' }))
    await waitFor(() => expect(api.publishTailnetPolicy).toHaveBeenCalledTimes(2))
    expect(api.publishTailnetPolicy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedRevision: 3,
        expectedLivePolicySha256: 'sha-fresh',
      }),
    )
  })
})
