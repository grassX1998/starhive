import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  DEFAULT_PEER_PORT,
  DEFAULT_WEB_PORT,
  buildBrokerHelloBody,
  certBootstrapRequestSchema,
  hasMeshV1,
  peerDirectoryDocumentSchema,
  projectDeviceSummaryWithoutMesh,
  projectLegacyDeviceSummary,
  signedPeerDirectorySchema,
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

  it('projects mesh fields out of DeviceSummary for non-mesh and legacy Web clients', () => {
    const summary: DeviceSummary = {
      deviceId: 'dev-1',
      hostname: 'dev-wsl',
      os: 'linux',
      arch: 'x64',
      version: '0.1.0',
      status: 'online',
      lastSeenAt: '2026-11-25T15:00:00.000Z',
      peerPort: 8445,
      webEnabled: true,
      webBind: 'loopback',
      webPort: 8443,
      linkMode: 'local',
    }

    const withoutMesh = projectDeviceSummaryWithoutMesh(summary)
    expect(withoutMesh.peerPort).toBeUndefined()
    expect(withoutMesh.webEnabled).toBeUndefined()
    expect(withoutMesh.linkMode).toBeUndefined()

    const legacy = projectLegacyDeviceSummary(summary)
    expect('peerPort' in legacy).toBe(false)
    expect('webEnabled' in legacy).toBe(false)
    expect('linkMode' in legacy).toBe(false)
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
})
