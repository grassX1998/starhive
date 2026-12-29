import { describe, expect, it } from 'vitest'

import {
  authPrincipalSchema,
  buildDeviceLoginSigningPayload,
  desktopStatusResponseSchema,
  deviceLoginChallengeResponseSchema,
  gatewayInfoResponseSchema,
  joinRequestDataSchema,
  memberRecordSchema,
  workspaceApproveJoinRequestSchema,
  workspaceInviteRequestSchema,
  workspaceInviteResponseSchema,
  workspacePairStatusResponseSchema,
  workspacePairingTokenPayloadSchema,
  workspaceStatusResponseSchema,
} from './index.js'

const VALID_WS_ID = 'ws_abcdefghijklmnopqrstuvwxyz'
const VALID_PIN = `sha256//${'A'.repeat(43)}=`

describe('workspaceRest & Phase 0 auth schemas', () => {
  it('validates pairing token v2 payload and rejects legacy v1 and malformed serverPin', () => {
    const parsed = workspacePairingTokenPayloadSchema.parse({
      v: 2,
      workspaceId: VALID_WS_ID,
      endpoints: [{ host: '100.64.0.10', port: 8445, webPort: 8443 }],
      serverPin: VALID_PIN,
      inviteCode: 'invite-secret-1234',
      expiresAt: '2026-12-02T12:00:00.000Z',
    })
    expect(parsed.endpoints[0]?.port).toBe(8445)

    // Legacy v1 payload must be rejected
    expect(
      workspacePairingTokenPayloadSchema.safeParse({
        v: 1,
        workspaceId: VALID_WS_ID,
        endpoints: [{ host: '100.64.0.10', port: 8445, webPort: 8443 }],
        serverPin: VALID_PIN,
        inviteCode: 'invite-secret-1234',
        expiresAt: '2026-12-02T12:00:00.000Z',
      }).success,
    ).toBe(false)

    // All '=' must be rejected by strict spkiPinSchema
    expect(
      workspacePairingTokenPayloadSchema.safeParse({
        v: 2,
        workspaceId: VALID_WS_ID,
        endpoints: [{ host: '100.64.0.10', port: 8445 }],
        serverPin: `sha256//${'='.repeat(44)}`,
        inviteCode: 'invite-secret-1234',
        expiresAt: '2026-12-02T12:00:00.000Z',
      }).success,
    ).toBe(false)
  })

  it('restricts approve join request role to member and rejects legacy trusted/untrusted', () => {
    expect(workspaceApproveJoinRequestSchema.parse({})).toEqual({ role: 'member' })
    expect(workspaceApproveJoinRequestSchema.parse({ role: 'member', label: 'Node' })).toEqual({
      role: 'member',
      label: 'Node',
    })
    expect(workspaceApproveJoinRequestSchema.safeParse({ role: 'trusted' }).success).toBe(false)
    expect(workspaceApproveJoinRequestSchema.safeParse({ role: 'untrusted' }).success).toBe(false)
  })

  it('supports optional deviceKind on memberRecord and joinRequestData while rejecting invalid values', () => {
    const baseMember = {
      workspaceId: VALID_WS_ID,
      deviceId: 'dev-1',
      signPubKey: 'pub-sign',
      boxPubKey: 'pub-box',
      role: 'untrusted' as const,
      label: 'Pixel 9',
      approvedAt: '2026-12-02T10:00:00.000Z',
      approvedBy: 'dev-root',
      hlc: { pt: 1, lc: 0, nodeId: 'dev-root' },
    }
    expect(memberRecordSchema.parse(baseMember).deviceKind).toBeUndefined()
    expect(memberRecordSchema.parse({ ...baseMember, deviceKind: 'client' }).deviceKind).toBe(
      'client',
    )
    expect(memberRecordSchema.safeParse({ ...baseMember, deviceKind: 'mobile' }).success).toBe(
      false,
    )

    const baseJoin = {
      requestId: 'req-1',
      workspaceId: VALID_WS_ID,
      deviceId: 'dev-2',
      signPubKey: 'pub-sign',
      boxPubKey: 'pub-box',
      hostname: 'Pixel',
      os: 'android',
      arch: 'arm64',
      sasCode: '123456',
      inviteHash: 'a'.repeat(64),
      createdAt: '2026-12-02T10:00:00.000Z',
      expiresAt: '2026-12-02T11:00:00.000Z',
    }
    expect(joinRequestDataSchema.parse(baseJoin).deviceKind).toBeUndefined()
    expect(joinRequestDataSchema.parse({ ...baseJoin, deviceKind: 'client' }).deviceKind).toBe(
      'client',
    )
    expect(joinRequestDataSchema.safeParse({ ...baseJoin, deviceKind: 'bad' }).success).toBe(false)
  })

  it('builds canonical device login signing payload and rejects control characters', () => {
    const payload = buildDeviceLoginSigningPayload({
      workspaceId: VALID_WS_ID,
      deviceId: 'dev-android-1',
      nonce: 'nonce-123',
    })
    expect(payload).toBe(`starhive.ws.v1.webLogin\n${VALID_WS_ID}\ndev-android-1\nnonce-123`)

    expect(() =>
      buildDeviceLoginSigningPayload({
        workspaceId: VALID_WS_ID,
        deviceId: 'dev\n1',
        nonce: 'nonce-123',
      }),
    ).toThrow()
    expect(() =>
      buildDeviceLoginSigningPayload({
        workspaceId: VALID_WS_ID,
        deviceId: 'dev-1',
        nonce: 'a\0b',
      }),
    ).toThrow()
  })

  it('validates AuthPrincipal, gateway clientMode, device login challenge, and desktop status', () => {
    const principal = authPrincipalSchema.parse({
      kind: 'device',
      id: 'dev-android-1',
      role: 'member',
      authMethod: 'device-challenge',
      displayName: 'Pixel 9',
    })
    const gw = gatewayInfoResponseSchema.parse({
      version: '0.25.0',
      protocol: 1,
      startedAt: '2026-12-02T10:00:00.000Z',
      principal,
      clientMode: 'paired',
    })
    expect(gw.principal?.authMethod).toBe('device-challenge')
    expect(gw.clientMode).toBe('paired')

    const ch = deviceLoginChallengeResponseSchema.parse({
      challengeId: 'ch-1',
      nonce: 'nonce-abc',
      workspaceId: VALID_WS_ID,
      expiresAt: '2026-12-02T10:00:30.000Z',
    })
    expect(ch.workspaceId).toBe(VALID_WS_ID)

    const st = desktopStatusResponseSchema.parse({
      mode: 'unpaired',
      localBrokerAvailable: true,
      pairing: {
        phase: 'pending',
        requestId: 'req-1',
        sasCode: '482917',
        workspaceId: VALID_WS_ID,
        expiresAt: '2026-12-02T11:00:00.000Z',
      },
    })
    expect(st.pairing.phase).toBe('pending')

    expect(
      workspacePairStatusResponseSchema.parse({
        status: 'rejected',
        reason: 'sas mismatch',
      }).status,
    ).toBe('rejected')
  })

  it('strips unknown future fields on REST response schemas while keeping request schemas strict', () => {
    const invite = workspaceInviteResponseSchema.parse({
      workspaceId: VALID_WS_ID,
      inviteCode: 'invite-secret-1234',
      inviteHash: 'a'.repeat(64),
      expiresAt: '2026-12-02T12:00:00.000Z',
      lanEndpoints: [{ host: '192.168.1.10', port: 8445, webPort: 8443 }],
      futureRelayHint: { region: 'ap-east' },
    })
    expect(invite.inviteCode).toBe('invite-secret-1234')
    expect('futureRelayHint' in invite).toBe(false)

    const status = workspaceStatusResponseSchema.parse({
      workspaceId: VALID_WS_ID,
      deviceId: 'dev-1',
      role: 'member',
      canWrite: true,
      isRoot: false,
      configEpoch: 2,
      memberCount: 1,
      revokedCount: 0,
      pendingJoinCount: 0,
      members: [
        {
          deviceId: 'dev-1',
          label: 'MacBook',
          role: 'member',
          revoked: false,
          approvedAt: '2026-12-02T10:00:00.000Z',
          approvedBy: 'dev-root',
          futureMemberFlag: true,
        },
      ],
      pendingRequests: [],
      futureWorkspaceField: 'v2',
    })
    expect(status.members).toHaveLength(1)
    expect('futureWorkspaceField' in status).toBe(false)

    const gw = gatewayInfoResponseSchema.parse({
      version: '0.162.0',
      protocol: 1,
      startedAt: '2026-12-02T10:00:00.000Z',
      futureCapabilityBanner: 'enabled',
    })
    expect(gw.version).toBe('0.162.0')
    expect('futureCapabilityBanner' in gw).toBe(false)

    const desktop = desktopStatusResponseSchema.parse({
      mode: 'paired',
      localBrokerAvailable: true,
      pairing: { phase: 'idle', futurePhaseMeta: 1 },
      futureDesktopField: 'ok',
    })
    expect(desktop.mode).toBe('paired')
    expect('futureDesktopField' in desktop).toBe(false)

    // 请求入参 schema 仍保持 strict，拒绝未知字段注入
    expect(workspaceInviteRequestSchema.safeParse({ ttlMs: 60_000, injected: true }).success).toBe(
      false,
    )
  })
})
