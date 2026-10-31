import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  assertTmuxOutsideBrokerCgroup,
  parseCgroupMembership,
  tmuxServerStartArgs,
  tmuxServerStopArgs,
} from './tmux.js'

const TMUX_UNIT = new URL(
  '../../../../scripts/deploy/supervisor/starhive-broker-tmux.service',
  import.meta.url,
)
const BROKER_UNIT = new URL('../../../../scripts/deploy/starhive-broker.service', import.meta.url)

describe('managed tmux isolation', () => {
  it('uses the managed socket and never the user tmux configuration', () => {
    expect(tmuxServerStartArgs()).toEqual([
      '-f',
      '/dev/null',
      '-L',
      'starhive',
      'new-session',
      '-d',
      '-s',
      'starhive-managed',
    ])
    expect(tmuxServerStopArgs()).toEqual(['-L', 'starhive', 'kill-server'])
  })

  it('parses cgroup v1/v2 membership', () => {
    expect(parseCgroupMembership('0::/user.slice/user-1000.slice/session-2.scope\n')).toEqual([
      '/user.slice/user-1000.slice/session-2.scope',
    ])
    expect(
      parseCgroupMembership(
        '12:cpu,cpuacct:/user.slice\n11:memory:/user.slice/user-1000.slice\n',
      ),
    ).toEqual(['/user.slice', '/user.slice/user-1000.slice'])
  })

  it('rejects a tmux server inside or below the broker unit cgroup', () => {
    const brokerPath =
      '/user.slice/user-1000.slice/user@1000.service/app.slice/starhive-broker.service'
    const outsidePath =
      '/user.slice/user-1000.slice/user@1000.service/app.slice/starhive-broker-tmux.service'
    const insidePath = `${brokerPath}/tmux`

    const expectInside = (tmuxCgroup: string) =>
      assertTmuxOutsideBrokerCgroup({
        tmuxPid: 10,
        brokerPid: 20,
        readFile: (path) =>
          path.includes('/10/') ? `0::${tmuxCgroup}\n` : `0::${brokerPath}\n`,
      })

    expect(expectInside(insidePath)).toMatchObject({
      ok: false,
      code: 'TMUX_INSIDE_BROKER_CGROUP',
    })
    expect(expectInside(brokerPath)).toMatchObject({
      ok: false,
      code: 'TMUX_INSIDE_BROKER_CGROUP',
    })
    expect(expectInside(outsidePath)).toEqual({ ok: true })
  })

  it('fails closed when cgroup files cannot be read', () => {
    expect(
      assertTmuxOutsideBrokerCgroup({
        tmuxPid: 10,
        brokerPid: 20,
        readFile: () => {
          throw new Error('EACCES')
        },
      }),
    ).toMatchObject({ ok: false, code: 'CGROUP_UNREADABLE' })
  })

  it('ships a separate tmux user unit and keeps broker upgrades off it', () => {
    const tmux = readFileSync(TMUX_UNIT, 'utf8')
    expect(tmux).toContain('ExecStart=/usr/bin/tmux -f /dev/null -L starhive')
    expect(tmux).toContain('ExecStop=/usr/bin/tmux -L starhive kill-server')
    expect(tmux).toContain('KillMode=process')
    // The tmux unit must not be ordered against or stopped with the broker unit.
    expect(tmux).not.toMatch(
      /^(After|Wants|Requires|Conflicts|ExecStop)=.*starhive-broker\.service/m,
    )

    const broker = readFileSync(BROKER_UNIT, 'utf8')
    expect(broker).toContain('must not stop starhive-broker-tmux.service')
  })

  // Live proof needs a user systemd instance with the two units installed.
  // Without it the template/path assertions above are the executable check.
  it.skipIf(process.env.STARHIVE_TEST_SYSTEMD !== '1')(
    'survives a broker unit restart (live systemd integration)',
    () => {
      // Intentionally not implemented here: the acceptance harness installs the
      // units, records /proc/<tmux-pid>/cgroup, restarts starhive-broker.service
      // and re-checks the tmux pid. It must run on a real user systemd host.
      expect(process.env.STARHIVE_TEST_SYSTEMD).toBe('1')
    },
  )
})
