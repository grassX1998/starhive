import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  assertTailnetConfig,
  convergeRelayAcl,
  findFreePort,
  hubPaths,
  isIpv4,
  main,
  mergeDerpRegions,
  mergeHubConfig,
  netPaths,
  parseDerpConfig,
  parseInitArgs,
  parsePolicyMigrateArgs,
  parseRelayArgs,
  renderAcl,
  renderDerpConfig,
  renderHeadscaleConfig,
  renderSshdDropin,
  switchHeadscaleConfigPolicyMode,
  systemdEscapeInstance,
  unitDerper,
  unitHeadscale,
  unitNetFront,
  unitNetTunnelTemplate,
  validateAcl,
  validateTailnetConfig,
  verifyTailscalePackage,
} from './install-net.mjs'

const SAMPLE_TAILNET = {
  controlUrl: 'https://control.hive.internal:8444',
  apiUrl: 'http://127.0.0.1:18080',
  apiKeyFile: 'state/headscale-api-key',
  user: 'starhive',
  bootstrapPin: 'sha256//AAAAbbbbCCCC+/=',
  controlHost: 'control.hive.internal',
  entries: [{ name: 'magpie', publicIp: '203.0.113.10', label: 'magpie' }],
  hubTailnetUrl: 'https://100.64.0.5:8443',
  hubPin: 'sha256//DDDDeeee=',
  tailscalePackage: 'tailscale.tgz',
  deviceTag: 'tag:starhive-device',
  adminTag: 'tag:starhive-admin',
}

const silentLogger = { info() {}, warn() {}, error() {} }

describe('parseInitArgs', () => {
  it('uses documented defaults', () => {
    const options = parseInitArgs([])
    expect(options.controlHost).toBe('control.hive.internal')
    expect(options.frontListen).toBe('127.0.0.1:18443')
    expect(options.initialRelayName).toBe('relay-1')
    expect(options.initialRelayDerpPort).toBe(10443)
    expect(options.initialRelayStunPort).toBe(3478)
    expect(options.httpPort).toBeUndefined()
    expect(options.dryRun).toBe(false)
  })

  it('accepts --key value and --key=value forms and explicit ports', () => {
    const options = parseInitArgs([
      '--http-port',
      '19080',
      '--grpc-port=19081',
      '--metrics-port',
      '19082',
      '--dry-run',
      '--rotate-api-key',
      '--initial-relay-name=relay-sg',
      '--initial-relay-ip',
      '198.51.100.20',
    ])
    expect([options.httpPort, options.grpcPort, options.metricsPort]).toEqual([19080, 19081, 19082])
    expect(options.dryRun).toBe(true)
    expect(options.rotateApiKey).toBe(true)
    expect(options.initialRelayName).toBe('relay-sg')
    expect(options.initialRelayIp).toBe('198.51.100.20')
  })

  it('rejects unknown options, positionals and invalid ports', () => {
    expect(() => parseInitArgs(['--bogus'])).toThrow(/unknown option/)
    expect(() => parseInitArgs(['stray'])).toThrow(/unexpected argument/)
    expect(() => parseInitArgs(['--http-port', '70000'])).toThrow(/invalid --http-port/)
  })

  it('returns undefined for --help', () => {
    expect(parseInitArgs(['--help'])).toBeUndefined()
  })
})

describe('parseRelayArgs', () => {
  it('requires alias and --public-ip', () => {
    expect(() => parseRelayArgs(['--public-ip', '203.0.113.10'])).toThrow(/requires <alias>/)
    expect(() => parseRelayArgs(['magpie'])).toThrow(/--public-ip/)
  })

  it('parses ports, region, label and ssh target', () => {
    const options = parseRelayArgs([
      'relay-sg',
      '--public-ip=198.51.100.20',
      '--ssh-target',
      'root@relay-sg-zt',
      '--derp-port',
      '443',
      '--stun-port=3478',
      '--region-id',
      '902',
      '--label',
      '新加坡',
      '--dry-run',
    ])
    expect(options).toMatchObject({
      alias: 'relay-sg',
      sshTarget: 'root@relay-sg-zt',
      publicIp: '198.51.100.20',
      derpPort: 443,
      stunPort: 3478,
      regionId: 902,
      label: '新加坡',
      dryRun: true,
    })
  })

  it('rejects a second positional and unknown flags', () => {
    expect(() => parseRelayArgs(['a', 'b', '--public-ip', '203.0.113.10'])).toThrow(/unexpected argument/)
    expect(() => parseRelayArgs(['a', '--public-ip', '203.0.113.10', '--nope'])).toThrow(/unknown option/)
  })
})

describe('path helpers', () => {
  it('derives net and hub layout', () => {
    const net = netPaths('/n')
    expect(net.config).toBe('/n/config.yaml')
    expect(net.frontCert).toBe('/n/front/control.crt')
    const hub = hubPaths('/h')
    expect(hub.apiKeyFile).toBe('/h/state/headscale-api-key')
    expect(hub.bootstrapDir).toBe('/h/state/net/bootstrap')
    expect(hub.gatewayMain).toBe('/h/current/main.mjs')
  })
})

describe('renderHeadscaleConfig', () => {
  const text = renderHeadscaleConfig({
    controlUrl: 'https://control.hive.internal:8444',
    httpPort: 18080,
    grpcPort: 18081,
    metricsPort: 18082,
    noiseKey: '/n/noise_private.key',
    dbPath: '/n/db.sqlite',
    derpPath: '/n/derp.yaml',
    aclPath: '/n/acl.json',
    socketPath: '/n/headscale.sock',
  })

  it('binds loopback only and points server_url at the control name', () => {
    expect(text).toContain('server_url: https://control.hive.internal:8444')
    expect(text).toContain('listen_addr: 127.0.0.1:18080')
    expect(text).toContain('grpc_listen_addr: 127.0.0.1:18081')
    expect(text).toContain('metrics_listen_addr: 127.0.0.1:18082')
  })

  it('disables public DERP, keeps the local derp.yaml, and leaves local DNS alone', () => {
    expect(text).toContain('  urls: []')
    expect(text).toContain('    - /n/derp.yaml')
    expect(text).toContain('  override_local_dns: false')
    expect(text).not.toContain('ip_prefixes')
  })

  it('places sqlite, noise key and policy under the net root', () => {
    expect(text).toContain('path: /n/db.sqlite')
    expect(text).toContain('private_key_path: /n/noise_private.key')
    expect(text).toContain('path: /n/acl.json')
  })
})

describe('ACL', () => {
  const acl = validateAcl(renderAcl({ user: 'starhive' }))

  it('owns all four tags by the tailnet user (policy v2 needs the trailing @)', () => {
    for (const tag of ['tag:starhive-hub', 'tag:starhive-device', 'tag:starhive-admin', 'tag:starhive-relay']) {
      expect(acl.tagOwners[tag]).toEqual(['starhive@'])
    }
  })

  it('limits devices to the hub on 8443 and gives admin full access', () => {
    expect(acl.acls).toContainEqual({ action: 'accept', src: ['tag:starhive-device'], dst: ['tag:starhive-hub:8443'] })
    expect(acl.acls).toContainEqual({
      action: 'accept',
      src: ['tag:starhive-device'],
      dst: ['tag:starhive-device:8445', 'tag:starhive-hub:8445'],
    })
    expect(acl.acls).toContainEqual({ action: 'accept', src: ['tag:starhive-admin'], dst: ['*:*'] })
  })

  it('lets relays see every node with minimal proto=icmp so derper --verify-clients works without exposing TCP/UDP', () => {
    const relayRule = acl.acls.find(rule => rule.src.includes('tag:starhive-relay'))
    expect(relayRule.proto).toBe('icmp')
    expect(relayRule.dst).toEqual([
      'tag:starhive-device:*',
      'tag:starhive-hub:*',
      'tag:starhive-admin:*',
      'tag:starhive-relay:*',
    ])
  })

  it('converges legacy wide relay rules and switches headscale config policy mode', () => {
    const legacy = JSON.parse(renderAcl({ user: 'starhive' }))
    delete legacy.acls.find(rule => rule.src.includes('tag:starhive-relay')).proto
    const converged = convergeRelayAcl(JSON.stringify(legacy))
    expect(converged.changed).toBe(true)
    const parsed = JSON.parse(converged.text)
    expect(parsed.acls.find(rule => rule.src.includes('tag:starhive-relay')).proto).toBe('icmp')

    const cfg = renderHeadscaleConfig({
      controlUrl: 'https://control.hive.internal:8444',
      httpPort: 18080,
      grpcPort: 18081,
      metricsPort: 18082,
      noiseKey: '/n/noise.key',
      dbPath: '/n/db.sqlite',
      derpPath: '/n/derp.yaml',
      aclPath: '/n/acl.json',
      socketPath: '/n/headscale.sock',
    })
    const dbCfg = switchHeadscaleConfigPolicyMode(cfg, 'database')
    expect(dbCfg).toContain('  mode: database')
    expect(dbCfg).not.toContain('  mode: file')
    expect(parsePolicyMigrateArgs(['--dry-run', '--no-systemd'])).toMatchObject({
      dryRun: true,
      noSystemd: true,
    })
  })

  it('lets the hub machine reach the relay egress proxy port only', () => {
    expect(acl.acls).toContainEqual({ action: 'accept', src: ['tag:starhive-hub'], dst: ['tag:starhive-relay:10808'] })
  })

  it('rejects a missing tag owner, a non-accept rule and HuJSON comments', () => {
    const broken = JSON.parse(renderAcl())
    delete broken.tagOwners['tag:starhive-relay']
    expect(() => validateAcl(JSON.stringify(broken))).toThrow(/missing tag:starhive-relay/)
    const denied = JSON.parse(renderAcl())
    denied.acls[0].action = 'deny'
    expect(() => validateAcl(JSON.stringify(denied))).toThrow(/accept/)
    expect(() => validateAcl('// comment\n{}')).toThrow(/not valid JSON/)
  })
})

describe('derp.yaml', () => {
  it('round-trips regions through render and parse', () => {
    const regions = [
      {
        regionId: 900,
        code: 'magpie',
        name: '上海',
        ip: '203.0.113.10',
        derpPort: 10443,
        stunPort: 3478,
        certName: 'sha256-raw:' + 'a'.repeat(64),
      },
      { regionId: 901, code: 'relay-sg', name: '新加坡', ip: '198.51.100.20', derpPort: 443 },
    ]
    const parsed = parseDerpConfig(renderDerpConfig(regions))
    expect(parsed).toEqual(regions)
  })

  it('renders lowercase keys and the sha256-raw cert pin (headscale v0.29 + IP-only DERP)', () => {
    const text = renderDerpConfig([
      {
        regionId: 900,
        code: 'magpie',
        name: '上海',
        ip: '203.0.113.10',
        derpPort: 10443,
        stunPort: 3478,
        certName: 'sha256-raw:' + 'b'.repeat(64),
      },
    ])
    expect(text).toContain('    regionid: 900')
    expect(text).toContain('    regioncode: magpie')
    expect(text).toContain('    nodes:')
    expect(text).toContain('        derpport: 10443')
    expect(text).toMatch(new RegExp(`\\n        certname: '?sha256-raw:${'b'.repeat(64)}'?\\n`))
    expect(text).not.toMatch(/RegionID|DERPPort|HostName/)
  })

  it('merges by regionId: replaces the matching region and keeps the others', () => {
    const existing = [
      { regionId: 900, name: 'magpie', ip: '203.0.113.10', derpPort: 10443 },
      { regionId: 901, name: 'relay-sg', ip: '198.51.100.20', derpPort: 443 },
    ]
    const merged = parseDerpConfig(
      mergeDerpRegions(existing, { regionId: 900, name: 'magpie', ip: '203.0.113.99', derpPort: 10443 }),
    )
    expect(merged).toHaveLength(2)
    expect(merged.find(region => region.regionId === 900).ip).toBe('203.0.113.99')
    expect(merged.find(region => region.regionId === 901).ip).toBe('198.51.100.20')
  })

  it('returns no regions for garbage input', () => {
    expect(parseDerpConfig('not: [valid')).toEqual([])
    expect(parseDerpConfig(undefined)).toEqual([])
  })
})

describe('systemd and sshd renderers', () => {
  it('renders the tunnel drop-in with the required restrictions and resets Match at the end', () => {
    const dropin = renderSshdDropin({ user: 'starhive-tunnel' })
    for (const line of [
      'Match User starhive-tunnel',
      'GatewayPorts clientspecified',
      'AllowTcpForwarding remote',
      'PermitListen 0.0.0.0:8444',
      'ClientAliveInterval 15',
      'ClientAliveCountMax 3',
      'PermitTTY no',
      'AllowAgentForwarding no',
      'X11Forwarding no',
    ]) {
      expect(dropin).toContain(line)
    }
    expect(dropin.trimEnd().split('\n').at(-1)).toBe('Match all')
  })

  it('renders headscale, net-front, derper units and the tunnel template', () => {
    expect(unitHeadscale({ binPath: '/n/headscale', configPath: '/n/config.yaml' })).toContain(
      'serve --config "/n/config.yaml"',
    )
    const front = unitNetFront({
      nodePath: '/usr/bin/node',
      gatewayMain: '/h/current/gateway/main.mjs',
      listen: '127.0.0.1:18443',
      certPath: '/n/front/control.crt',
      keyPath: '/n/front/control.key',
      upstreamPort: 18080,
      bootstrapDir: '/h/state/net/bootstrap',
    })
    expect(front).toContain('net-front --listen 127.0.0.1:18443')
    expect(front).toContain('--upstream 127.0.0.1:18080')
    expect(front).toContain('--bootstrap-dir "/h/state/net/bootstrap"')
    const derper = unitDerper({ publicIp: '203.0.113.10', derpPort: 10443, stunPort: 3478 })
    expect(derper).toContain('--hostname=203.0.113.10 --a=:10443')
    expect(derper).toContain('--stun-port=3478 --verify-clients')
    const tunnel = unitNetTunnelTemplate()
    expect(tunnel).toContain('EnvironmentFile=%h/.local/share/starhive-net/tunnels/%i.env')
    expect(tunnel).toContain('-R 0.0.0.0:${TUNNEL_PORT}:127.0.0.1:${FRONT_PORT}')
    expect(tunnel).toContain('ExitOnForwardFailure=yes')
    expect(tunnel).toContain('Restart=always')
    expect(tunnel).toContain('RestartSec=2')
    expect(tunnel).toMatch(/\[Unit\][\s\S]*?StartLimitIntervalSec=0[\s\S]*?\[Service\]/)
    expect(tunnel).toContain('-o ConnectTimeout=10')
    expect(tunnel).toContain('-o TCPKeepAlive=yes')
    expect(tunnel).toContain('-o ServerAliveInterval=10')
    expect(tunnel).toContain('-o ServerAliveCountMax=2')

    // 所有 user unit 均使用 WantedBy=default.target，严禁同时声明 After=default.target 形成开机依赖环
    const headscale = unitHeadscale({ binPath: '/n/headscale', configPath: '/n/config.yaml' })
    for (const unit of [headscale, front, tunnel]) {
      expect(unit).toContain('WantedBy=default.target')
      expect(unit).not.toMatch(/^\s*After=.*\bdefault\.target\b/m)
    }
  })

  it('escapes systemd instance names the way systemd-escape does', () => {
    expect(systemdEscapeInstance('magpie')).toBe('magpie')
    expect(systemdEscapeInstance('relay-sg')).toBe('relay\\x2dsg')
    expect(systemdEscapeInstance('a.b_c:d')).toBe('a.b_c:d')
    expect(systemdEscapeInstance('a/b')).toBe('a-b')
  })
})

describe('hub config.json tailnet merge', () => {
  it('keeps rev, params and publicUrl and replaces only tailnet', () => {
    const existing = {
      rev: 3,
      params: { heartbeatIntervalMs: 5000 },
      publicUrl: 'https://192.0.2.13:8443',
      tailnet: { controlUrl: 'https://old.example:8444' },
    }
    const merged = mergeHubConfig(existing, SAMPLE_TAILNET)
    expect(merged.rev).toBe(3)
    expect(merged.params).toEqual({ heartbeatIntervalMs: 5000 })
    expect(merged.publicUrl).toBe('https://192.0.2.13:8443')
    expect(merged.tailnet).toEqual(SAMPLE_TAILNET)
  })

  it('refuses to write a tailnet section that the gateway would reject', () => {
    expect(validateTailnetConfig({ ...SAMPLE_TAILNET, bootstrapPin: 'not-a-pin' })).toContain(
      'bootstrapPin must look like sha256//<base64>',
    )
    expect(validateTailnetConfig({ ...SAMPLE_TAILNET, controlHost: 'other.example' })).toContain(
      'controlUrl host must equal controlHost',
    )
    expect(validateTailnetConfig({ ...SAMPLE_TAILNET, entries: [] })).toContain('entries must be a non-empty array')
    expect(() => assertTailnetConfig({ ...SAMPLE_TAILNET, hubTailnetUrl: 'http://100.64.0.5:8443' })).toThrow(
      /refusing to write invalid tailnet config/,
    )
  })

  it('merges tailnet config cleanly and preserves existing publicUrl', () => {
    const merged = mergeHubConfig({ rev: 1, params: {}, publicUrl: 'https://192.0.2.13:8443' }, SAMPLE_TAILNET)
    expect(validateTailnetConfig(merged.tailnet)).toEqual([])
    expect(merged.tailnet).toMatchObject({
      controlUrl: 'https://control.hive.internal:8444',
      controlHost: 'control.hive.internal',
      hubTailnetUrl: 'https://100.64.0.5:8443',
      entries: [{ name: 'magpie', publicIp: '203.0.113.10', label: 'magpie' }],
      deviceTag: 'tag:starhive-device',
    })
    expect(merged.publicUrl).toBe('https://192.0.2.13:8443')
  })
})

describe('helpers', () => {
  it('validates IPv4 literals', () => {
    expect(isIpv4('203.0.113.10')).toBe(true)
    expect(isIpv4('256.0.0.1')).toBe(false)
    expect(isIpv4('2001:db8::1')).toBe(false)
    expect(isIpv4('example.com')).toBe(false)
  })

  it('finds a free port honoring the preferred value and skipping used/busy ones', async () => {
    expect(await findFreePort(18500, new Set(), async () => true)).toBe(18500)
    expect(await findFreePort(18500, new Set([18500]), async () => true)).toBe(18080)
    expect(await findFreePort(18500, new Set(), async port => port !== 18500)).toBe(18080)
  })

  it('finds a real loopback port by default', async () => {
    const port = await findFreePort()
    expect(Number.isInteger(port)).toBe(true)
    expect(port).toBeGreaterThanOrEqual(18080)
  })

  it('checks tailscale packages contain top-level tailscale and tailscaled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'install-net-tgz-'))
    try {
      const src = join(dir, 'src')
      mkdirSync(src)
      writeFileSync(join(src, 'tailscale'), 'x')
      writeFileSync(join(src, 'tailscaled'), 'y')
      const good = join(dir, 'good.tgz')
      execFileSync('tar', ['-czf', good, '-C', src, 'tailscale', 'tailscaled'])
      expect(() => verifyTailscalePackage(good)).not.toThrow()

      const nested = join(dir, 'nested.tgz')
      mkdirSync(join(src, 'tailscale_1.104.4_amd64'))
      writeFileSync(join(src, 'tailscale_1.104.4_amd64', 'tailscaled'), 'y')
      execFileSync('tar', ['-czf', nested, '-C', src, 'tailscale_1.104.4_amd64'])
      expect(() => verifyTailscalePackage(nested)).toThrow(/missing top-level tailscale/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('dry-run never writes', () => {
  let scratch
  let stdoutSpy

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'install-net-dry-'))
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    rmSync(scratch, { recursive: true, force: true })
  })

  it('init --dry-run prints the plan and leaves the net and hub roots untouched', async () => {
    const netRoot = join(scratch, 'net')
    const hubRoot = join(scratch, 'hub')
    const caDir = join(scratch, 'ca')
    const code = await main([
      'init',
      '--dry-run',
      '--net-root',
      netRoot,
      '--hub-root',
      hubRoot,
      '--ca-dir',
      caDir,
      '--hub-pin',
      'sha256//AAAAbbbb=',
      '--hub-tailnet-url',
      'https://100.64.0.5:8443',
      '--initial-relay-ip',
      '203.0.113.10',
    ])
    expect(code).toBe(0)
    expect(existsSync(netRoot)).toBe(false)
    expect(existsSync(hubRoot)).toBe(false)
    expect(readdirSync(scratch)).toEqual([])
  })

  it('relay add --dry-run succeeds without a hub config and writes nothing', async () => {
    const netRoot = join(scratch, 'net')
    const hubRoot = join(scratch, 'hub')
    const code = await main([
      'relay',
      'add',
      'magpie',
      '--public-ip',
      '203.0.113.10',
      '--dry-run',
      '--net-root',
      netRoot,
      '--hub-root',
      hubRoot,
      '--tunnel-key',
      join(scratch, 'tunnel_key'),
    ])
    expect(code).toBe(0)
    expect(existsSync(netRoot)).toBe(false)
    expect(existsSync(hubRoot)).toBe(false)
    expect(existsSync(join(scratch, 'tunnel_key'))).toBe(false)
  })

  it('reports usage errors with exit code 2 and unknown commands with 2', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(await main(['bogus'])).toBe(2)
      expect(await main(['relay', 'remove'])).toBe(2)
    } finally {
      stderrSpy.mockRestore()
    }
  })
})
