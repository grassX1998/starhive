import { describe, expect, it } from 'vitest'

import {
  ACCOUNT_LEND_ERROR_CODES,
  ERROR_CODES,
  SENSITIVE_PEER_RPC_OPS,
  SUBSCRIPTION_ACCOUNT_ENGINES,
  accountLendResponseSchema,
  accountQuotaSnapshotSchema,
  accountRuntimeSnapshotMapSchema,
  accountRuntimeSnapshotSchema,
  agentConfigSchema,
  buildBrokerHeartbeatBody,
  buildBrokerHelloBody,
  deviceSummarySchema,
  effectiveAgentConfigSchema,
  isAccountSharedWithDevice,
  isUiOp,
  mergePreservedAgentConfigUnknownFields,
  normalizeQuotaSnapshotAt,
  parseBrokerFrame,
  parseBrokerResponse,
  parseStoredAgentConfig,
  quotaWindowSchema,
  resolveAgentConfig,
  subscriptionAccountConfigSchema,
  subscriptionAccountsSchema,
  validateAgentConfig,
  type AgentConfig,
} from './index.js'

const CREATED_AT = '2027-01-02T00:00:00.000Z'

function makeAccountInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'acc_a1b2c3d4e5f6',
    engine: 'agy',
    label: '主力 Google Pro',
    hostDeviceId: 'dev-host-1',
    enabled: true,
    createdAt: CREATED_AT,
    ...overrides,
  }
}

function makeBaseConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 1,
    updatedAt: CREATED_AT,
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'subscription' },
      dsh: { enabled: true, authMode: 'provider' },
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    deviceOverrides: {},
    ...overrides,
  }
}

describe('subscription accounts schema (AC-1)', () => {
  it('仅覆盖 agy/codex，默认 storageKind=managed 且 sharedTo=all', () => {
    expect(SUBSCRIPTION_ACCOUNT_ENGINES).toEqual(['agy', 'codex'])
    const parsed = subscriptionAccountConfigSchema.parse(makeAccountInput())
    expect(parsed.storageKind).toBe('managed')
    expect(parsed.sharedTo).toBe('all')
    expect(isAccountSharedWithDevice(parsed, 'dev-other')).toBe(true)

    const scoped = subscriptionAccountConfigSchema.parse(
      makeAccountInput({
        id: 'acc_9876543210ab',
        engine: 'codex',
        storageKind: 'host-home',
        sharedTo: ['dev-peer-1'],
        maxConcurrent: 4,
        accountEmail: 'user@example.com',
        identityFingerprint: '0123456789abcdef',
      }),
    )
    expect(scoped.storageKind).toBe('host-home')
    expect(isAccountSharedWithDevice(scoped, 'dev-host-1')).toBe(true)
    expect(isAccountSharedWithDevice(scoped, 'dev-peer-1')).toBe(true)
    expect(isAccountSharedWithDevice(scoped, 'dev-peer-2')).toBe(false)
  })

  it.each([
    ['unsupported engine dsh', { engine: 'dsh' }],
    ['path traversal id', { id: '../acc_12345678' }],
    ['uppercase id', { id: 'acc_ABCDEF12' }],
    ['too short id', { id: 'acc_1234' }],
    ['invalid fingerprint', { identityFingerprint: 'not-16-hex' }],
    ['forbidden refresh_token', { refresh_token: 'rt_leak' }],
    ['forbidden access_token', { access_token: 'at_leak' }],
    ['forbidden token', { token: 'tok_leak' }],
    ['forbidden secret', { secret: 'sec_leak' }],
    ['forbidden keySecret', { keySecret: { secretId: 's1' } }],
  ])('严格拒绝非法或含密钥字段: %s', (_case, patch) => {
    const res = subscriptionAccountConfigSchema.safeParse(makeAccountInput(patch))
    expect(res.success).toBe(false)
  })

  it('拒绝重复 account id', () => {
    const dup = subscriptionAccountsSchema.safeParse([
      makeAccountInput({ id: 'acc_duplicate1' }),
      makeAccountInput({ id: 'acc_duplicate1', label: '重复账号' }),
    ])
    expect(dup.success).toBe(false)
  })

  it('缺省 accounts 时完全兼容存量配置，且有 accounts 时经 resolveAgentConfig 与 stored 保留未知字段', () => {
    const legacy = makeBaseConfig()
    expect(agentConfigSchema.safeParse(legacy).success).toBe(true)
    expect(validateAgentConfig(legacy)).toEqual({ ok: true })
    const legacyEff = resolveAgentConfig(legacy, 'dev-1')
    expect(legacyEff.accounts).toBeUndefined()
    expect(effectiveAgentConfigSchema.safeParse(legacyEff).success).toBe(true)

    const acc = subscriptionAccountConfigSchema.parse(makeAccountInput())
    const withAccounts = makeBaseConfig({ accounts: [acc] })
    expect(validateAgentConfig(withAccounts)).toEqual({ ok: true })
    const eff = resolveAgentConfig(withAccounts, 'dev-1')
    expect(eff.accounts).toEqual([acc])

    const futureRaw = {
      ...withAccounts,
      accounts: [{ ...acc, futureFlag: 'keep-me' }],
    }
    const parsedStored = parseStoredAgentConfig(futureRaw)
    expect(parsedStored.ok).toBe(true)
    if (parsedStored.ok) {
      expect(parsedStored.hasUnknownFields).toBe(true)
      const merged = mergePreservedAgentConfigUnknownFields(parsedStored.config, futureRaw)
      const mergedAccounts = merged.accounts as Array<Record<string, unknown>>
      expect(mergedAccounts[0]?.futureFlag).toBe('keep-me')
    }
  })
})

describe('accountRuntime schemas', () => {
  it('校验 quotaWindow / accountQuotaSnapshot / accountRuntimeSnapshot 并拒绝未知键', () => {
    const window = quotaWindowSchema.parse({
      key: '5h:gemini',
      label: '5小时',
      scope: 'gemini',
      usedPercent: 35,
      windowMinutes: 300,
      resetsAtMs: 1_800_000_000_000,
    })
    const quota = accountQuotaSnapshotSchema.parse({
      state: 'ok',
      plan: 'pro',
      windows: [window],
      checkedAtMs: 1_799_990_000_000,
    })
    const runtime = accountRuntimeSnapshotSchema.parse({
      accountId: 'acc_a1b2c3d4e5f6',
      engine: 'agy',
      authState: 'ok',
      accountEmail: 'user@example.com',
      identityFingerprint: '0123456789abcdef',
      quota,
      activeSessions: 2,
      updatedAtMs: 1_799_990_000_000,
    })
    expect(accountRuntimeSnapshotMapSchema.parse({ [runtime.accountId]: runtime })).toEqual({
      [runtime.accountId]: runtime,
    })
    expect(
      accountRuntimeSnapshotSchema.safeParse({ ...runtime, access_token: 'leak' }).success,
    ).toBe(false)
    expect(
      quotaWindowSchema.safeParse({ ...window, usedPercent: 101 }).success,
    ).toBe(false)
  })
})

describe('account mesh Peer RPC schemas (AC-4)', () => {
  it('注册 account.lend / account.status / account.revoke 与精确错误码且不暴露到 /ws/ui', () => {
    for (const code of ACCOUNT_LEND_ERROR_CODES) {
      expect(ERROR_CODES).toContain(code)
    }
    expect(SENSITIVE_PEER_RPC_OPS.has('account.lend')).toBe(true)
    expect(isUiOp('account.lend')).toBe(false)
    expect(isUiOp('account.status')).toBe(false)
    expect(isUiOp('account.revoke')).toBe(false)

    const lendReq = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'req-1',
        op: 'account.lend',
        body: { accountId: 'acc_a1b2c3d4e5f6', engine: 'agy', minValidMs: 60_000 },
      }),
    )
    expect(lendReq.ok).toBe(true)

    const statusReq = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'req-2',
        op: 'account.status',
        body: { accountId: 'acc_a1b2c3d4e5f6', forceQuotaRefresh: true },
      }),
    )
    expect(statusReq.ok).toBe(true)

    const revokeReq = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'req-3',
        op: 'account.revoke',
        body: { accountId: 'acc_a1b2c3d4e5f6', reason: 'unshared' },
      }),
    )
    expect(revokeReq.ok).toBe(true)
  })

  it('account.lend 响应严格禁止任何层级的 refresh_token 字段', () => {
    const validAgy = parseBrokerResponse(
      'account.lend',
      JSON.stringify({
        t: 'res',
        id: '1',
        ok: true,
        body: {
          engine: 'agy',
          tokenPayloadJson: JSON.stringify({ token: { access_token: 'ya29.ok', expiry: '2027-01-02T12:00:00Z' } }),
          expiresAtMs: 1_800_000_000_000,
          waitedMs: 0,
        },
      }),
    )
    expect(validAgy.ok).toBe(true)

    const leakyAgy = accountLendResponseSchema.safeParse({
      engine: 'agy',
      tokenPayloadJson: JSON.stringify({
        token: { access_token: 'ya29.ok', refresh_token: '1//leaked' },
      }),
      expiresAtMs: 1_800_000_000_000,
      waitedMs: 0,
    })
    expect(leakyAgy.success).toBe(false)

    const leakyCodex = accountLendResponseSchema.safeParse({
      engine: 'codex',
      tokens: {
        access_token: 'eyJ.ok.sig',
        refresh_token: 'rt_leaked',
      },
      expiresAtMs: 1_800_000_000_000,
      waitedMs: 0,
    })
    expect(leakyCodex.success).toBe(false)
  })

  it('hello / heartbeat / metrics.update / DeviceSummary 可选携带轻量 accounts 快照，且支持过 resetsAtMs 内存归零', () => {
    const baseMetrics = {
      cpuLoad: { load1: 0.1, load5: 0.2, load15: 0.3 },
      mem: { totalBytes: 1024, usedBytes: 512 },
      disk: { totalBytes: 2048, usedBytes: 1024 },
      uptimeSec: 120,
    }
    const snap = {
      accountId: 'acc_a1b2c3d4e5f6',
      engine: 'codex' as const,
      authState: 'ok' as const,
      activeSessions: 2,
      updatedAtMs: 1_800_000_000_000,
      quota: {
        state: 'ok' as const,
        checkedAtMs: 1_800_000_000_000,
        windows: [
          {
            key: '5h',
            label: '5h',
            usedPercent: 95,
            windowMinutes: 300,
            resetsAtMs: 1_800_000_050_000,
          },
        ],
      },
    }

    const hello = buildBrokerHelloBody([], {
      protocol: 1,
      version: '1.0.0',
      hostname: 'node-a',
      os: 'linux',
      arch: 'x64',
      accounts: [snap],
    })
    expect(hello.accounts).toHaveLength(1)

    const hb = buildBrokerHeartbeatBody([], { metrics: baseMetrics, accounts: [snap] })
    expect(hb.accounts?.[0]?.activeSessions).toBe(2)

    const metricsEvt = parseBrokerFrame(
      JSON.stringify({ t: 'evt', op: 'metrics.update', body: { metrics: baseMetrics, accounts: [snap] } }),
    )
    expect(metricsEvt.ok).toBe(true)

    const summary = deviceSummarySchema.safeParse({
      deviceId: 'dev-a',
      hostname: 'node-a',
      os: 'linux',
      arch: 'x64',
      version: '1.0.0',
      status: 'online',
      lastSeenAt: null,
      accounts: [snap],
    })
    expect(summary.success).toBe(true)

    // 内存过 resetsAtMs 自动归零且不修改原始快照
    const beforeReset = normalizeQuotaSnapshotAt(snap.quota, 1_800_000_040_000)
    expect(beforeReset.windows[0]?.usedPercent).toBe(95)
    const afterReset = normalizeQuotaSnapshotAt(snap.quota, 1_800_000_050_000)
    expect(afterReset.windows[0]?.usedPercent).toBe(0)
    expect(snap.quota.windows[0]?.usedPercent).toBe(95)
  })
})
