import { describe, expect, it } from 'vitest'

import { createEmptyTailnetPolicyModel, type TailnetRawAclRule } from '../tailnetPolicy.js'
import {
  buildNodeViews,
  TAG_ADMIN,
  TAG_CLIENT,
  TAG_DEVICE,
  TAG_HUB,
  TAG_RELAY,
  TAILNET_DEFAULT_HUB_PORT,
  TAILNET_DEFAULT_PEER_PORT,
  TAILNET_EGRESS_PROXY_PORT,
  type HeadscaleNodeLike,
} from './baseline.js'
import { compileTailnetPolicy } from './compiler.js'
import { analyzeTailnetPolicyDrift } from './drift.js'
import { simulateTailnetConnectivity } from './simulator.js'

const BASE_NODES: HeadscaleNodeLike[] = [
  {
    id: '1',
    name: 'hub-node',
    givenName: 'hub-node',
    ipAddresses: ['100.64.0.1'],
    online: true,
    tags: [TAG_HUB],
    availableRoutes: [],
    approvedRoutes: [],
    subnetRoutes: [],
  },
  {
    id: '2',
    name: 'glu-research',
    givenName: 'glu-research',
    ipAddresses: ['100.64.0.2'],
    online: true,
    tags: [TAG_DEVICE],
    availableRoutes: [],
    approvedRoutes: [],
    subnetRoutes: [],
  },
  {
    id: '3',
    name: 'dev-two',
    givenName: 'dev-two',
    ipAddresses: ['100.64.0.3'],
    online: true,
    tags: [TAG_DEVICE],
    availableRoutes: [],
    approvedRoutes: [],
    subnetRoutes: [],
  },
  {
    id: '4',
    name: 'vm-0-5-ubuntu',
    givenName: 'vm-0-5-ubuntu',
    ipAddresses: ['100.64.0.5'],
    online: true,
    tags: [TAG_RELAY],
    availableRoutes: [],
    approvedRoutes: [],
    subnetRoutes: [],
  },
]

const RENDER_ACL_BASELINE = {
  tagOwners: {
    [TAG_HUB]: ['starhive@'],
    [TAG_DEVICE]: ['starhive@'],
    [TAG_ADMIN]: ['starhive@'],
    [TAG_RELAY]: ['starhive@'],
  },
  // 顺序刻意与 compiler.ts 不同，模拟 scripts/net/templates.mjs renderAcl() 产物（无 hosts/tests）
  acls: [
    { action: 'accept', src: [TAG_DEVICE], dst: [`${TAG_HUB}:${TAILNET_DEFAULT_HUB_PORT}`] },
    {
      action: 'accept',
      src: [TAG_DEVICE],
      dst: [`${TAG_DEVICE}:${TAILNET_DEFAULT_PEER_PORT}`, `${TAG_HUB}:${TAILNET_DEFAULT_PEER_PORT}`],
    },
    { action: 'accept', src: [TAG_ADMIN], dst: ['*:*'] },
    {
      action: 'accept',
      proto: 'icmp',
      src: [TAG_RELAY],
      dst: [TAG_DEVICE, TAG_HUB, TAG_ADMIN, TAG_RELAY].map(tag => `${tag}:*`),
    },
    { action: 'accept', src: [TAG_HUB], dst: [`${TAG_DEVICE}:*`] },
    { action: 'accept', src: [TAG_HUB], dst: [`${TAG_RELAY}:${TAILNET_EGRESS_PROXY_PORT}`] },
  ],
}

const LIVE_UNMANAGED_FIVE_RULES: TailnetRawAclRule[] = [
  { action: 'accept', proto: 'tcp', src: [TAG_DEVICE], dst: ['100.64.0.2:17893'] },
  { action: 'accept', proto: 'tcp', src: ['100.64.0.4/32'], dst: ['100.64.0.2:10808'] },
  { action: 'accept', proto: 'tcp', src: [TAG_DEVICE], dst: ['100.64.0.2:10808'] },
  { action: 'accept', proto: 'tcp', src: [TAG_DEVICE], dst: ['100.64.0.1:3425'] },
  { action: 'accept', proto: 'tcp', src: ['100.64.0.10/32'], dst: ['100.64.0.3:7890'] },
]

describe('compileTailnetPolicy', () => {
  it('emits explicit tcp/udp proto on relay deny tests and tcp on accept tests while keeping icmp baseline', () => {
    const nodes = buildNodeViews(BASE_NODES, [])
    const compiled = compileTailnetPolicy({
      model: createEmptyTailnetPolicyModel(),
      nodes,
      user: 'starhive',
    })

    expect(compiled.errors).toEqual([])
    expect(compiled.policy.tagOwners[TAG_CLIENT]).toEqual(['starhive@'])
    expect(compiled.policy.acls).toContainEqual({
      action: 'accept',
      src: [TAG_CLIENT],
      dst: [
        `${TAG_DEVICE}:${TAILNET_DEFAULT_HUB_PORT},${TAILNET_DEFAULT_PEER_PORT}`,
        `${TAG_HUB}:${TAILNET_DEFAULT_HUB_PORT},${TAILNET_DEFAULT_PEER_PORT}`,
      ],
    })
    expect(compiled.policy.acls).toContainEqual({
      action: 'accept',
      proto: 'icmp',
      src: [TAG_RELAY],
      dst: [TAG_DEVICE, TAG_HUB, TAG_ADMIN, TAG_RELAY, TAG_CLIENT].map(tag => `${tag}:*`),
    })

    const tests = compiled.policy.tests ?? []
    expect(tests.every(t => t.proto !== undefined)).toBe(true)
    expect(tests).toContainEqual({
      src: 'vm-0-5-ubuntu',
      proto: 'tcp',
      deny: ['glu-research:22', `hub-node:${TAILNET_DEFAULT_HUB_PORT}`],
    })
    expect(tests).toContainEqual({
      src: 'vm-0-5-ubuntu',
      proto: 'udp',
      deny: ['glu-research:22', `hub-node:${TAILNET_DEFAULT_HUB_PORT}`],
    })
    expect(tests.filter(t => t.accept !== undefined).every(t => t.proto === 'tcp')).toBe(true)
  })

  it('rejects wildcard relay append rule and keeps tcp/udp deny assertions if relay port 22 is exposed', () => {
    const nodes = buildNodeViews(BASE_NODES, [])
    const wildcardModel = {
      ...createEmptyTailnetPolicyModel(),
      rawAppendAcls: [{ action: 'accept' as const, src: [TAG_RELAY], dst: ['*:*'] }],
    }
    const wildcardResult = compileTailnetPolicy({ model: wildcardModel, nodes, user: 'starhive' })
    expect(wildcardResult.errors.some(e => e.includes(TAG_RELAY))).toBe(true)

    const exposedModel = {
      ...createEmptyTailnetPolicyModel(),
      globalRules: [
        {
          id: 'bad-relay-ssh',
          name: 'bad relay ssh',
          src: [TAG_RELAY],
          dst: ['node:2'],
          ports: '22',
          proto: 'tcp' as const,
          enabled: true,
        },
      ],
    }
    const exposedResult = compileTailnetPolicy({ model: exposedModel, nodes, user: 'starhive' })
    expect(exposedResult.policy.tests).toContainEqual({
      src: 'vm-0-5-ubuntu',
      proto: 'tcp',
      deny: ['glu-research:22', `hub-node:${TAILNET_DEFAULT_HUB_PORT}`],
    })
  })

  it('emits client-minimal policy tests and restricts tag:starhive-client to 8443/8445 in simulator', () => {
    const withClient: HeadscaleNodeLike[] = [
      ...BASE_NODES,
      {
        id: '5',
        name: 'android-pixel',
        givenName: 'android-pixel',
        ipAddresses: ['100.64.0.9'],
        online: true,
        tags: [TAG_CLIENT],
        availableRoutes: [],
        approvedRoutes: [],
        subnetRoutes: [],
      },
    ]
    const nodes = buildNodeViews(withClient, [])
    expect(nodes.find(n => n.nodeId === '5')?.kind).toBe('client')

    const model = createEmptyTailnetPolicyModel()
    const compiled = compileTailnetPolicy({ model, nodes, user: 'starhive' })
    expect(compiled.errors).toEqual([])
    expect(compiled.policy.tests).toContainEqual({
      src: 'android-pixel',
      proto: 'tcp',
      accept: [
        `glu-research:${TAILNET_DEFAULT_HUB_PORT}`,
        `glu-research:${TAILNET_DEFAULT_PEER_PORT}`,
        `hub-node:${TAILNET_DEFAULT_HUB_PORT}`,
        `hub-node:${TAILNET_DEFAULT_PEER_PORT}`,
      ],
      deny: ['glu-research:22', 'hub-node:22'],
    })

    // 仿真器：允许 8443 / 8445，拒绝 22 与任意业务端口
    expect(
      simulateTailnetConnectivity({ model, nodes, srcNodeId: '5', dstNodeId: '2', port: 8443, proto: 'tcp' }).allowed,
    ).toBe(true)
    expect(
      simulateTailnetConnectivity({ model, nodes, srcNodeId: '5', dstNodeId: '2', port: 8445, proto: 'tcp' }).allowed,
    ).toBe(true)
    expect(
      simulateTailnetConnectivity({ model, nodes, srcNodeId: '5', dstNodeId: '1', port: 8443, proto: 'tcp' }).allowed,
    ).toBe(true)
    expect(
      simulateTailnetConnectivity({ model, nodes, srcNodeId: '5', dstNodeId: '2', port: 22, proto: 'tcp' }).allowed,
    ).toBe(false)
    expect(
      simulateTailnetConnectivity({ model, nodes, srcNodeId: '5', dstNodeId: '4', port: 10808, proto: 'tcp' }).allowed,
    ).toBe(false)
  })

  it('warns and skips relay+admin hybrid node as pure relay deny sample', () => {
    const hybridNodes = BASE_NODES.map(n =>
      n.id === '4' ? { ...n, tags: [TAG_RELAY, TAG_ADMIN] } : n,
    )
    const compiled = compileTailnetPolicy({
      model: createEmptyTailnetPolicyModel(),
      nodes: buildNodeViews(hybridNodes, []),
      user: 'starhive',
    })
    expect(compiled.warnings.some(w => w.includes('vm-0-5-ubuntu'))).toBe(true)
    expect((compiled.policy.tests ?? []).some(t => t.src === 'vm-0-5-ubuntu' && t.deny !== undefined)).toBe(false)
  })
})

describe('analyzeTailnetPolicyDrift', () => {
  const nodes = buildNodeViews(BASE_NODES, [])
  const baseCompiled = compileTailnetPolicy({
    model: createEmptyTailnetPolicyModel(),
    nodes,
    user: 'starhive',
  }).serialized

  it.each([
    {
      name: 'empty live policy at revision 0 -> no drift',
      livePolicyRaw: '',
      expectedDetected: false,
      expectedKind: 'none',
      expectedUnmanagedCount: 0,
    },
    {
      name: 'renderAcl() 6-rule baseline without hosts/tests at revision 0 -> no false positive',
      livePolicyRaw: JSON.stringify(RENDER_ACL_BASELINE),
      expectedDetected: false,
      expectedKind: 'none',
      expectedUnmanagedCount: 0,
    },
    {
      name: '6 baseline + 5 unmanaged live rules at revision 0 -> detects all 5',
      livePolicyRaw: JSON.stringify({
        ...RENDER_ACL_BASELINE,
        acls: [...RENDER_ACL_BASELINE.acls, ...LIVE_UNMANAGED_FIVE_RULES],
      }),
      expectedDetected: true,
      expectedKind: 'unmanaged_live_policy',
      expectedUnmanagedCount: 5,
    },
    {
      name: 'HuJSON comment / invalid JSON -> fail-closed unparseable_live_policy',
      livePolicyRaw: '{ // comment\n "acls": [] }',
      expectedDetected: true,
      expectedKind: 'unparseable_live_policy',
      expectedUnmanagedCount: 0,
    },
    {
      name: 'non-empty grants top-level block -> fail-closed drift',
      livePolicyRaw: JSON.stringify({
        ...RENDER_ACL_BASELINE,
        grants: [{ src: ['*'], dst: ['*'], ip: ['*'] }],
      }),
      expectedDetected: true,
      expectedKind: 'unmanaged_live_policy',
      expectedUnmanagedCount: 0,
    },
  ])('$name', ({ livePolicyRaw, expectedDetected, expectedKind, expectedUnmanagedCount }) => {
    const res = analyzeTailnetPolicyDrift({
      controlMode: 'database',
      revision: 0,
      livePolicyRaw,
      compiledPolicy: baseCompiled,
    })
    expect(res.driftDetected).toBe(expectedDetected)
    expect(res.driftKind).toBe(expectedKind)
    expect(res.unmanagedAcls).toHaveLength(expectedUnmanagedCount)
  })

  it('treats IP/32 and hostAlias expansion as equivalent during lossless bootstrap', () => {
    const model = {
      ...createEmptyTailnetPolicyModel(),
      nodePolicies: {
        '1': {
          customTags: [],
          exposures: [
            {
              id: 'magpie',
              name: 'Magpie Gateway',
              ports: '3425',
              proto: 'tcp' as const,
              sources: [TAG_DEVICE],
              enabled: true,
            },
          ],
          routes: {},
          exitNodeApproved: false,
          exitNodeSources: [],
        },
      },
      rawAppendAcls: [
        { action: 'accept' as const, proto: 'tcp', src: ['100.64.0.4'], dst: ['100.64.0.2/32:10808'] },
      ],
    }
    const compiled = compileTailnetPolicy({ model, nodes, user: 'starhive' }).serialized
    const livePolicyRaw = JSON.stringify({
      ...RENDER_ACL_BASELINE,
      acls: [
        ...RENDER_ACL_BASELINE.acls,
        { action: 'accept', proto: 'tcp', src: [TAG_DEVICE], dst: ['100.64.0.1:3425'] },
        { action: 'accept', proto: 'tcp', src: ['100.64.0.4/32'], dst: ['100.64.0.2:10808'] },
      ],
    })

    const res = analyzeTailnetPolicyDrift({
      controlMode: 'database',
      revision: 0,
      livePolicyRaw,
      compiledPolicy: compiled,
    })
    expect(res.driftDetected).toBe(false)
    expect(res.unmanagedAcls).toEqual([])
  })
})
