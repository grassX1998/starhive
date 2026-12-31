import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  DEFAULT_PEER_PORT,
  DEFAULT_WEB_PORT,
  buildBrokerHelloBody,
  certBootstrapRequestSchema,
  hasMeshV1,
  nodeWebConfigSchema,
  peerDirectoryDocumentSchema,
  signedPeerDirectorySchema,
  webProxyBatchHealthResponseSchema,
  webProxyConfigTargetsResponseSchema,
  webProxyPublicTargetSchema,
  webProxyTargetSchema,
  webProxyTargetUpsertRequestSchema,
  type DeviceSummary,
} from './index.js'

describe('mesh.v1 protocol schemas', () => {
  it('registers mesh.v1 in BROKER_FEATURES and gates hello mesh fields on negotiation', () => {
    expect(BROKER_FEATURES).toContain('mesh.v1')
    expect(hasMeshV1(['mesh.v1'])).toBe(true)
    expect(hasMeshV1(['chat.v3'])).toBe(false)

    const base = {
      protocol: 2,
      version: '0.1.0',
      hostname: 'dev-wsl',
      os: 'linux',
      arch: 'x64',
      peerPort: DEFAULT_PEER_PORT,
      webEnabled: true,
      webBind: 'loopback' as const,
      webPort: DEFAULT_WEB_PORT,
    }

    const legacyHello = buildBrokerHelloBody(['chat.v2'], base)
    expect(legacyHello.peerPort).toBeUndefined()
    expect(legacyHello.webEnabled).toBeUndefined()

    const meshHello = buildBrokerHelloBody(['mesh.v1'], base)
    expect(meshHello.peerPort).toBe(8445)
    expect(meshHello.webEnabled).toBe(true)
    expect(meshHello.webBind).toBe('loopback')
    expect(meshHello.webPort).toBe(8443)
  })

  it('validates directory and cert bootstrap payloads strictly', () => {
    const doc = peerDirectoryDocumentSchema.parse({
      version: 1,
      epoch: 3,
      generatedAt: '2026-11-25T15:00:00.000Z',
      expiresAt: '2026-12-02T15:00:00.000Z',
      authorityUrl: 'https://100.64.0.3:8443',
      adminAuth: {
        scheme: 'scrypt-v1',
        salt: 'abc123',
        hash: 'def456',
        rev: 1,
      },
      devices: [
        {
          deviceId: 'dev-1',
          hostname: 'dev-wsl',
          os: 'linux',
          arch: 'x64',
          version: '0.1.0',
          tailnetIp: '100.64.0.5',
          tailnetName: 'dev-wsl',
          peerPort: 8445,
          webEnabled: true,
          webBind: 'loopback',
          webPort: 8443,
          features: ['mesh.v1'],
          caps: ['fs', 'git', 'chat'],
          lastSeenAt: '2026-11-25T15:00:00.000Z',
        },
      ],
      revoked: [],
    })
    expect(doc.epoch).toBe(3)
    expect(signedPeerDirectorySchema.safeParse({ payload: JSON.stringify(doc), signature: 'sig' }).success).toBe(true)
    expect(certBootstrapRequestSchema.safeParse({ csrPem: '-----BEGIN CERTIFICATE REQUEST-----\n...' }).success).toBe(true)
    expect(certBootstrapRequestSchema.safeParse({ csrPem: 'x', extra: 1 }).success).toBe(false)
  })

  it('validates extended webProxyTargetSchema, legacy node-config compat, and admin/batch contracts', () => {
    // 1. 前向兼容存量 node-config.json web.proxyTargets
    const legacy = nodeWebConfigSchema.parse({
      enabled: true,
      bind: 'loopback',
      port: 8443,
      proxyTargets: [
        { id: 'dsh-main', label: 'DSH', kind: 'dsh', targetUrl: 'http://127.0.0.1:3080' },
      ],
    })
    expect(legacy.proxyTargets?.[0]).toMatchObject({
      id: 'dsh-main',
      order: 0,
      embedMode: 'iframe',
      allowUpstreamAuthorization: false,
      healthPath: '/',
    })

    // 2. 支持仅 deviceEndpoint + 全部扩展字段
    const extended = webProxyTargetSchema.parse({
      id: 'grafana-ops',
      label: 'Grafana',
      kind: 'generic',
      group: '可观测性',
      order: 10,
      icon: '📊',
      description: '集群指标看板',
      embedMode: 'external-only',
      directUrl: 'http://100.64.0.9:3000',
      allowUpstreamAuthorization: true,
      queryAuth: { param: 'auth_token', label: '访问令牌', placeholder: '输入 token' },
      deviceEndpoint: { deviceId: 'dev-ops', protocol: 'https', port: 3000, basePath: '/grafana', preferLoopback: true },
    })
    expect(extended.deviceEndpoint).toEqual({
      deviceId: 'dev-ops',
      protocol: 'https',
      port: 3000,
      basePath: '/grafana',
      preferLoopback: true,
    })

    // 3. 边界与 SSRF 拒绝项
    const invalidCases = [
      { id: 'missing-ep', label: 'No Endpoint', kind: 'generic' },
      { id: 'bad-direct', label: 'Bad', targetUrl: 'http://127.0.0.1:3000', directUrl: 'https://example.com' },
      { id: 'bad-param', label: 'Bad', targetUrl: 'http://127.0.0.1:3000', queryAuth: { param: 'bad param!' } },
      { id: 'bad-group', label: 'Bad', targetUrl: 'http://127.0.0.1:3000', group: 'a'.repeat(33) },
      { id: 'bad-icon', label: 'Bad', targetUrl: 'http://127.0.0.1:3000', icon: '123456789' },
      { id: 'bad-desc', label: 'Bad', targetUrl: 'http://127.0.0.1:3000', description: 'x'.repeat(161) },
      { id: 'bad-base', label: 'Bad', deviceEndpoint: { deviceId: 'dev-1', port: 3000, basePath: '//evil' } },
      { id: 'bad-query-base', label: 'Bad', deviceEndpoint: { deviceId: 'dev-1', port: 3000, basePath: '/x?a=1' } },
    ]
    for (const bad of invalidCases) {
      expect(webProxyTargetSchema.safeParse(bad).success).toBe(false)
    }

    // 4. 公开视图绝不透出敏感字段；管理接口与批量探活契约校验通过
    const pub = webProxyPublicTargetSchema.parse({
      id: 'grafana-ops',
      label: 'Grafana',
      kind: 'generic',
      mountPath: '/proxy/grafana-ops/',
      group: '可观测性',
      order: 10,
      icon: '📊',
      description: '集群指标看板',
      embedMode: 'external-only',
      directUrl: 'http://100.64.0.9:3000',
      queryAuth: { param: 'auth_token' },
      source: 'cluster',
      resolved: true,
      targetUrl: 'http://100.64.0.9:3000',
      deviceId: 'dev-ops',
      dshHome: '/home/alice/.dsh',
    })
    expect(pub).not.toHaveProperty('targetUrl')
    expect(pub).not.toHaveProperty('deviceId')
    expect(pub).not.toHaveProperty('dshHome')
    expect(pub.source).toBe('cluster')
    expect(pub.resolved).toBe(true)

    expect(
      webProxyTargetUpsertRequestSchema.safeParse({
        label: 'Grafana',
        kind: 'generic',
        deviceEndpoint: { deviceId: 'dev-ops', port: 3000 },
      }).success,
    ).toBe(true)

    expect(
      webProxyConfigTargetsResponseSchema.safeParse({
        targets: [{ ...extended, source: 'cluster', resolved: true, resolvedTargetUrl: 'https://100.64.0.9:3000/grafana' }],
      }).success,
    ).toBe(true)

    expect(
      webProxyBatchHealthResponseSchema.safeParse({
        checkedAt: '2026-12-31T08:00:00.000Z',
        results: [
          { id: 'grafana-ops', online: true, statusCode: 200, latencyMs: 5, checkedAt: '2026-12-31T08:00:00.000Z' },
        ],
      }).success,
    ).toBe(true)
  })
})
