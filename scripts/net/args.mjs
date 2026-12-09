import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  DEFAULT_CA_DIR,
  DEFAULT_CONTROL_HOST,
  DEFAULT_CONTROL_PORT,
  DEFAULT_DERP_PORT,
  DEFAULT_FRONT_LISTEN,
  DEFAULT_HUB_ROOT,
  DEFAULT_HUB_TUNNEL_PORT,
  DEFAULT_NET_ROOT,
  DEFAULT_REGION_ID,
  DEFAULT_STUN_PORT,
  DEFAULT_TAILNET_USER,
  DEFAULT_TAILSCALE_PACKAGE,
  DEFAULT_TUNNEL_KEY,
  DEFAULT_TUNNEL_USER,
  DNS_NAME_PATTERN,
  PIN_PATTERN,
  PORT_PROBE_BASE,
} from './constants.mjs'
import { expandHome } from '../lib/common.mjs'
import { assertHttpsOrigin } from './templates.mjs'

export const USAGE = `Usage:
  node scripts/install-net.mjs init [options]
  node scripts/install-net.mjs relay add <alias> [options]
  node scripts/install-net.mjs policy migrate-db [options]
  node scripts/install-net.mjs macos [options]

init options:
  --net-root <dir>             网络数据目录（默认 ${DEFAULT_NET_ROOT}）
  --broker-root <dir>          broker 节点数据目录（默认 ${DEFAULT_HUB_ROOT}；兼容 --hub-root）
  --hub-root <dir>             --broker-root 的兼容别名
  --ca-dir <dir>               私有 CA 目录（默认 ${DEFAULT_CA_DIR}）
  --control-host <name>        控制面 TLS 名字（默认 ${DEFAULT_CONTROL_HOST}）
  --control-url <url>          设备使用的控制面 URL（默认 https://<control-host>:8444）
  --http-port <port>           headscale HTTP 端口（默认探测空闲回环端口）
  --grpc-port <port>           headscale gRPC 端口（默认探测空闲回环端口）
  --metrics-port <port>        headscale metrics 端口（默认探测空闲回环端口）
  --front-listen <host:port>   net-front 监听（默认 ${DEFAULT_FRONT_LISTEN}）
  --user <name>                headscale 用户名（默认 ${DEFAULT_TAILNET_USER}）
  --hub-tailnet-url <url>      节点 tailnet 地址（默认读本机 tailscale status）
  --hub-pin <sha256//...>      节点证书钉扎（Zero-Hub 默认自动读取 broker TLS 或 control 证书）
  --initial-relay-name <name>  首个 DERP region 名（默认 relay-1）
  --initial-relay-ip <ip>      首个 DERP region 公网 IP（默认 127.0.0.1 占位）
  --initial-relay-derp-port    DERP 端口（默认 ${DEFAULT_DERP_PORT}）
  --initial-relay-stun-port    STUN 端口（默认 ${DEFAULT_STUN_PORT}）
  --headscale-bin <file>       本地 headscale 二进制（离线/镜像安装）
  --tailscale-tgz <file>       本地 tailscale 静态包（含顶层 tailscale/tailscaled）
  --derper-bin <file>          本地 derper 二进制（relay add 用）
  --tunnel-key <file>          反向隧道专用 SSH 私钥（默认 ${DEFAULT_TUNNEL_KEY}）
  --rotate-api-key             即使 API key 已存在也重新签发
  --dry-run                    只打印步骤与生成内容，不做任何写入
  --no-systemd                 不写/不启用 systemd unit，也不等待健康

relay add options:
  --ssh-target <user@host>     ssh 目标（默认 <alias>）
  --public-ip <ip>             中继公网 IPv4（必填）
  --derp-port <port>           DERP 端口（默认 ${DEFAULT_DERP_PORT}）
  --stun-port <port>           STUN 端口（默认 ${DEFAULT_STUN_PORT}）
  --region-id <id>             DERP region id（默认 ${DEFAULT_REGION_ID}）
  --label <text>               region 显示名（默认 <alias>）
  --hub-tailnet-url <url>      更新 config.json 时使用的 hub tailnet 地址（默认沿用现值）
  --headscale-bin <file>       本地 headscale 二进制
  --tailscale-tgz <file>       本地 tailscale 静态包
  --derper-bin <file>          本地 derper 二进制
  --tunnel-key <file>          反向隧道专用 SSH 私钥
  --net-root <dir>             网络数据目录
  --broker-root <dir>          broker 节点数据目录（兼容 --hub-root）
  --hub-root <dir>             --broker-root 的兼容别名
  --ca-dir <dir>               私有 CA 目录
  --control-host <name>        控制面 TLS 名字
  --control-url <url>          设备使用的控制面 URL
  --dry-run                    只打印步骤与生成内容，不做任何写入
  --help, -h
`

/* ------------------------------------------------------------------ */
/* 纯函数：参数解析                                                     */
/* ------------------------------------------------------------------ */

export { expandHome }

function parsePort(value, field) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid ${field}: ${value}`)
  }
  return port
}

/** 拆 `--key value` / `--key=value`；遇到位置参数就停（relay add 的 alias 在前）。 */
function splitFlags(argv) {
  const flags = new Map()
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    let value = equals === -1 ? undefined : arg.slice(equals + 1)
    if (value === undefined) {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        value = next
        index += 1
      }
    }
    flags.set(name, value)
  }
  return { flags, positionals }
}

function flagValue(flags, name) {
  const value = flags.get(name)
  return value === undefined ? undefined : value
}

function rejectUnknown(flags, allowed) {
  for (const name of flags.keys()) {
    if (!allowed.includes(name)) throw new Error(`unknown option: ${name}`)
  }
}

/** 两个子命令共享的路径/身份选项。 */
function applyCommonOptions(options, flags) {
  const netRoot = flagValue(flags, '--net-root')
  if (netRoot !== undefined) options.netRoot = resolve(expandHome(netRoot))
  const brokerRoot = flagValue(flags, '--broker-root') ?? flagValue(flags, '--hub-root')
  if (brokerRoot !== undefined) options.hubRoot = resolve(expandHome(brokerRoot))
  const caDir = flagValue(flags, '--ca-dir')
  if (caDir !== undefined) options.caDir = resolve(expandHome(caDir))
  const controlHost = flagValue(flags, '--control-host')
  if (controlHost !== undefined) options.controlHost = controlHost
  const controlUrl = flagValue(flags, '--control-url')
  if (controlUrl !== undefined) options.controlUrl = controlUrl
  const headscaleBin = flagValue(flags, '--headscale-bin')
  if (headscaleBin !== undefined) options.headscaleBin = resolve(expandHome(headscaleBin))
  const tailscaleTgz = flagValue(flags, '--tailscale-tgz')
  if (tailscaleTgz !== undefined) options.tailscaleTgz = resolve(expandHome(tailscaleTgz))
  const derperBin = flagValue(flags, '--derper-bin')
  if (derperBin !== undefined) options.derperBin = resolve(expandHome(derperBin))
  const tunnelKey = flagValue(flags, '--tunnel-key')
  if (tunnelKey !== undefined) options.tunnelKey = resolve(expandHome(tunnelKey))
  if (flags.has('--dry-run')) options.dryRun = true
}

function baseOptions() {
  return {
    netRoot: DEFAULT_NET_ROOT,
    hubRoot: DEFAULT_HUB_ROOT,
    caDir: DEFAULT_CA_DIR,
    controlHost: DEFAULT_CONTROL_HOST,
    controlUrl: undefined,
    headscaleBin: undefined,
    tailscaleTgz: undefined,
    derperBin: undefined,
    tunnelKey: DEFAULT_TUNNEL_KEY,
    dryRun: false,
  }
}

export function parseInitArgs(argv) {
  const { flags, positionals } = splitFlags(argv)
  if (flags.has('--help') || flags.has('-h')) return undefined
  if (positionals.length > 0) throw new Error(`unexpected argument: ${positionals[0]}`)
  rejectUnknown(flags, [
    '--net-root',
    '--broker-root',
    '--hub-root',
    '--ca-dir',
    '--control-host',
    '--control-url',
    '--http-port',
    '--grpc-port',
    '--metrics-port',
    '--front-listen',
    '--user',
    '--hub-tailnet-url',
    '--hub-pin',
    '--initial-relay-name',
    '--initial-relay-ip',
    '--initial-relay-derp-port',
    '--initial-relay-stun-port',
    '--headscale-bin',
    '--tailscale-tgz',
    '--derper-bin',
    '--derper-sha256',
    '--tunnel-key',
    '--rotate-api-key',
    '--dry-run',
    '--no-systemd',
  ])
  const options = {
    ...baseOptions(),
    httpPort: undefined,
    grpcPort: undefined,
    metricsPort: undefined,
    frontListen: DEFAULT_FRONT_LISTEN,
    user: DEFAULT_TAILNET_USER,
    hubTailnetUrl: undefined,
    hubPin: undefined,
    initialRelayName: 'relay-1',
    initialRelayIp: '127.0.0.1',
    initialRelayDerpPort: DEFAULT_DERP_PORT,
    initialRelayStunPort: DEFAULT_STUN_PORT,
    rotateApiKey: false,
    noSystemd: false,
  }
  applyCommonOptions(options, flags)
  const httpPort = flagValue(flags, '--http-port')
  if (httpPort !== undefined) options.httpPort = parsePort(httpPort, '--http-port')
  const grpcPort = flagValue(flags, '--grpc-port')
  if (grpcPort !== undefined) options.grpcPort = parsePort(grpcPort, '--grpc-port')
  const metricsPort = flagValue(flags, '--metrics-port')
  if (metricsPort !== undefined) options.metricsPort = parsePort(metricsPort, '--metrics-port')
  const frontListen = flagValue(flags, '--front-listen')
  if (frontListen !== undefined) options.frontListen = frontListen
  const user = flagValue(flags, '--user')
  if (user !== undefined) options.user = user
  const hubTailnetUrl = flagValue(flags, '--hub-tailnet-url')
  if (hubTailnetUrl !== undefined) options.hubTailnetUrl = hubTailnetUrl
  const hubPin = flagValue(flags, '--hub-pin')
  if (hubPin !== undefined) options.hubPin = hubPin
  const relayName = flagValue(flags, '--initial-relay-name')
  if (relayName !== undefined) options.initialRelayName = relayName
  const relayIp = flagValue(flags, '--initial-relay-ip')
  if (relayIp !== undefined) options.initialRelayIp = relayIp
  const derpPort = flagValue(flags, '--initial-relay-derp-port')
  if (derpPort !== undefined) options.initialRelayDerpPort = parsePort(derpPort, '--initial-relay-derp-port')
  const stunPort = flagValue(flags, '--initial-relay-stun-port')
  if (stunPort !== undefined) options.initialRelayStunPort = parsePort(stunPort, '--initial-relay-stun-port')
  if (flags.has('--rotate-api-key')) options.rotateApiKey = true
  if (flags.has('--no-systemd')) options.noSystemd = true
  return options
}

export function parseRelayArgs(argv) {
  const { flags, positionals } = splitFlags(argv)
  if (flags.has('--help') || flags.has('-h')) return undefined
  const alias = positionals[0]
  if (alias === undefined) throw new Error('relay add requires <alias>')
  if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals[1]}`)
  rejectUnknown(flags, [
    '--ssh-target',
    '--public-ip',
    '--derp-port',
    '--stun-port',
    '--region-id',
    '--label',
    '--hub-tailnet-url',
    '--headscale-bin',
    '--tailscale-tgz',
    '--derper-bin',
    '--derper-sha256',
    '--tunnel-key',
    '--net-root',
    '--broker-root',
    '--hub-root',
    '--ca-dir',
    '--control-host',
    '--control-url',
    '--dry-run',
  ])
  const sshTarget = flagValue(flags, '--ssh-target') ?? alias
  if (alias.startsWith('-') || /[\s\r\n\0]/.test(alias)) {
    throw new Error(`invalid relay alias: ${alias}`)
  }
  if (sshTarget.startsWith('-') || /[\s\r\n\0]/.test(sshTarget)) {
    throw new Error(`invalid --ssh-target: ${sshTarget}`)
  }
  const options = {
    ...baseOptions(),
    alias,
    sshTarget,
    publicIp: flagValue(flags, '--public-ip'),
    derpPort: DEFAULT_DERP_PORT,
    stunPort: DEFAULT_STUN_PORT,
    regionId: DEFAULT_REGION_ID,
    label: flagValue(flags, '--label') ?? alias,
    hubTailnetUrl: flagValue(flags, '--hub-tailnet-url'),
    ...(flagValue(flags, '--derper-sha256') !== undefined
      ? { derperSha256: flagValue(flags, '--derper-sha256') }
      : {}),
  }
  applyCommonOptions(options, flags)
  if (options.publicIp === undefined) throw new Error('relay add requires --public-ip <ipv4>')
  const derpPort = flagValue(flags, '--derp-port')
  if (derpPort !== undefined) options.derpPort = parsePort(derpPort, '--derp-port')
  const stunPort = flagValue(flags, '--stun-port')
  if (stunPort !== undefined) options.stunPort = parsePort(stunPort, '--stun-port')
  const regionId = flagValue(flags, '--region-id')
  if (regionId !== undefined) options.regionId = parsePort(regionId, '--region-id')
  return options
}

/* ------------------------------------------------------------------ */
/* 纯函数：路径                                                         */
/* ------------------------------------------------------------------ */

export function netPaths(netRoot) {
  return {
    root: netRoot,
    config: join(netRoot, 'config.yaml'),
    derp: join(netRoot, 'derp.yaml'),
    acl: join(netRoot, 'acl.json'),
    db: join(netRoot, 'db.sqlite'),
    noiseKey: join(netRoot, 'noise_private.key'),
    socket: join(netRoot, 'headscale.sock'),
    apiKey: join(netRoot, 'api-key'),
    frontDir: join(netRoot, 'front'),
    frontCert: join(netRoot, 'front', 'control.crt'),
    frontKey: join(netRoot, 'front', 'control.key'),
    derpCertDir: join(netRoot, 'front', 'derp'),
    tunnelsDir: join(netRoot, 'tunnels'),
  }
}

export function hubPaths(hubRoot) {
  return {
    root: hubRoot,
    state: join(hubRoot, 'state'),
    config: join(hubRoot, 'state', 'config.json'),
    apiKeyFile: join(hubRoot, 'state', 'headscale-api-key'),
    caCert: join(hubRoot, 'state', 'tls', 'ca.crt'),
    serverCert: join(hubRoot, 'state', 'tls', 'server.crt'),
    deviceCert: join(hubRoot, 'state', 'tls', 'device.crt'),
    bootstrapDir: join(hubRoot, 'state', 'net', 'bootstrap'),
    gatewayMain: join(hubRoot, 'current', 'main.mjs'),
    nodeBin: join(hubRoot, 'current', 'node'),
  }
}

export function systemdUserDir(env = process.env) {
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd', 'user')
}

/* ------------------------------------------------------------------ */
/* 纯函数：IP / 端口 / systemd 名                                       */
/* ------------------------------------------------------------------ */

export function isIpv4(value) {
  const parts = String(value).split('.')
  if (parts.length !== 4) return false
  return parts.every(part => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
}

export function systemdEscapeInstance(name) {
  let result = ''
  for (const char of String(name)) {
    if (char === '/') result += '-'
    else if (/^[A-Za-z0-9_:.]$/.test(char)) result += char
    else result += `\\x${char.codePointAt(0).toString(16).padStart(2, '0')}`
  }
  return result === '' ? '-' : result
}

/** 依次尝试候选项，返回第一个能绑定到 127.0.0.1 的端口。 */
export async function findFreePort(preferred, used = new Set(), probe = probePort) {
  const candidates = []
  if (Number.isInteger(preferred) && preferred > 0) candidates.push(preferred)
  for (let offset = 0; candidates.length < 200; offset += 1) {
    const port = PORT_PROBE_BASE + offset
    if (port > 65535) throw new Error('no free loopback port found')
    candidates.push(port)
  }
  for (const port of candidates) {
    if (used.has(port)) continue
    if (await probe(port)) return port
  }
  throw new Error('no free loopback port found')
}

export function probePort(port, host = '127.0.0.1') {
  return new Promise(resolveProbe => {
    const server = createServer()
    server.unref()
    server.once('error', () => resolveProbe(false))
    server.listen(port, host, () => {
      server.close(() => resolveProbe(true))
    })
  })
}

/* ------------------------------------------------------------------ */
/* 执行辅助                                                             */
/* ------------------------------------------------------------------ */


export function parseMacosArgs(argv) {
  const { flags, positionals } = splitFlags(argv)
  if (flags.has('--help') || flags.has('-h')) return undefined
  if (positionals.length > 0) throw new Error(`unexpected argument: ${positionals[0]}`)
  rejectUnknown(flags, ['--net-root', '--broker-root', '--hub-root', '--dry-run'])
  const options = baseOptions()
  applyCommonOptions(options, flags)
  return options
}

export function parsePolicyMigrateArgs(argv) {
  const { flags, positionals } = splitFlags(argv)
  if (flags.has('--help') || flags.has('-h')) return undefined
  if (positionals.length > 0) throw new Error(`unexpected argument: ${positionals[0]}`)
  rejectUnknown(flags, [
    '--net-root',
    '--broker-root',
    '--hub-root',
    '--user',
    '--keep-legacy-relay',
    '--force-import',
    '--no-systemd',
    '--dry-run',
  ])
  const options = {
    ...baseOptions(),
    user: flagValue(flags, '--user') ?? DEFAULT_TAILNET_USER,
    keepLegacyRelay: flags.has('--keep-legacy-relay'),
    forceImport: flags.has('--force-import'),
    noSystemd: flags.has('--no-systemd'),
  }
  applyCommonOptions(options, flags)
  return options
}

/** Go 工具链装在 <net-root>/toolchain/go<ver>；先校验 sha256 再解压，解压完整后才改名就位。 */
