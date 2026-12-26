import type { DeviceSummary } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  MANAGED_CHAT_ENGINES,
  engineState,
  modesForEngine,
  pickerEngines,
  readLastEngine,
  writeLastEngine,
} from './chatCache'
import { IMMEDIATE_MODE_ENGINES, modeOptions } from './composerUtils'

const makeDevice = (engines?: DeviceSummary['engines']): DeviceSummary => ({
  deviceId: 'dev-1',
  hostname: 'DEV-NODE',
  os: 'win32',
  arch: 'x64',
  version: '0.50.0',
  status: 'online',
  lastSeenAt: '2026-04-01T00:00:00.000Z',
  ...(engines !== undefined ? { engines } : {}),
})

describe('chatCache & composerUtils dsh 契约', () => {
  it('MANAGED_CHAT_ENGINES、pickerEngines 与 readLastEngine 完整支持 dsh', () => {
    expect(MANAGED_CHAT_ENGINES).toContain('dsh')

    const device = makeDevice({
      claude: { status: 'missing' },
      codex: { status: 'missing' },
      opencode: { status: 'missing' },
      dsh: { status: 'ready', activeVersion: '0.12.0' },
      agy: { status: 'ready', activeVersion: '1.5.0' },
    })

    expect(pickerEngines(device)).toEqual(['agy', 'claude', 'codex', 'opencode', 'dsh', 'omo'])
    expect(pickerEngines(device, new Set(['dsh']))).toEqual(['dsh'])
    expect(engineState(device, 'dsh')).toBe('ready')
    expect(engineState(makeDevice(), 'dsh')).toBe('missing')
    expect(engineState(makeDevice(), 'omo')).toBe('missing')

    writeLastEngine('dsh')
    expect(readLastEngine()).toBe('dsh')
    writeLastEngine('omo')
    expect(readLastEngine()).toBe('omo')
  })

  it('dsh 支持即时模式切换并具备完整中文模式文案', () => {
    expect(IMMEDIATE_MODE_ENGINES.has('dsh')).toBe(true)
    expect(IMMEDIATE_MODE_ENGINES.has('omo')).toBe(true)
    const omoOpts = modeOptions('omo', modesForEngine('omo'))
    expect(omoOpts.map(item => item.value)).toEqual(['read-only', 'auto', 'full-access'])
    expect(omoOpts.every(item => item.label !== item.value && item.description !== undefined)).toBe(true)
    const opts = modeOptions('dsh', modesForEngine('dsh'))
    expect(opts.map(item => item.value)).toEqual(['default', 'bypassPermissions'])
    expect(opts.map(item => item.label)).toEqual(['默认（逐项确认）', '全部放行'])
    expect(opts.every(item => item.label !== item.value && item.description !== undefined)).toBe(true)
  })
})
