import { describe, expect, it } from 'vitest'

import {
  DEFAULT_ENGINE,
  DEFAULT_ENGINE_INSTALL_POLICY,
  ENGINE_INSTALL_POLICIES,
  ENGINE_LOCK,
  ENGINE_NAMES,
  ENGINE_PLATFORMS,
  engineStatusOf,
  getEngineLockEntry,
  isAllowedEngineTarballUrl,
  isManagedEngine,
  isSystemEngine,
  MANAGED_ENGINES,
  managedEngineNameSchema,
  SYSTEM_ENGINES,
  engineInstallPolicySchema,
  engineLockEntrySchema,
  engineStatusMapSchema,
  engineStatusSchema,
  enginesEnsureBodySchema,
  enginesStatusBodySchema,
  enginesUpdateSystemBodySchema,
  type EnginePlatform,
} from './index.js'

const expectedBins: Record<string, Partial<Record<EnginePlatform, string>>> = {
  codex: {
    'linux-x64': 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
    'darwin-arm64': 'package/vendor/aarch64-apple-darwin/bin/codex',
    'darwin-x64': 'package/vendor/x86_64-apple-darwin/bin/codex',
  },
  agy: {
    'linux-x64': 'antigravity',
    'darwin-arm64': 'antigravity',
    'darwin-x64': 'antigravity',
    'win32-x64': 'antigravity.exe',
  },
}

describe('ENGINE_LOCK（随签名 broker 制品发布）', () => {
  it('覆盖全部内置锁表引擎 × 对应平台（agy 含 win32-x64，dsh 走 npm-package 无内置锁表）', () => {
    expect(ENGINE_NAMES).toEqual(['agy', 'codex', 'dsh'])
    expect(DEFAULT_ENGINE).toBe('agy')
    expect(MANAGED_ENGINES).toEqual(['codex', 'dsh'])
    expect(SYSTEM_ENGINES).toEqual(['agy'])
    expect(ENGINE_PLATFORMS).toEqual(['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64'])
    expect(Object.keys(ENGINE_LOCK)).toEqual(['agy', 'codex'])
    expect(Object.keys(ENGINE_LOCK.agy)).toEqual([...ENGINE_PLATFORMS])
    expect(Object.keys(ENGINE_LOCK.codex)).toEqual(['linux-x64', 'darwin-arm64', 'darwin-x64'])
    expect(getEngineLockEntry('codex', 'win32-x64')).toBeUndefined()
    expect(getEngineLockEntry('dsh', 'linux-x64')).toBeUndefined()
    expect(getEngineLockEntry('agy', 'win32-x64')).toEqual(ENGINE_LOCK.agy['win32-x64'])
  })

  it('托管/系统引擎判定与 schema', () => {
    expect(isManagedEngine('codex')).toBe(true)
    expect(isManagedEngine('dsh')).toBe(true)
    expect(isManagedEngine('agy')).toBe(false)
    expect(isSystemEngine('agy')).toBe(true)
    expect(isSystemEngine('codex')).toBe(false)
    expect(isSystemEngine('dsh')).toBe(false)
    expect(managedEngineNameSchema.safeParse('agy').success).toBe(false)
    expect(managedEngineNameSchema.safeParse('opencode').success).toBe(false)
    expect(managedEngineNameSchema.safeParse('omo').success).toBe(false)
    expect(managedEngineNameSchema.safeParse('dsh').success).toBe(true)
    expect(
      engineStatusOf(
        {
          codex: { status: 'missing' },
        },
        'dsh',
      ),
    ).toEqual({ status: 'missing' })
  })

  it.each(
    ENGINE_NAMES.flatMap(engine =>
      ENGINE_PLATFORMS.flatMap(platform =>
        getEngineLockEntry(engine, platform) !== undefined ? ([[engine, platform] as const]) : [],
      ),
    ),
  )('%s@%s 字段齐全且可被 schema 校验', (engine, platform) => {
    const entry = getEngineLockEntry(engine, platform)!
    expect(engineLockEntrySchema.safeParse(entry).success).toBe(true)
    expect(entry.bin).toBe(expectedBins[engine]![platform])
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(entry.unpackedSize).toBeGreaterThan(0)
    expect(entry.integrity).toMatch(/^(sha512|sha256)-[A-Za-z0-9+/]+={0,2}$/)
    expect(isAllowedEngineTarballUrl(engine, entry.tarballUrl)).toBe(true)
  })

  it('按引擎隔离官方 tarball 白名单', () => {
    expect(isAllowedEngineTarballUrl('codex', ENGINE_LOCK.agy['linux-x64'].tarballUrl)).toBe(false)
    expect(isAllowedEngineTarballUrl('agy', ENGINE_LOCK.codex['linux-x64'].tarballUrl)).toBe(false)
    expect(isAllowedEngineTarballUrl('agy', ENGINE_LOCK.agy['linux-x64'].tarballUrl)).toBe(true)
  })

  it('拒绝非 registry URL、错误 integrity、绝对/含 .. 的 bin', () => {
    const entry = ENGINE_LOCK.codex['linux-x64']
    expect(
      engineLockEntrySchema.safeParse({ ...entry, tarballUrl: 'https://evil.example/x.tgz' })
        .success,
    ).toBe(false)
    expect(engineLockEntrySchema.safeParse({ ...entry, integrity: 'sha1-abc' }).success).toBe(false)
    expect(
      engineLockEntrySchema.safeParse({
        ...entry,
        integrity: `sha512-${'A'.repeat(80)}`,
      }).success,
    ).toBe(false)
    expect(engineLockEntrySchema.safeParse({ ...entry, bin: '/abs/path' }).success).toBe(false)
    expect(engineLockEntrySchema.safeParse({ ...entry, bin: '../escape' }).success).toBe(false)
    const { bin: _bin, ...missingBin } = entry
    expect(engineLockEntrySchema.safeParse(missingBin).success).toBe(false)
  })
})

describe('引擎安装状态与策略', () => {
  it('engineStatus 使用 activeVersion/targetVersion，失败保留旧版本', () => {
    expect(
      engineStatusSchema.safeParse({
        status: 'ready',
        activeVersion: '2.1.330',
        targetVersion: '2.1.330',
      }).success,
    ).toBe(true)
    expect(
      engineStatusSchema.safeParse({
        status: 'installing',
        activeVersion: '2.1.320',
        targetVersion: '2.1.330',
        progress: 0.62,
      }).success,
    ).toBe(true)
    expect(
      engineStatusSchema.safeParse({
        status: 'failed',
        activeVersion: '2.1.320',
        targetVersion: '2.1.330',
        error: '下载超时',
      }).success,
    ).toBe(true)
    expect(engineStatusSchema.safeParse({ status: 'ready', version: '2.1.330' }).success).toBe(
      false,
    )
    expect(engineStatusSchema.safeParse({ status: 'installing', progress: 1.2 }).success).toBe(false)
  })

  it('engineStatusMap 要求 codex 键，并静默 strip 旧节点上报的 opencode / omo 键', () => {
    const parsed = engineStatusMapSchema.safeParse({
      codex: { status: 'missing' },
      opencode: { status: 'installing', progress: 0 },
      omo: { status: 'ready', activeVersion: '5.1.193' },
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data).toEqual({ codex: { status: 'missing' } })
      expect('opencode' in parsed.data).toBe(false)
      expect('omo' in parsed.data).toBe(false)
    }
    expect(engineStatusMapSchema.safeParse({}).success).toBe(false)
  })

  it('engineStatusMap.agy 可选；缺失按 missing', () => {
    const managed = {
      codex: { status: 'missing' },
    } as const
    const withAgy = { ...managed, agy: { status: 'ready', activeVersion: '1.5.14' } } as const
    expect(engineStatusMapSchema.safeParse(withAgy).success).toBe(true)
    expect(engineStatusOf(managed, 'agy')).toEqual({ status: 'missing' })
    expect(engineStatusOf(withAgy, 'agy')).toEqual({ status: 'ready', activeVersion: '1.5.14' })
    expect(engineStatusOf(undefined, 'agy')).toBeUndefined()
  })

  it('engines.ensure 支持全部四个托管引擎，并拒绝未知字段或未知引擎', () => {
    expect(enginesEnsureBodySchema.safeParse({ engine: 'codex', version: '0.172.0' }).success).toBe(
      true,
    )
    expect(enginesEnsureBodySchema.safeParse({ engine: 'agy', version: '1.5.18' }).success).toBe(
      true,
    )
    expect(
      enginesEnsureBodySchema.safeParse({
        engine: 'agy',
        version: '1.5.18',
        lockEntry: ENGINE_LOCK.agy['linux-x64'],
      }).success,
    ).toBe(true)
    expect(
      enginesEnsureBodySchema.safeParse({
        engine: 'codex',
        version: '0.172.0',
        lock: ENGINE_LOCK.codex['linux-x64'],
      }).success,
    ).toBe(false)
    expect(enginesEnsureBodySchema.safeParse({ engine: 'gemini', version: '1' }).success).toBe(false)
  })

  it('engines.status 事件 body', () => {
    const status = {
      engines: {
        codex: { status: 'failed', error: '下载超时' },
      },
    }
    expect(enginesStatusBodySchema.safeParse(status).success).toBe(true)
    expect(enginesStatusBodySchema.safeParse({ engines: {} }).success).toBe(false)
  })

  it('engines.updateSystem 接受全部三个统一引擎并拒绝已下线或未知引擎', () => {
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'agy' }).success).toBe(true)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'codex' }).success).toBe(true)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'dsh' }).success).toBe(true)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'opencode' }).success).toBe(false)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'omo' }).success).toBe(false)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'unknown' }).success).toBe(false)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'agy', extra: true }).success).toBe(
      false,
    )
  })

  it('安装策略 auto / manual / off，默认 auto', () => {
    expect(ENGINE_INSTALL_POLICIES).toEqual(['auto', 'manual', 'off'])
    expect(DEFAULT_ENGINE_INSTALL_POLICY).toBe('auto')
    expect(engineInstallPolicySchema.safeParse('auto').success).toBe(true)
    expect(engineInstallPolicySchema.safeParse('always').success).toBe(false)
  })
})
