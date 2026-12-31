import {
  compileTailnetPolicy,
  createEmptyTailnetPolicyModel,
  type TailnetNodeView,
  type TailnetPolicyStateResponse,
  type TailnetRawAclRule,
} from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { evaluateDraftDriftCoverage, importUnmanagedAclsIntoDraft } from './driftImport'

const NODES: TailnetNodeView[] = [
  {
    nodeId: '4',
    deviceId: 'dev-gpu',
    hostname: 'gpu-node',
    givenName: 'gpu-node',
    hostAlias: 'gpu-node',
    ipAddresses: ['100.64.0.4'],
    primaryIp: '100.64.0.4',
    dnsName: 'gpu-node.hive.internal',
    online: true,
    kind: 'device',
    sysTags: ['tag:starhive-device'],
    customTags: [],
    availableRoutes: [
      { cidr: '192.168.50.0/24', approved: false, danger: false },
      { cidr: '169.254.0.0/16', approved: false, danger: true, dangerReason: '链路本地冲突' },
    ],
    exitNodeAdvertised: false,
    exitNodeApproved: false,
  },
  {
    nodeId: '5',
    deviceId: 'dev-mac',
    hostname: 'dev-macbook',
    givenName: 'dev-macbook',
    hostAlias: 'dev-macbook',
    ipAddresses: ['100.64.0.5'],
    primaryIp: '100.64.0.5',
    dnsName: 'dev-macbook.hive.internal',
    online: true,
    kind: 'device',
    sysTags: ['tag:starhive-device'],
    customTags: [],
    availableRoutes: [],
    exitNodeAdvertised: false,
    exitNodeApproved: false,
  },
]

function makeDriftState(
  unmanagedAcls: TailnetRawAclRule[],
  extraTagOwners: Record<string, string[]> = {},
  overrides: Partial<TailnetPolicyStateResponse> = {},
): TailnetPolicyStateResponse {
  const baseModel = createEmptyTailnetPolicyModel()
  const baseCompiled = compileTailnetPolicy({ model: baseModel, nodes: NODES, user: 'starhive' })
  const livePolicyObj = {
    ...baseCompiled.policy,
    hosts: {
      ...baseCompiled.policy.hosts,
      'legacy-gpu': '100.64.0.4',
    },
    tagOwners: {
      ...baseCompiled.policy.tagOwners,
      ...extraTagOwners,
    },
    acls: [...baseCompiled.policy.acls, ...unmanagedAcls],
  }
  return {
    enabled: true,
    controlMode: 'database',
    relayConverged: true,
    driftDetected: true,
    driftKind: 'unmanaged_live_policy',
    unmanagedAcls,
    driftSummary: `检测到 Headscale 现网存在 ${unmanagedAcls.length} 条未纳管 ACL 规则`,
    livePolicySha256: 'live-sha-001',
    livePolicyRaw: JSON.stringify(livePolicyObj, null, 2),
    revision: 0,
    model: baseModel,
    compiledPolicy: baseCompiled.serialized,
    nodes: NODES,
    baselineRules: [],
    history: [],
    ...overrides,
  }
}

describe('driftImport', () => {
  it('maps exposures, subnet routes, global rules and falls back advanced rules without loss', () => {
    const unmanagedAcls: TailnetRawAclRule[] = [
      // 优先级 1：单节点暴露（通过 IP 与自定义标签）
      { action: 'accept', proto: 'tcp', src: ['tag:role-dev'], dst: ['100.64.0.4:8000', 'gpu-node:8080'] },
      // 优先级 2：已宣告安全子网路由（非 admin 来源，避免被基线 tag:starhive-admin → *:* 覆盖）
      { action: 'accept', src: ['tag:role-dev'], dst: ['192.168.50.0/24:*'] },
      // 优先级 3：跨标签全局规则
      { action: 'accept', proto: 'udp', src: ['tag:role-dev'], dst: ['tag:role-ops:5353'] },
      // 优先级 4：高级/兜底规则（icmp + 未知 IP）
      { action: 'accept', proto: 'icmp', src: ['tag:role-dev'], dst: ['gpu-node:*'] },
      { action: 'accept', proto: 'tcp', src: ['*'], dst: ['198.51.100.8:443'] },
    ]
    const state = makeDriftState(unmanagedAcls, {
      'tag:role-dev': ['starhive@'],
      'tag:role-ops': ['starhive@'],
    })

    const beforeCoverage = evaluateDraftDriftCoverage(state, state.model)
    expect(beforeCoverage.losslessReady).toBe(false)
    expect(beforeCoverage.remainingUnmanagedAcls).toHaveLength(5)

    const result = importUnmanagedAclsIntoDraft(state.model, state)
    expect(result.summary.totalInput).toBe(5)
    expect(result.summary.exposuresAdded).toBe(1)
    expect(result.summary.routesAdded).toBe(1)
    expect(result.summary.globalRulesAdded).toBe(1)
    expect(result.summary.structuredCount).toBe(3)
    expect(result.summary.fallbackCount).toBe(2)
    expect(result.summary.fallbackItems).toHaveLength(2)
    expect(result.summary.customTagsAdded).toEqual(expect.arrayContaining(['tag:role-dev', 'tag:role-ops']))

    // 校验结构化落点
    expect(result.nextModel.nodePolicies['4']?.exposures).toHaveLength(1)
    expect(result.nextModel.nodePolicies['4']?.exposures[0]?.ports).toBe('8000,8080')
    expect(result.nextModel.nodePolicies['4']?.routes['192.168.50.0/24']).toMatchObject({
      approved: true,
      allowedSources: ['tag:role-dev'],
    })
    expect(result.nextModel.globalRules).toHaveLength(1)
    expect(result.nextModel.globalRules[0]).toMatchObject({
      proto: 'udp',
      ports: '5353',
      src: ['tag:role-dev'],
      dst: ['tag:role-ops'],
    })
    expect(result.nextModel.rawAppendAcls).toHaveLength(2)

    // 导入后实时覆盖度应达到 100% 无损就绪
    const afterCoverage = evaluateDraftDriftCoverage(state, result.nextModel)
    expect(afterCoverage.losslessReady).toBe(true)
    expect(afterCoverage.remainingUnmanagedAcls).toHaveLength(0)
    expect(afterCoverage.remainingUnmanagedTags).toHaveLength(0)

    // 幂等性：重复导入不会产生重复规则
    const secondRun = importUnmanagedAclsIntoDraft(result.nextModel, state)
    expect(secondRun.summary.structuredCount).toBe(0)
    expect(secondRun.summary.fallbackCount).toBe(0)
    expect(secondRun.summary.skippedDuplicates).toBe(5)
    expect(secondRun.nextModel).toEqual(result.nextModel)
  })

  it('keeps Fail-Closed (losslessReady = false) for unparseable_live_policy', () => {
    const state = makeDriftState([], {}, {
      driftKind: 'unparseable_live_policy',
      livePolicyRaw: '// hujson comment\n{ "acls": [] }',
    })
    const coverage = evaluateDraftDriftCoverage(state, state.model)
    expect(coverage.driftKind).toBe('unparseable_live_policy')
    expect(coverage.losslessReady).toBe(false)
  })
})
