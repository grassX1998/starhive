import { describe, expect, it } from 'vitest'

import {
  SUBSCRIPTION_ACCOUNT_ENGINES,
  accountQuotaSnapshotSchema,
  accountRuntimeSnapshotMapSchema,
  accountRuntimeSnapshotSchema,
  agentConfigSchema,
  effectiveAgentConfigSchema,
  isAccountSharedWithDevice,
  mergePreservedAgentConfigUnknownFields,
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
