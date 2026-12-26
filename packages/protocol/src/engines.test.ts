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
  claude: {
    'linux-x64': 'package/claude',
    'darwin-arm64': 'package/claude',
    'darwin-x64': 'package/claude',
  },
  codex: {
    'linux-x64': 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
    'darwin-arm64': 'package/vendor/aarch64-apple-darwin/bin/codex',
    'darwin-x64': 'package/vendor/x86_64-apple-darwin/bin/codex',
  },
  opencode: {
    'linux-x64': 'package/bin/opencode',
    'darwin-arm64': 'package/bin/opencode',
    'darwin-x64': 'package/bin/opencode',
  },
  agy: {
    'linux-x64': 'antigravity',
    'darwin-arm64': 'antigravity',
    'darwin-x64': 'antigravity',
    'win32-x64': 'antigravity.exe',
  },
  omo: {
    'linux-x64': 'omo',
    'darwin-arm64': 'omo',
    'darwin-x64': 'omo',
    'win32-x64': 'omo.exe',
  },
}

describe('ENGINE_LOCK（随签名 broker 制品发布）', () => {
  it('覆盖全部内置锁表引擎 × 对应平台（agy/omo 含 win32-x64，dsh 走系统 CLI 无内置锁表）', () => {
    expect(ENGINE_NAMES).toEqual(['agy', 'claude', 'codex', 'opencode', 'dsh', 'omo'])
    expect(DEFAULT_ENGINE).toBe('agy')
    expect(MANAGED_ENGINES).toEqual(['claude', 'codex', 'opencode', 'dsh', 'omo'])
    expect(SYSTEM_ENGINES).toEqual(['agy'])
    expect(ENGINE_PLATFORMS).toEqual(['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64'])
    expect(Object.keys(ENGINE_LOCK)).toEqual(['agy', 'claude', 'codex', 'opencode', 'omo'])
    expect(Object.keys(ENGINE_LOCK.agy)).toEqual([...ENGINE_PLATFORMS])
    expect(Object.keys(ENGINE_LOCK.omo!)).toEqual([...ENGINE_PLATFORMS])
    for (const engine of ['claude', 'codex', 'opencode'] as const) {
      expect(Object.keys(ENGINE_LOCK[engine])).toEqual(['linux-x64', 'darwin-arm64', 'darwin-x64'])
      expect(getEngineLockEntry(engine, 'win32-x64')).toBeUndefined()
    }
    expect(getEngineLockEntry('dsh', 'linux-x64')).toBeUndefined()
    expect(getEngineLockEntry('agy', 'win32-x64')).toEqual(ENGINE_LOCK.agy['win32-x64'])
    expect(getEngineLockEntry('omo', 'linux-x64')).toEqual(ENGINE_LOCK.omo?.['linux-x64'])
    expect(getEngineLockEntry('omo', 'win32-x64')).toEqual(ENGINE_LOCK.omo?.['win32-x64'])
  })

  it('托管/系统引擎判定与 schema', () => {
    expect(isManagedEngine('claude')).toBe(true)
    expect(isManagedEngine('dsh')).toBe(true)
    expect(isManagedEngine('omo')).toBe(true)
    expect(isManagedEngine('agy')).toBe(false)
    expect(isSystemEngine('agy')).toBe(true)
    expect(isSystemEngine('codex')).toBe(false)
    expect(isSystemEngine('dsh')).toBe(false)
    expect(isSystemEngine('omo')).toBe(false)
    expect(managedEngineNameSchema.safeParse('agy').success).toBe(false)
    expect(managedEngineNameSchema.safeParse('opencode').success).toBe(true)
    expect(managedEngineNameSchema.safeParse('dsh').success).toBe(true)
    expect(managedEngineNameSchema.safeParse('omo').success).toBe(true)
    expect(
      isAllowedEngineTarballUrl(
        'omo',
        'https://github.com/code-yeongyu/oh-my-openagent/releases/download/v5.1.193/omo-linux-x64',
      ),
    ).toBe(true)
    expect(isAllowedEngineTarballUrl('omo', 'https://get.omo.dev/channels/latest')).toBe(true)
    expect(isAllowedEngineTarballUrl('omo', 'https://evil.example.com/omo')).toBe(false)
    expect(
      engineStatusOf(
        {
          claude: { status: 'ready' },
          codex: { status: 'missing' },
          opencode: { status: 'missing' },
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
    expect(isAllowedEngineTarballUrl('claude', ENGINE_LOCK.agy['linux-x64'].tarballUrl)).toBe(false)
    expect(isAllowedEngineTarballUrl('agy', ENGINE_LOCK.claude['linux-x64'].tarballUrl)).toBe(false)
    expect(isAllowedEngineTarballUrl('agy', ENGINE_LOCK.agy['linux-x64'].tarballUrl)).toBe(true)
  })

  it('拒绝非 registry URL、错误 integrity、绝对/含 .. 的 bin', () => {
    const entry = ENGINE_LOCK.claude['linux-x64']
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

  it('engineStatusMap 要求三引擎键齐全', () => {
    const all = {
      claude: { status: 'ready', activeVersion: '2.1.330' },
      codex: { status: 'missing' },
      opencode: { status: 'installing', progress: 0 },
    }
    expect(engineStatusMapSchema.safeParse(all).success).toBe(true)
    expect(engineStatusMapSchema.safeParse({ claude: all.claude }).success).toBe(false)
  })

  it('engineStatusMap.agy 可选；缺失按 missing', () => {
    const managed = {
      claude: { status: 'ready', activeVersion: '2.1.330' },
      codex: { status: 'missing' },
      opencode: { status: 'missing' },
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
        claude: { status: 'ready', activeVersion: '2.1.330' },
        codex: { status: 'failed', error: '下载超时' },
        opencode: { status: 'missing' },
      },
    }
    expect(enginesStatusBodySchema.safeParse(status).success).toBe(true)
    expect(enginesStatusBodySchema.safeParse({ engines: {} }).success).toBe(false)
  })

  it('engines.updateSystem 接受全部四个统一系统引擎并拒绝未知引擎', () => {
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'agy' }).success).toBe(true)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'claude' }).success).toBe(true)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'codex' }).success).toBe(true)
    expect(enginesUpdateSystemBodySchema.safeParse({ engine: 'opencode' }).success).toBe(true)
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
