import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  checkHubRetirePreconditions,
  parseArgs,
  patchBrokerServiceForZeroHub,
  runMigrateToZeroHub,
} from './migrate-to-zero-hub.mjs'

const dirs = []
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop(), { recursive: true, force: true })
  }
})

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const SAMPLE_UNIT = `[Unit]
Description=starhive broker
Wants=starhive-tmux.service
After=starhive-tmux.service network-online.target

[Service]
Type=simple
ExecStart="/home/u/.local/share/starhive-broker2/runtime/node" "/home/u/.local/share/starhive-broker2/launcher.mjs" --root "/home/u/.local/share/starhive-broker2" -- run --root "/home/u/.local/share/starhive-broker2" --tmux-socket starhive2 --tmux-managed
Restart=always
`

describe('scripts/migrate-to-zero-hub.mjs', () => {
  it('parses subcommand, flags, and key=value options', () => {
    const parsed = parseArgs([
      'migrate',
      '--hub-root',
      '/tmp/hub',
      '--trusted=dev-a,dev-b',
      '--dry-run',
      '--force',
    ])
    expect(parsed.command).toBe('migrate')
    expect(parsed.values.get('hub-root')).toBe('/tmp/hub')
    expect(parsed.values.get('trusted')).toBe('dev-a,dev-b')
    expect(parsed.flags.has('dry-run')).toBe(true)
    expect(parsed.flags.has('force')).toBe(true)
  })

  it('patches starhive-broker.service ExecStart idempotently with --zero-hub', () => {
    const once = patchBrokerServiceForZeroHub(SAMPLE_UNIT)
    expect(once).toContain('--tmux-managed --zero-hub')
    const twice = patchBrokerServiceForZeroHub(once)
    expect(twice).toBe(once)
  })

  it('enforces all Hub retirement safety gates before stopping starhive-hub.service', () => {
    const hubRoot = makeTempDir('sh-gate-hub-')
    const brokerRoot = makeTempDir('sh-gate-broker-')
    const netDir = makeTempDir('sh-gate-net-')
    const systemdDir = makeTempDir('sh-gate-sd-')

    // 初始全部缺失
    const fail1 = checkHubRetirePreconditions({
      hubRoot,
      brokerRoot,
      netDir,
      systemdDir,
      brokerActive: false,
    })
    expect(fail1.ok).toBe(false)
    expect(fail1.errors.length).toBeGreaterThanOrEqual(3)

    // 写入 snapshot + 未加 --zero-hub 的 unit + Headscale config 但未迁出 key
    mkdirSync(join(brokerRoot, 'state', 'workspace'), { recursive: true })
    writeFileSync(join(brokerRoot, 'state', 'workspace', 'snapshot.json'), '{}')
    writeFileSync(join(systemdDir, 'starhive-broker.service'), SAMPLE_UNIT)
    writeFileSync(join(netDir, 'config.yaml'), 'listen_addr: 127.0.0.1:18080\n')
    const fail2 = checkHubRetirePreconditions({
      hubRoot,
      brokerRoot,
      netDir,
      systemdDir,
      brokerActive: true,
    })
    expect(fail2.ok).toBe(false)
    expect(fail2.errors.some(e => e.includes('--zero-hub'))).toBe(true)
    expect(fail2.errors.some(e => e.includes('headscale-api-key'))).toBe(true)

    // 全部就绪后通过
    writeFileSync(
      join(systemdDir, 'starhive-broker.service'),
      patchBrokerServiceForZeroHub(SAMPLE_UNIT),
    )
    writeFileSync(join(netDir, 'headscale-api-key'), 'key\n')
    writeFileSync(
      join(brokerRoot, 'state', 'tailnet-provider.json'),
      JSON.stringify({ kind: 'headscale', apiUrl: 'http://127.0.0.1:18080', apiKeyFile: join(netDir, 'headscale-api-key'), user: 'starhive' }),
    )
    const pass = checkHubRetirePreconditions({
      hubRoot,
      brokerRoot,
      netDir,
      systemdDir,
      brokerActive: true,
    })
    expect(pass.ok).toBe(true)
    expect(pass.errors).toEqual([])
  })

  it('executes switch-broker -> retire-hub -> rollback-hub cleanly without ever touching tmux or headscale', async () => {
    const hubRoot = makeTempDir('sh-flow-hub-')
    const brokerRoot = makeTempDir('sh-flow-broker-')
    const netDir = makeTempDir('sh-flow-net-')
    const systemdDir = makeTempDir('sh-flow-sd-')

    mkdirSync(join(brokerRoot, 'state', 'workspace'), { recursive: true })
    writeFileSync(join(brokerRoot, 'state', 'workspace', 'snapshot.json'), '{}')
    writeFileSync(
      join(brokerRoot, 'state', 'credentials.json'),
      JSON.stringify({ deviceId: 'dev-1', deviceSecret: 'sec', gatewayUrl: 'https://100.64.0.3:8443' }),
    )
    writeFileSync(join(systemdDir, 'starhive-broker.service'), SAMPLE_UNIT)
    writeFileSync(join(netDir, 'config.yaml'), 'listen_addr: 127.0.0.1:18080\n')
    writeFileSync(join(netDir, 'headscale-api-key'), 'detached-key\n')

    const calls = []
    const mockSystemctl = args => {
      calls.push(args.join(' '))
      if (args[0] === 'is-active' && args[1] === 'starhive-broker.service') return 'active'
      return ''
    }

    // 1. switch-broker --dry-run 不改文件
    expect(
      await runMigrateToZeroHub(
        ['switch-broker', '--broker-root', brokerRoot, '--systemd-dir', systemdDir, '--dry-run'],
        { execSystemctl: mockSystemctl },
      ),
    ).toBe(0)
    expect(readFileSync(join(systemdDir, 'starhive-broker.service'), 'utf8')).toBe(SAMPLE_UNIT)
    expect(calls).toEqual([])

    // 2. 真实 switch-broker（备份 unit + 加 --zero-hub + 开本地 Web + 仅重启 broker）
    expect(
      await runMigrateToZeroHub(
        [
          'switch-broker',
          '--broker-root',
          brokerRoot,
          '--systemd-dir',
          systemdDir,
          '--enable-web',
          '--web-bind',
          'tailnet',
          '--web-port',
          '8443',
        ],
        { execSystemctl: mockSystemctl },
      ),
    ).toBe(0)
    expect(readFileSync(join(systemdDir, 'starhive-broker.service'), 'utf8')).toContain('--zero-hub')
    expect(existsSync(join(brokerRoot, 'state', 'legacy-hub-backup', 'starhive-broker.service.bak'))).toBe(true)
    const nodeCfg = JSON.parse(readFileSync(join(brokerRoot, 'state', 'node-config.json'), 'utf8'))
    expect(nodeCfg.web).toEqual({ enabled: true, bind: 'tailnet', port: 8443 })
    expect(calls).toEqual(['daemon-reload', 'restart starhive-broker.service'])

    // 3. retire-hub（停用并禁用 starhive-hub.service，绝不动 tmux/headscale）
    calls.length = 0
    expect(
      await runMigrateToZeroHub(
        [
          'retire-hub',
          '--hub-root',
          hubRoot,
          '--broker-root',
          brokerRoot,
          '--net-dir',
          netDir,
          '--systemd-dir',
          systemdDir,
        ],
        { execSystemctl: mockSystemctl },
      ),
    ).toBe(0)
    expect(calls).toEqual(['is-active starhive-broker.service', 'disable --now starhive-hub.service'])
    expect(existsSync(join(brokerRoot, 'state', 'legacy-hub-backup', 'hub-retired.json'))).toBe(true)

    // 4. rollback-hub（恢复旧 unit 与 starhive-hub.service）
    calls.length = 0
    expect(
      await runMigrateToZeroHub(
        ['rollback-hub', '--broker-root', brokerRoot, '--systemd-dir', systemdDir],
        { execSystemctl: mockSystemctl },
      ),
    ).toBe(0)
    expect(readFileSync(join(systemdDir, 'starhive-broker.service'), 'utf8')).toBe(SAMPLE_UNIT)
    expect(calls).toEqual([
      'daemon-reload',
      'enable --now starhive-hub.service',
      'restart starhive-broker.service',
    ])
  })
})
