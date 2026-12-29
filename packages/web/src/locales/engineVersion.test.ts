import { describe, expect, it } from 'vitest'

import { AGENT_UI } from './agent'
import {
  SYSTEM_ENGINE_VERSION,
  SYSTEM_ENGINE_VERSION_LABEL,
  formatEngineVersionLabel,
  isSystemEngineVersion,
} from './engineVersion'

describe('engineVersion 格式化工具', () => {
  it.each<[string | null | undefined, string, boolean]>([
    ['0.12.0', 'v0.12.0', false],
    ['v0.12.0', 'v0.12.0', false],
    ['V0.12.0', 'v0.12.0', false],
    ['  v1.2.3-beta.1  ', 'v1.2.3-beta.1', false],
    [SYSTEM_ENGINE_VERSION, SYSTEM_ENGINE_VERSION_LABEL, true],
    ['SYSTEM', SYSTEM_ENGINE_VERSION_LABEL, true],
    ['  System  ', SYSTEM_ENGINE_VERSION_LABEL, true],
    ['latest', 'latest', false],
    ['alpha', 'alpha', false],
    ['  canary  ', 'canary', false],
    ['', '', false],
    ['   ', '', false],
    [undefined, '', false],
    [null, '', false],
  ])('formatEngineVersionLabel(%j) => %j (isSystem=%s)', (input, expected, expectedSystem) => {
    expect(formatEngineVersionLabel(input)).toBe(expected)
    expect(isSystemEngineVersion(input)).toBe(expectedSystem)
  })
})

describe('AGENT_UI 引擎版本文案契约（防止 vsystem / 孤立 v）', () => {
  it('system 模式文案统一展示本机自管且不含 vsystem', () => {
    const texts = [
      AGENT_UI.enginesV2.builtinLock('system'),
      AGENT_UI.enginesV2.currentLock('system'),
      AGENT_UI.enginesV2.applyDone('DeepSeek Harness', 'system'),
      AGENT_UI.enginesV2.resetDone('DeepSeek Harness', 'system'),
      AGENT_UI.engines.systemHint('DeepSeek Harness', 'system'),
      AGENT_UI.engines.targetVersionTag('system'),
      AGENT_UI.engines.syncToVersion('system'),
      AGENT_UI.engines.statusSystemMissingHint('system'),
      AGENT_UI.engines.updateSystemToast('alpha', 'DeepSeek Harness', 'system'),
    ]
    for (const text of texts) {
      expect(text).not.toMatch(/vsystem/i)
    }

    expect(AGENT_UI.enginesV2.builtinLock('system')).toBe('内置锁 本机自管')
    expect(AGENT_UI.enginesV2.currentLock('system')).toBe('当前目标版本 本机自管')
    expect(AGENT_UI.enginesV2.resetDone('DeepSeek Harness', 'system')).toBe(
      'DeepSeek Harness 已恢复内置锁定版本 本机自管，在线设备已开始同步',
    )
    expect(AGENT_UI.engines.systemHint('DeepSeek Harness', 'system')).toContain('当前目标 本机自管')
    expect(AGENT_UI.engines.targetVersionTag('system')).toBe('目标 本机自管')
    expect(AGENT_UI.engines.syncToVersion('system')).toBe('同步 本机自管')
    expect(AGENT_UI.engines.statusSystemMissingHint('system')).toBe(
      '尚未下发安装，可点击右侧「安装」由 Broker 一键部署',
    )
    expect(AGENT_UI.engines.updateSystemToast('alpha', 'DeepSeek Harness', 'system')).toBe(
      '已向 alpha 下发安装 DeepSeek Harness',
    )
  })

  it('常规 semver 与空串退化分支格式正确', () => {
    expect(AGENT_UI.enginesV2.builtinLock('0.12.0')).toBe('内置锁 v0.12.0')
    expect(AGENT_UI.enginesV2.latestNpm('v1.2.3')).toBe('官方最新 v1.2.3')
    expect(AGENT_UI.enginesV2.upgradeToLatest('2.0.0')).toBe('升级到 v2.0.0 并同步')
    expect(AGENT_UI.engines.targetVersionTag('0.12.0')).toBe('目标 v0.12.0')
    expect(AGENT_UI.engines.syncToVersion('0.12.0')).toBe('同步 v0.12.0')
    expect(AGENT_UI.engines.statusSystemMissingHint('0.12.0')).toBe(
      '尚未下发安装，可点击「安装」由 Broker 部署 v0.12.0',
    )

    // 空串退化为无版本分支，避免孤立 v
    expect(AGENT_UI.enginesV2.builtinLock('')).toBe('内置锁')
    expect(AGENT_UI.enginesV2.currentLock('')).toBe('当前目标版本')
    expect(AGENT_UI.enginesV2.upgradeToLatest('')).toBe('升级到最新并同步')
    expect(AGENT_UI.engines.systemHint('DeepSeek Harness', '')).not.toContain('当前目标')
    expect(AGENT_UI.engines.targetVersionTag('')).toBe('目标')
    expect(AGENT_UI.engines.syncToVersion('')).toBe('同步')
    expect(AGENT_UI.engines.statusSystemMissingHint('')).toBe(
      '尚未下发安装，可点击右侧「安装」由 Broker 一键部署',
    )
  })
})
