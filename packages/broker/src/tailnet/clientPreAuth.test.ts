import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  TAG_CLIENT,
  type BrokerRequestFrame,
  type DeviceSummary,
} from '@starhive/protocol'
import type { MeshUiHub, PeerRouter } from '@starhive/web-server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectLanIpv4Hosts } from '../mesh/localWebHelpers.js'
import { createZeroHubWebController } from '../mesh/zeroHubWebController.js'
import { dispatchMeshRequest, isMeshRpcOp } from '../rpc/meshHandlers.js'
import {
  collectPairingEndpoints,
  decodePairingToken,
  encodePairingToken,
} from '../workspace/pairing.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { ensureWorkspaceSelfSignedTls } from '../workspace/tls.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  computeCaSha256Base64Url,
  resolveTailnetControlMetadata,
} from './clientPreAuth.js'
import {
  BrokerHeadscaleClient,
  MAX_PRE_AUTH_KEY_TTL_MS,
} from './headscaleClient.js'
import { BrokerTailnetPolicyService } from './policyService.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('BrokerHeadscaleClient.createPreAuthKey', () => {
  it('enforces reusable=false, clamps TTL <= 15m, resolves user id once, and never logs key', async () => {
    const dir = makeTempDir('starhive-hs-preauth-')
    const apiKeyFile = join(dir, 'api-key')
    writeFileSync(apiKeyFile, 'hs-secret-api-key\n', 'utf8')

    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = []
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url)
      const method = init?.method ?? 'GET'
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined
      calls.push({ method, url: urlStr, ...(body !== undefined ? { body } : {}) })
      if (urlStr.includes('/api/v1/user?name=starhive')) {
        return new Response(JSON.stringify({ users: [{ id: '42', name: 'starhive' }] }), {
          status: 200,
        })
      }
      if (urlStr.endsWith('/api/v1/preauthkey')) {
        return new Response(
          JSON.stringify({
            preAuthKey: {
              id: '99',
              key: 'hskey-super-secret-one-time-token',
              reusable: false,
              ephemeral: false,
              used: false,
              expiration: '2026-12-23T13:15:00.000Z',
              aclTags: [TAG_CLIENT],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    })

    const logs: string[] = []
    const logger = {
      debug: (m: string) => logs.push(m),
      info: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(m),
      error: (m: string) => logs.push(m),
    }
    const client = new BrokerHeadscaleClient({
      apiUrl: 'http://127.0.0.1:18080',
      apiKeyFile,
      user: 'starhive',
      fetchImpl: fetchMock,
      logger,
    })

    // 拒绝 reusable: true
    await expect(
      client.createPreAuthKey({ aclTags: [TAG_CLIENT], reusable: true }),
    ).rejects.toThrow(/reusable/)

    // TTL 超过 15 分钟会被钳制在 <= 15 分钟内
    const before = Date.now()
    const issued = await client.createPreAuthKey({
      ttlMs: 24 * 60 * 60_000,
      aclTags: [TAG_CLIENT],
    })
    expect(issued.key).toBe('hskey-super-secret-one-time-token')
    expect(issued.reusable).toBe(false)
    expect(issued.aclTags).toEqual([TAG_CLIENT])

    const postCall = calls.find(c => c.method === 'POST')
    expect(postCall?.body?.user).toBe('42')
    expect(postCall?.body?.reusable).toBe(false)
    expect(postCall?.body?.ephemeral).toBe(false)
    expect(postCall?.body?.aclTags).toEqual([TAG_CLIENT])
    const expMs = Date.parse(String(postCall?.body?.expiration))
    expect(expMs - before).toBeLessThanOrEqual(MAX_PRE_AUTH_KEY_TTL_MS + 5_000)

    // 第二次调用命中 userId 缓存，不再请求 /api/v1/user
    await client.createPreAuthKey({ aclTags: [TAG_CLIENT], ttlMs: 60_000 })
    expect(calls.filter(c => c.url.includes('/api/v1/user'))).toHaveLength(1)
    expect(logs.join('\n')).not.toContain('hskey-super-secret-one-time-token')
  })
})

describe('tailnet.issueClientPreAuthKey RPC & control metadata resolution', () => {
  it('resolves control metadata from state/config.json + bootstrap ca.crt and locks aclTags to tag:starhive-client', async () => {
    const root = makeTempDir('starhive-preauth-root-')
    const home = makeTempDir('starhive-preauth-home-')
    const stateDir = join(root, 'state')
    const bootstrapDir = join(stateDir, 'net', 'bootstrap')
    mkdirSync(bootstrapDir, { recursive: true })

    const identity = generateDeviceIdentity()
    const tlsMat = ensureWorkspaceSelfSignedTls({
      stateDir,
      identity,
      extraIps: ['203.0.113.10'],
    })
    writeFileSync(join(bootstrapDir, 'ca.crt'), tlsMat.caPem, 'utf8')
    const controlPin = `sha256//${'X'.repeat(43)}=`
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({
        tailnet: {
          controlUrl: 'https://control.hive.internal:8444',
          controlHost: 'control.hive.internal',
          bootstrapPin: controlPin,
          entries: [{ name: 'relay-1', publicIp: '203.0.113.10' }],
        },
      }),
      'utf8',
    )

    const resolved = resolveTailnetControlMetadata({ root, home })
    expect(resolved).toEqual({
      controlHost: 'control.hive.internal',
      controlIp: '203.0.113.10',
      controlPort: 8444,
      controlPin,
      caSha256: computeCaSha256Base64Url(tlsMat.caPem),
    })

    const createPreAuthKey = vi.fn(async () => ({
      id: '101',
      key: 'hskey-issued-for-android-secret',
      reusable: false,
      ephemeral: false,
      used: false,
      expiration: '2026-12-23T13:15:00.000Z',
      aclTags: [TAG_CLIENT],
    }))
    const logs: string[] = []
    const roleMap: Record<string, 'root' | 'member' | 'revoked' | 'unknown'> = {
      'dev-root': 'root',
      'dev-member': 'member',
      'dev-revoked': 'revoked',
      'dev-stranger': 'unknown',
    }
    const workspace = {
      getRoleOf: (id: string) => roleMap[id] ?? 'unknown',
      isTrustedRole: (id: string) => roleMap[id] === 'root' || roleMap[id] === 'member',
      getConfig: () => undefined,
    } as unknown as WorkspaceRuntime

    const policyService = new BrokerTailnetPolicyService({
      root,
      home,
      selfDeviceId: 'dev-root',
      hostname: 'node-root',
      client: { user: 'starhive', createPreAuthKey } as unknown as BrokerHeadscaleClient,
      listDevices: () => [] as DeviceSummary[],
      workspace,
      logger: {
        debug: m => logs.push(m),
        info: m => logs.push(m),
        warn: m => logs.push(m),
        error: m => logs.push(m),
      },
    })

    expect(isMeshRpcOp('tailnet.issueClientPreAuthKey', false)).toBe(false)
    expect(isMeshRpcOp('tailnet.issueClientPreAuthKey', true)).toBe(true)

    const frame: BrokerRequestFrame = {
      t: 'req',
      id: 'r-preauth',
      op: 'tailnet.issueClientPreAuthKey',
      body: { ttlMs: 600_000 },
    }

    // 活跃 member 节点允许调用，且强制锁定 tag:starhive-client
    const res = (await dispatchMeshRequest(frame, {
      negotiated: ['mesh.v1'],
      projects: null,
      localUsage: null,
      peerDeviceId: 'dev-member',
      peerRole: 'member',
      isRemote: true,
      tailnetPolicy: policyService,
      workspace,
    })) as Record<string, unknown>

    expect(res).toMatchObject({
      controlHost: 'control.hive.internal',
      controlIp: '203.0.113.10',
      controlPort: 8444,
      controlPin,
      caSha256: computeCaSha256Base64Url(tlsMat.caPem),
      preAuthKey: 'hskey-issued-for-android-secret',
    })
    expect(createPreAuthKey).toHaveBeenCalledWith({
      ttlMs: 600_000,
      aclTags: [TAG_CLIENT],
      reusable: false,
      ephemeral: false,
    })
    // 严禁把 preAuthKey 写入日志
    expect(logs.join('\n')).not.toContain('hskey-issued-for-android-secret')

    // 已吊销与未入域节点一律拒绝
    for (const badId of ['dev-revoked', 'dev-stranger']) {
      await expect(
        dispatchMeshRequest(frame, {
          negotiated: ['mesh.v1'],
          projects: null,
          localUsage: null,
          peerDeviceId: badId,
          peerRole: roleMap[badId],
          isRemote: true,
          tailnetPolicy: policyService,
          workspace,
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }
  })
})

describe('starhive-pair-v2 codec, LAN filtering & createWorkspaceInvite', () => {
  const serverPin = `sha256//${'A'.repeat(43)}=`
  const otherPin = `sha256//${'B'.repeat(43)}=`

  it('encodes/decodes pair-v2 (omitting identical webServerPin), preserves v1 compatibility, and prioritizes LAN endpoints', () => {
    const v2Token = encodePairingToken({
      v: 2,
      workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
      endpoints: [{ host: '100.64.0.2', port: 8445, webPort: 8443 }],
      lanEndpoints: [{ host: '192.168.1.20', port: 8445, webPort: 8443 }],
      serverPin,
      webServerPin: serverPin,
      inviteCode: 'AbCdEf0123456789-_AbCd',
      expiresAt: '2026-12-23T13:00:00.000Z',
      tn: {
        h: 'control.hive.internal',
        ip: '203.0.113.10',
        p: 8444,
        pin: otherPin,
        ca: 'C'.repeat(43),
        k: 'hskey-0123456789abcdef',
      },
    })
    expect(v2Token.startsWith('starhive-pair-v2:')).toBe(true)
    const decodedV2 = decodePairingToken(v2Token)
    expect(decodedV2.v).toBe(2)
    expect(decodedV2.webServerPin).toBeUndefined()
    expect(collectPairingEndpoints(decodedV2).map(e => e.host)).toEqual([
      '192.168.1.20',
      '100.64.0.2',
    ])

    // 彻底移除 starhive-pair-v1 后：v1 前缀与伪装 v2 前缀的 v1 载荷均须拒绝
    const legacyV1Encoded = Buffer.from(
      JSON.stringify({
        v: 1,
        workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
        endpoints: [{ host: '100.64.0.2', port: 8445 }],
        serverPin,
        inviteCode: 'AbCdEf0123456789-_AbCd',
        expiresAt: '2026-12-23T13:00:00.000Z',
      }),
      'utf8',
    ).toString('base64url')
    expect(() => decodePairingToken(`starhive-pair-v1:${legacyV1Encoded}`)).toThrow(
      /invalid pairing token prefix/,
    )
    expect(() => decodePairingToken(`starhive-pair-v2:${legacyV1Encoded}`)).toThrow(
      /invalid pairing token schema/,
    )
  })

  it('filters loopback, tailnet 100.64/10, link-local and docker interfaces in collectLanIpv4Hosts', () => {
    const ips = collectLanIpv4Hosts({
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
      docker0: [{ address: '198.51.100.1', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '198.51.100.1/24' }],
      tailscale0: [{ address: '100.64.0.2', netmask: '255.192.0.0', family: 'IPv4', mac: '', internal: false, cidr: '100.64.0.2/10' }],
      eth0: [
        { address: '169.254.1.2', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '169.254.1.2/16' },
        { address: '192.168.1.100', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '192.168.1.100/24' },
      ],
      wlan0: [{ address: '10.0.0.88', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '10.0.0.88/24' }],
    })
    expect(ips).toEqual(['192.168.1.100', '10.0.0.88'])
  })

  it('assembles pair-v2 with remote tailnet-admin preAuthKey and degrades gracefully on RPC failure', async () => {
    const root = makeTempDir('starhive-invite-ctrl-')
    const workspace = {
      root,
      workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
      deviceId: 'dev-local',
      isTrusted: true,
      issueInviteCode: () => ({
        workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
        inviteCode: 'AbCdEf0123456789-_AbCd',
        inviteHash: 'hash123',
        expiresAt: '2026-12-23T13:00:00.000Z',
      }),
    } as unknown as WorkspaceRuntime

    const routerRequest = vi.fn(async () => ({
      controlHost: 'control.hive.internal',
      controlIp: '203.0.113.10',
      controlPort: 8444,
      controlPin: otherPin,
      caSha256: 'C'.repeat(43),
      preAuthKey: 'hskey-remote-issued-key',
      expiresAt: '2026-12-23T13:00:00.000Z',
    }))
    const router = {
      selfDeviceId: 'dev-local',
      hasCap: (id: string, cap: string) => id === 'dev-admin' && cap === 'tailnet-admin',
      listSummaries: () => [
        { deviceId: 'dev-admin', status: 'online', caps: ['tailnet-admin'] },
      ],
      request: routerRequest,
    } as unknown as PeerRouter

    const ctrl = createZeroHubWebController({
      workspace,
      agentConfig: null,
      directReleases: null,
      router,
      uiHub: {} as MeshUiHub,
      getPairingAdvertiseInfo: () => ({
        endpoints: [{ host: '100.64.0.2', port: 8445, webPort: 8443 }],
        lanEndpoints: [{ host: '192.168.1.20', port: 8445, webPort: 8443 }],
        serverPin,
        webServerPin: serverPin,
      }),
    })

    const invite = await ctrl.createWorkspaceInvite(600_000)
    expect(invite.pairingToken?.startsWith('starhive-pair-v2:')).toBe(true)
    expect(invite.tailnetBootstrapWarning).toBeUndefined()
    const parsed = decodePairingToken(invite.pairingToken!)
    expect(parsed.v).toBe(2)
    if (parsed.v === 2) {
      expect(parsed.tn).toEqual({
        h: 'control.hive.internal',
        ip: '203.0.113.10',
        p: 8444,
        pin: otherPin,
        ca: 'C'.repeat(43),
        k: 'hskey-remote-issued-key',
      })
      expect(parsed.lanEndpoints).toEqual([{ host: '192.168.1.20', port: 8445, webPort: 8443 }])
      expect(parsed.webServerPin).toBeUndefined()
    }
    expect(routerRequest).toHaveBeenCalledWith(
      'dev-admin',
      'tailnet.issueClientPreAuthKey',
      { ttlMs: 600_000 },
      5_000,
    )

    // 签发失败时安全降级，不阻断邀请码生成，并附带非敏感中文诊断提示
    routerRequest.mockRejectedValueOnce(new Error('headscale offline'))
    const degraded = await ctrl.createWorkspaceInvite()
    expect(degraded.pairingToken?.startsWith('starhive-pair-v2:')).toBe(true)
    expect(degraded.tailnetBootstrapWarning).toContain('仅支持局域网')
    const parsedDegraded = decodePairingToken(degraded.pairingToken!)
    expect(parsedDegraded.v).toBe(2)
    if (parsedDegraded.v === 2) {
      expect(parsedDegraded.tn).toBeUndefined()
      expect(parsedDegraded.lanEndpoints).toEqual([{ host: '192.168.1.20', port: 8445, webPort: 8443 }])
    }

    // 现网 ACL 缺少 tag:starhive-client 时给出精准排查提示
    routerRequest.mockRejectedValueOnce(
      new Error('invalid tag: tag:starhive-client is not defined in tagOwners'),
    )
    const degradedAcl = await ctrl.createWorkspaceInvite()
    expect(degradedAcl.tailnetBootstrapWarning).toContain('tag:starhive-client')
  })

  it('degrades to plain invite code with warn log when pairing advertise or token encoding throws', async () => {
    const issued = {
      workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
      inviteCode: 'plain-invite-code-1',
      inviteHash: 'f'.repeat(64),
      expiresAt: '2026-12-23T13:00:00.000Z',
    }
    const workspace = {
      root: makeTempDir('starhive-ctrl-degrade-'),
      isTrusted: true,
      isRoot: false,
      issueInviteCode: () => issued,
    } as unknown as WorkspaceRuntime
    const router = {
      selfDeviceId: 'dev-local',
      hasCap: () => false,
      listSummaries: () => [],
      request: vi.fn(),
    } as unknown as PeerRouter
    const warn = vi.fn()
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }

    // 1. getPairingAdvertiseInfo 抛错时降级返回纯文本邀请码
    const ctrlThrowAdv = createZeroHubWebController({
      workspace,
      agentConfig: null,
      directReleases: null,
      router,
      uiHub: {} as MeshUiHub,
      logger,
      getPairingAdvertiseInfo: () => {
        throw new Error('network interface probe failed')
      },
    })
    const res1 = await ctrlThrowAdv.createWorkspaceInvite()
    expect(res1).toEqual(issued)
    expect(res1.pairingToken).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('network interface probe failed')
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(issued.inviteCode)

    // 2. encodePairingToken 因非法 serverPin 抛错时降级返回纯文本邀请码
    const ctrlBadPin = createZeroHubWebController({
      workspace,
      agentConfig: null,
      directReleases: null,
      router,
      uiHub: {} as MeshUiHub,
      logger,
      getPairingAdvertiseInfo: () => ({
        endpoints: [{ host: '100.64.0.2', port: 8445, webPort: 8443 }],
        serverPin: 'invalid-pin',
      }),
    })
    const res2 = await ctrlBadPin.createWorkspaceInvite()
    expect(res2).toEqual(issued)
    expect(res2.pairingToken).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(2)
  })
})
