import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  repairStarhiveSystemdUserUnits,
  stripDefaultTargetOrderingCycle,
} from './systemdUserUnitFix.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('stripDefaultTargetOrderingCycle', () => {
  it.each([
    {
      name: 'removes standalone After=default.target from starhive-tmux.service',
      input: [
        '[Unit]',
        'Description=starhive tmux server',
        'After=default.target',
        '',
        '[Service]',
        'Type=simple',
        'ExecStart=/usr/bin/tmux -L starhive2 -f /root/tmux.conf -D',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
      expectedChanged: true,
      expected: [
        '[Unit]',
        'Description=starhive tmux server',
        '',
        '[Service]',
        'Type=simple',
        'ExecStart=/usr/bin/tmux -L starhive2 -f /root/tmux.conf -D',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
    },
    {
      name: 'keeps other targets when After= mixes default.target and network-online.target',
      input: [
        '[Unit]',
        'Description=starhive custom',
        'After=default.target network-online.target',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
      expectedChanged: true,
      expected: [
        '[Unit]',
        'Description=starhive custom',
        'After=network-online.target',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
    },
    {
      name: 'leaves healthy starhive-broker.service untouched',
      input: [
        '[Unit]',
        'Description=starhive broker',
        'Wants=starhive-tmux.service',
        'After=starhive-tmux.service network-online.target',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
      expectedChanged: false,
      expected: undefined,
    },
    {
      name: 'leaves unit untouched when WantedBy does not include default.target',
      input: [
        '[Unit]',
        'Description=oneshot',
        'After=default.target',
        '',
        '[Install]',
        'WantedBy=timers.target',
        '',
      ].join('\n'),
      expectedChanged: false,
      expected: undefined,
    },
  ])('$name', ({ input, expectedChanged, expected }) => {
    const res = stripDefaultTargetOrderingCycle(input)
    expect(res.changed).toBe(expectedChanged)
    expect(res.content).toBe(expected ?? input)
  })
})

describe('repairStarhiveSystemdUserUnits', () => {
  it('repairs only starhive-*.service with cycle, runs daemon-reload once, and is idempotent', () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'starhive-systemd-fix-'))
    dirs.push(unitDir)

    const tmuxUnit = join(unitDir, 'starhive-tmux.service')
    const brokerUnit = join(unitDir, 'starhive-broker.service')
    const unrelatedUnit = join(unitDir, 'other-app.service')

    writeFileSync(
      tmuxUnit,
      '[Unit]\nDescription=starhive tmux server\nAfter=default.target\n\n[Install]\nWantedBy=default.target\n',
      { mode: 0o644 },
    )
    const brokerContent =
      '[Unit]\nDescription=starhive broker\nWants=starhive-tmux.service\nAfter=starhive-tmux.service network-online.target\n\n[Install]\nWantedBy=default.target\n'
    writeFileSync(brokerUnit, brokerContent, { mode: 0o644 })
    const unrelatedContent =
      '[Unit]\nDescription=other\nAfter=default.target\n\n[Install]\nWantedBy=default.target\n'
    writeFileSync(unrelatedUnit, unrelatedContent, { mode: 0o644 })

    const reload = vi.fn()
    const first = repairStarhiveSystemdUserUnits({ unitDir, runDaemonReload: reload })
    expect(first).toEqual({ repaired: ['starhive-tmux.service'], reloaded: true })
    expect(reload).toHaveBeenCalledTimes(1)

    const fixedTmux = readFileSync(tmuxUnit, 'utf8')
    expect(fixedTmux).not.toContain('After=default.target')
    expect(fixedTmux).toContain('WantedBy=default.target')
    expect(readFileSync(brokerUnit, 'utf8')).toBe(brokerContent)
    expect(readFileSync(unrelatedUnit, 'utf8')).toBe(unrelatedContent)

    // 幂等：二次调用不再修改也不触发 daemon-reload
    const second = repairStarhiveSystemdUserUnits({ unitDir, runDaemonReload: reload })
    expect(second).toEqual({ repaired: [], reloaded: false })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('returns empty result gracefully when unit directory does not exist', () => {
    const reload = vi.fn()
    const res = repairStarhiveSystemdUserUnits({
      unitDir: join(tmpdir(), `non-existent-systemd-${Date.now()}`),
      runDaemonReload: reload,
    })
    expect(res).toEqual({ repaired: [], reloaded: false })
    expect(reload).not.toHaveBeenCalled()
  })
})
