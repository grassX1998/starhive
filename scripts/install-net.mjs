#!/usr/bin/env node
/**
 * tailnet 组网安装（architecture.md §8 / Phase A1）。
 *
 *   node scripts/install-net.mjs init [options]
 *   node scripts/install-net.mjs relay add <alias> [options]
  node scripts/install-net.mjs macos [--net-root <dir>] [--hub-root <dir>] [--dry-run]
      用固定版本 Go 交叉编译 macOS 版 tailscale（arm64/amd64）放进 bootstrap 目录，并重写 join.sh
 *
 * init（glu-server 本机，无需 root）：
 *   选空闲回环端口 → 签 control 证书 + 预写 derp.yaml（headscale v0.29 拒绝空 DERP map）
 *   → 写 config.yaml 并启动 headscale → 建 user/API key → 写 ACL
 *   → 准备 bootstrap（tailscale 包、CA、join.sh）→ 启动 net-front
 *   → 合并 hub state/config.json 的 tailnet 段。
 *
 * relay add（经 ssh 操作中继）：
 *   建受限 ssh 用户并配 drop-in → 启动反向隧道并校验健康 → 中继以 tag relay 入网
 *   → 签发该公网 IP 的 DERP 证书并启动 derper → 更新 derp.yaml、重启 headscale
 *   → 更新 hub state/config.json 与 join.sh。
 *
 * 幂等：重复运行等于修复安装；--dry-run 只打印步骤与生成内容，不落地任何改动。
 * 不打印 API key、authkey、私钥内容。
 */
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildJoinScript,
  collectDarwinPackages,
  DARWIN_PLATFORMS,
  darwinPackageName,
  writeJoinScript,
} from '../packages/gateway/src/join-script.ts'
import { HeadscaleClient } from '../packages/gateway/src/headscale.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 固定版本（离线安装可用 --headscale-bin / --tailscale-tgz / --derper-bin 覆盖）。 */
export const HEADSCALE_VERSION = '0.29.7'
export const TAILSCALE_VERSION = '1.104.4'
export const DERPER_VERSION = '1.104.4'
/** macOS 没有官方 tailscaled 静态包，用固定版本 Go 从源码交叉编译（模块经 GOSUMDB 校验）。 */
export const GO_VERSION = '1.27.4'
export const GO_SHA256 = '7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840'

export const DEFAULT_NET_ROOT = join(homedir(), '.local', 'share', 'starhive-net')
export const DEFAULT_HUB_ROOT = join(homedir(), '.local', 'share', 'starhive-hub')
export const DEFAULT_CA_DIR = join(homedir(), '.config', 'starhive-hub', 'ca')
export const DEFAULT_CONTROL_HOST = 'control.hive.internal'
export const DEFAULT_CONTROL_PORT = '8444'
export const DEFAULT_HUB_TUNNEL_PORT = 8444
export const DEFAULT_FRONT_LISTEN = '127.0.0.1:18443'
export const DEFAULT_DERP_PORT = 10443
export const DEFAULT_STUN_PORT = 3478
export const DEFAULT_REGION_ID = 900
export const DEFAULT_TUNNEL_USER = 'starhive-tunnel'
export const DEFAULT_TUNNEL_KEY = join(homedir(), '.ssh', 'id_ed25519_starhive_tunnel')
export const DEFAULT_TAILSCALE_PACKAGE = 'tailscale.tgz'
export const DEFAULT_TAILNET_USER = 'starhive'

export const TAGS = {
  hub: 'tag:starhive-hub',
  device: 'tag:starhive-device',
  admin: 'tag:starhive-admin',
  relay: 'tag:starhive-relay',
}

const PORT_PROBE_BASE = 18080
const PIN_PATTERN = /^sha256\/\/[A-Za-z0-9+/=]+$/
const DNS_NAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/

const USAGE = `Usage:
  node scripts/install-net.mjs init [options]
  node scripts/install-net.mjs relay add <alias> [options]

init options:
  --net-root <dir>             网络数据目录（默认 ${DEFAULT_NET_ROOT}）
  --hub-root <dir>             hub 数据目录（默认 ${DEFAULT_HUB_ROOT}）
  --ca-dir <dir>               私有 CA 目录（默认 ${DEFAULT_CA_DIR}）
  --control-host <name>        控制面 TLS 名字（默认 ${DEFAULT_CONTROL_HOST}）
  --control-url <url>          设备使用的控制面 URL（默认 https://<control-host>:8444）
  --http-port <port>           headscale HTTP 端口（默认探测空闲回环端口）
  --grpc-port <port>           headscale gRPC 端口（默认探测空闲回环端口）
  --metrics-port <port>        headscale metrics 端口（默认探测空闲回环端口）
  --front-listen <host:port>   net-front 监听（默认 ${DEFAULT_FRONT_LISTEN}）
  --user <name>                headscale 用户名（默认 ${DEFAULT_TAILNET_USER}）
  --hub-tailnet-url <url>      hub 的 tailnet 地址（默认读本机 tailscale status）
  --hub-pin <sha256//...>      hub 证书钉扎（默认读 <hub-root>/state/tls/server.crt）
  --initial-relay-name <name>  首个 DERP region 名（默认 magpie）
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
  --hub-root <dir>             hub 数据目录
  --ca-dir <dir>               私有 CA 目录
  --control-host <name>        控制面 TLS 名字
  --control-url <url>          设备使用的控制面 URL
  --dry-run                    只打印步骤与生成内容，不做任何写入
  --help, -h
`

/* ------------------------------------------------------------------ */
/* 纯函数：参数解析                                                     */
/* ------------------------------------------------------------------ */

export function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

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
  const hubRoot = flagValue(flags, '--hub-root')
  if (hubRoot !== undefined) options.hubRoot = resolve(expandHome(hubRoot))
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
    initialRelayName: 'magpie',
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
    '--tunnel-key',
    '--net-root',
    '--hub-root',
    '--ca-dir',
    '--control-host',
    '--control-url',
    '--dry-run',
  ])
  const options = {
    ...baseOptions(),
    alias,
    sshTarget: flagValue(flags, '--ssh-target') ?? alias,
    publicIp: flagValue(flags, '--public-ip'),
    derpPort: DEFAULT_DERP_PORT,
    stunPort: DEFAULT_STUN_PORT,
    regionId: DEFAULT_REGION_ID,
    label: flagValue(flags, '--label') ?? alias,
    hubTailnetUrl: flagValue(flags, '--hub-tailnet-url'),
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
/* 纯函数：渲染                                                         */
/* ------------------------------------------------------------------ */

function yamlScalar(value) {
  const text = String(value)
  if (/^[A-Za-z0-9_./:@+-]+$/.test(text) && !/^(true|false|null|yes|no|on|off|~)$/i.test(text)) {
    return text
  }
  return `'${text.replace(/'/g, "''")}'`
}

/** headscale config.yaml；字段与 v0.29 示例配置一致。 */
export function renderHeadscaleConfig(options) {
  return [
    '---',
    '# generated by scripts/install-net.mjs — do not edit',
    `server_url: ${yamlScalar(options.controlUrl)}`,
    'listen_addr: 127.0.0.1:' + options.httpPort,
    'grpc_listen_addr: 127.0.0.1:' + options.grpcPort,
    'grpc_allow_insecure: false',
    `metrics_listen_addr: 127.0.0.1:${options.metricsPort}`,
    'noise:',
    `  private_key_path: ${yamlScalar(options.noiseKey)}`,
    'prefixes:',
    '  v4: 100.64.0.0/10',
    '  v6: fd7a:115c:a1e0::/48',
    '  allocation: sequential',
    'derp:',
    '  server:',
    '    enabled: false',
    '  urls: []',
    '  paths:',
    `    - ${yamlScalar(options.derpPath)}`,
    '  auto_update_enabled: false',
    '  update_frequency: 24h',
    'database:',
    '  type: sqlite',
    `  sqlite:`,
    `    path: ${yamlScalar(options.dbPath)}`,
    '    write_ahead_log: true',
    'dns:',
    '  override_local_dns: false',
    '  magic_dns: true',
    '  base_domain: hive.internal',
    '  nameservers: []',
    '  search_domains: []',
    'unix_socket: ' + yamlScalar(options.socketPath),
    'unix_socket_permission: "0770"',
    'log:',
    '  level: info',
    '  format: text',
    'policy:',
    '  mode: file',
    `  path: ${yamlScalar(options.aclPath)}`,
    '',
  ].join('\n')
}

/**
 * ACL（headscale v0.29 支持 JSON）；tagOwners 归入指定用户。
 * hub 入口端口与设备/中继端口都是 `*`，Hub 8443 用具体端口。
 */
export function renderAcl(options = {}) {
  const user = options.user ?? DEFAULT_TAILNET_USER
  // headscale v0.29 policy v2 要求 tagOwners 里的用户名带 `@`（如 `starhive@`）。
  const owner = user.includes('@') ? user : `${user}@`
  const relayTag = options.relayTag ?? TAGS.relay
  const acl = {
    tagOwners: {
      [TAGS.hub]: [owner],
      [TAGS.device]: [owner],
      [TAGS.admin]: [owner],
      [TAGS.relay]: [owner],
    },
    acls: [
      {
        action: 'accept',
        src: [TAGS.device],
        dst: [`${TAGS.hub}:8443`],
      },
      {
        action: 'accept',
        src: [TAGS.admin],
        dst: ['*:*'],
      },
      // derper --verify-clients 用 WhoIsNodeKey 查全部节点：中继需要对所有节点可见。
      {
        action: 'accept',
        src: [relayTag],
        dst: [TAGS.device, TAGS.hub, TAGS.admin, TAGS.relay].map(tag => `${tag}:*`),
      },
      {
        action: 'accept',
        src: [TAGS.hub],
        dst: [`${TAGS.device}:*`],
      },
    ],
  }
  return `${JSON.stringify(acl, null, 2)}\n`
}

/** 运行时校验：不依赖 JSON 之外语法（HuJSON 注释被拒绝，policy 用纯 JSON 表达）。 */
export function validateAcl(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('ACL is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null) throw new Error('ACL must be an object')
  const tagOwners = parsed.tagOwners
  if (typeof tagOwners !== 'object' || tagOwners === null) throw new Error('ACL missing tagOwners')
  for (const tag of Object.values(TAGS)) {
    if (!Array.isArray(tagOwners[tag]) || tagOwners[tag].length === 0) {
      throw new Error(`ACL tagOwners missing ${tag}`)
    }
  }
  if (!Array.isArray(parsed.acls)) throw new Error('ACL missing acls')
  for (const rule of parsed.acls) {
    if (rule.action !== 'accept') throw new Error('ACL rule action must be "accept"')
    if (!Array.isArray(rule.src) || rule.src.length === 0) throw new Error('ACL rule missing src')
    if (!Array.isArray(rule.dst) || rule.dst.length === 0) throw new Error('ACL rule missing dst')
  }
  return parsed
}

export function normalizeRegion(region) {
  return {
    regionId: region.regionId,
    code: region.code ?? region.name,
    name: region.name,
    ip: region.ip,
    derpPort: region.derpPort,
    stunPort: region.stunPort,
    ...(region.certName !== undefined ? { certName: region.certName } : {}),
  }
}

/** 合并/更新 derp.yaml：headscale v0.29 使用全小写 YAML 键名。 */
export function renderDerpConfig(regions) {
  const sorted = [...regions].map(normalizeRegion).sort((a, b) => a.regionId - b.regionId)
  const lines = ['# generated by scripts/install-net.mjs — do not edit', 'regions:']
  for (const region of sorted) {
    lines.push(`  ${region.regionId}:`)
    lines.push(`    regionid: ${region.regionId}`)
    lines.push(`    regioncode: ${yamlScalar(region.code)}`)
    lines.push(`    regionname: ${yamlScalar(region.name)}`)
    lines.push('    nodes:')
    lines.push(`      - name: ${yamlScalar(`${region.regionId}a`)}`)
    lines.push(`        regionid: ${region.regionId}`)
    lines.push(`        hostname: ${yamlScalar(region.ip)}`)
    lines.push(`        ipv4: ${yamlScalar(region.ip)}`)
    lines.push(`        derpport: ${region.derpPort}`)
    if (region.stunPort !== undefined) lines.push(`        stunport: ${region.stunPort}`)
    if (region.certName !== undefined) lines.push(`        certname: ${yamlScalar(region.certName)}`)
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * 解析我们自己的 derp.yaml（以 `# generated by` 开头）或兼容的 headscale 结构。
 * 需要替换的键（HostName/IPv4/DERP/STUNPort）都能解析；无法解析时返回 []。
 */
export function parseDerpConfig(text) {
  if (typeof text !== 'string') return []
  const regions = []
  let current
  let inNodes = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\t/g, '  ')
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0 && line.trim() === 'regions:') continue
    let match = /^\s{2}(\d+):\s*$/.exec(line)
    if (match !== null) {
      current = { regionId: Number(match[1]) }
      regions.push(current)
      inNodes = false
      continue
    }
    if (current === undefined) continue
    if (indent === 4) {
      const prop = /^\s{4}([A-Za-z][A-Za-z0-9]*):\s*(.*)$/.exec(line)
      if (prop !== null) {
        const key = prop[1].toLowerCase()
        inNodes = key === 'nodes'
        if (key === 'regioncode') current.code = unquote(prop[2])
        if (key === 'regionname') current.name = unquote(prop[2])
        continue
      }
    }
    if (inNodes) {
      // 列表项形如 `      - name: x`，后续属性缩进到 8 空格。
      match = /^\s{6,8}(?:- )?([A-Za-z][A-Za-z0-9]*):\s*(.*)$/.exec(line)
      if (match !== null) {
        const value = unquote(match[2])
        switch (match[1].toLowerCase()) {
          case 'ipv4':
            current.ip ??= value
            break
          case 'derpport':
          case 'derp':
            current.derpPort = Number(value)
            break
          case 'stunport':
            current.stunPort = Number(value)
            break
          case 'certname':
            current.certName = value
            break
        }
      }
    }
  }
  return regions
    .filter(region => region.regionId !== undefined && region.ip !== undefined && Number.isInteger(region.derpPort))
    .map(region => ({
      regionId: region.regionId,
      code: region.code ?? region.name ?? `region-${region.regionId}`,
      name: region.name ?? region.code ?? `region-${region.regionId}`,
      ip: region.ip,
      derpPort: region.derpPort,
      ...(region.stunPort !== undefined ? { stunPort: region.stunPort } : {}),
      ...(region.certName !== undefined ? { certName: region.certName } : {}),
    }))
}

export function mergeDerpRegions(existing, update) {
  const merged = new Map()
  for (const region of existing) merged.set(region.regionId, normalizeRegion(region))
  merged.set(update.regionId, normalizeRegion(update))
  return renderDerpConfig([...merged.values()])
}

function unquote(value) {
  const trimmed = String(value).trim()
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** sshd drop-in：只约束 starhive-tunnel 用户，允许远端监听 0.0.0.0:8444。 */
export function renderSshdDropin(options = {}) {
  const user = options.user ?? DEFAULT_TUNNEL_USER
  const port = options.tunnelPort ?? DEFAULT_HUB_TUNNEL_PORT
  return [
    `# generated by scripts/install-net.mjs — do not edit`,
    `Match User ${user}`,
    `    GatewayPorts clientspecified`,
    `    AllowTcpForwarding remote`,
    `    PermitListen 0.0.0.0:${port}`,
    `    ClientAliveInterval 15`,
    `    ClientAliveCountMax 3`,
    `    PermitTTY no`,
    `    AllowAgentForwarding no`,
    `    X11Forwarding no`,
    // drop-in 通过 Include 置于主配置顶部；结尾复位 Match，避免后续全局选项被并入 Match 块。
    `Match all`,
    ``,
  ].join('\n')
}

export function unitHeadscale(options) {
  return `[Unit]
Description=starhive tailnet control plane (headscale ${HEADSCALE_VERSION})
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart="${options.binPath}" serve --config "${options.configPath}"
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=default.target
`
}

export function unitNetFront(options) {
  return `[Unit]
Description=starhive tailnet control front
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart="${options.nodePath}" "${options.gatewayMain}" net-front --listen ${options.listen} --cert "${options.certPath}" --key "${options.keyPath}" --upstream 127.0.0.1:${options.upstreamPort} --bootstrap-dir "${options.bootstrapDir}"
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=default.target
`
}

/** 系统级模板 unit：实例名 = alias；连接参数来自 EnvironmentFile。 */
export function unitNetTunnelTemplate() {
  return `[Unit]
Description=starhive control-plane reverse tunnel (%i)
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.local/share/starhive-net/tunnels/%i.env
ExecStart=/usr/bin/ssh -N -T -F /dev/null -i \${TUNNEL_KEY} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R 0.0.0.0:\${TUNNEL_PORT}:127.0.0.1:\${FRONT_PORT} \${TUNNEL_USER}@\${PUBLIC_IP}
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
`
}

export function renderTunnelEnv(options) {
  return [
    `TUNNEL_KEY=${options.tunnelKey}`,
    `TUNNEL_USER=${options.tunnelUser ?? DEFAULT_TUNNEL_USER}`,
    `PUBLIC_IP=${options.publicIp}`,
    `TUNNEL_PORT=${options.tunnelPort ?? DEFAULT_HUB_TUNNEL_PORT}`,
    `FRONT_PORT=${options.frontPort}`,
    '',
  ].join('\n')
}

export function unitDerper(options) {
  return `[Unit]
Description=starhive DERP relay (${options.publicIp})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/derper --certmode manual --certdir /etc/starhive-derper/certs --hostname=${options.publicIp} --a=:${options.derpPort} --http-port=-1 --stun-port=${options.stunPort} --verify-clients
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=multi-user.target
`
}

/* ------------------------------------------------------------------ */
/* 纯函数：hub state/config.json 合并                                   */
/* ------------------------------------------------------------------ */

/** 只接受 IP 或 DNS 名；不安全输入直接抛错，避免写出半可信内容。 */
export function assertHttpsOrigin(value, field) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`invalid ${field}: ${value}`)
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname !== '/' ||
    url.hostname === ''
  ) {
    throw new Error(`${field} must be an https origin: ${value}`)
  }
  return url.origin
}

/** 严格对齐 packages/gateway/src/config.ts 的 parseTailnet；返回错误清单。 */
export function validateTailnetConfig(tailnet) {
  const errors = []
  if (typeof tailnet !== 'object' || tailnet === null || Array.isArray(tailnet)) {
    return ['tailnet must be an object']
  }
  let control
  try {
    control = new URL(tailnet.controlUrl)
    if (control.protocol !== 'https:') errors.push('controlUrl must be https')
  } catch {
    errors.push('controlUrl must be a URL')
  }
  try {
    const api = new URL(tailnet.apiUrl)
    if (api.protocol !== 'http:' && api.protocol !== 'https:') errors.push('apiUrl must be http(s)')
  } catch {
    errors.push('apiUrl must be a URL')
  }
  for (const field of ['apiKeyFile', 'user', 'controlHost']) {
    if (typeof tailnet[field] !== 'string' || tailnet[field].trim() === '') {
      errors.push(`${field} must be a non-empty string`)
    }
  }
  for (const field of ['bootstrapPin', 'hubPin']) {
    if (typeof tailnet[field] !== 'string' || !PIN_PATTERN.test(tailnet[field])) {
      errors.push(`${field} must look like sha256//<base64>`)
    }
  }
  try {
    assertHttpsOrigin(tailnet.hubTailnetUrl, 'hubTailnetUrl')
  } catch (error) {
    errors.push(error.message)
  }
  if (typeof tailnet.controlHost === 'string' && !DNS_NAME_PATTERN.test(tailnet.controlHost)) {
    errors.push('controlHost must be a DNS name')
  }
  if (control !== undefined && control.hostname !== tailnet.controlHost) {
    errors.push('controlUrl host must equal controlHost')
  }
  if (!Array.isArray(tailnet.entries) || tailnet.entries.length === 0) {
    errors.push('entries must be a non-empty array')
  } else {
    for (const entry of tailnet.entries) {
      if (typeof entry !== 'object' || entry === null) {
        errors.push('entries items must be objects')
        continue
      }
      if (typeof entry.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.name)) {
        errors.push(`entry name is invalid: ${String(entry.name)}`)
      }
      if (typeof entry.publicIp !== 'string' || entry.publicIp.trim() === '') {
        errors.push(`entry publicIp is missing: ${String(entry.name)}`)
      }
    }
  }
  return errors
}

export function assertTailnetConfig(tailnet) {
  const errors = validateTailnetConfig(tailnet)
  if (errors.length > 0) {
    throw new Error(`refusing to write invalid tailnet config:\n  ${errors.join('\n  ')}`)
  }
  return tailnet
}

/** 保留 config.json 其他字段（rev/params/publicUrl 等），只替换 tailnet。 */
export function mergeHubConfig(existing, tailnet) {
  const base = typeof existing === 'object' && existing !== null && !Array.isArray(existing) ? existing : {}
  const next = { ...base, tailnet: assertTailnetConfig(tailnet) }
  if (!Number.isInteger(next.rev) || next.rev < 0) next.rev = 0
  if (typeof next.params !== 'object' || next.params === null) next.params = {}
  return next
}

export function upsertTailnetEntry(entries, entry) {
  const next = entries.filter(item => item.name !== entry.name)
  next.push(entry)
  return next
}

/* ------------------------------------------------------------------ */
/* 纯函数：join.sh 与 cert pin                                          */
/* ------------------------------------------------------------------ */

export function spkiPin(certPem) {
  const cert = new X509Certificate(certPem)
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
  return `sha256//${createHash('sha256').update(spki).digest('base64')}`
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function renderJoinScript(input) {
  return buildJoinScript(input)
}

/* ------------------------------------------------------------------ */
/* 执行辅助                                                             */
/* ------------------------------------------------------------------ */

function log(message) {
  process.stdout.write(`[install-net] ${message}\n`)
}

function run(command, args, options = {}) {
  log(`run: ${command} ${args.join(' ')}`)
  return execFileSync(command, args, {
    stdio: options.stdio ?? 'inherit',
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
}

function runQuiet(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      stdio: options.input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      ...(options.input !== undefined ? { input: options.input } : {}),
    })
  } catch {
    return undefined
  }
}

function atomicWrite(filePath, data, mode) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, data, { mode })
  renameSync(tmp, filePath)
  return filePath
}

function writeUnit(dir, name, content, dryRun) {
  const target = join(dir, name)
  if (dryRun) {
    log(`[dry-run] write unit ${target}:\n${content}`)
    return target
  }
  atomicWrite(target, content, 0o644)
  log(`unit written: ${target}`)
  return target
}

function curlHealth(url, extraArgs = []) {
  return runQuiet('curl', ['-fsSk', '--noproxy', '*', ...extraArgs, url]) !== undefined
}

async function waitFor(description, check, timeoutMs = 60_000, intervalMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise(resolveWait => setTimeout(resolveWait, intervalMs))
  }
}

/* ------------------------------------------------------------------ */
/* init                                                                 */
/* ------------------------------------------------------------------ */

/** tls issue 只写 `<out>/<name>.crt|.key`；本脚本把它落到 front/control.*。 */
function issueControlCert(options, paths) {
  if (options.dryRun) {
    log(
      `[dry-run] node ${hubPaths(options.hubRoot).gatewayMain} tls issue --out ${paths.frontDir} --name control --san ${options.controlHost} --ca-dir ${options.caDir}`,
    )
    return
  }
  const gatewayMain = hubPaths(options.hubRoot).gatewayMain
  if (!existsSync(gatewayMain)) {
    throw new Error(`gateway entry not found: ${gatewayMain}（先运行 install-hub.mjs）`)
  }
  run(process.execPath, [
    gatewayMain,
    'tls',
    'issue',
    '--out',
    paths.frontDir,
    '--name',
    'control',
    '--san',
    options.controlHost,
    '--ca-dir',
    options.caDir,
  ])
}

function installHeadscaleBinary(options, paths) {
  if (options.headscaleBin !== undefined) {
    const target = join(options.netRoot, 'headscale')
    if (!options.dryRun) {
      atomicWrite(target, readFileSync(options.headscaleBin), 0o755)
    }
    log(
      options.dryRun
        ? `[dry-run] install headscale ${HEADSCALE_VERSION} from ${options.headscaleBin} -> ${target}`
        : `headscale installed: ${target}`,
    )
    return target
  }
  const target = join(options.netRoot, 'headscale')
  const url = `https://github.com/juanfont/headscale/releases/download/v${HEADSCALE_VERSION}/headscale_${HEADSCALE_VERSION}_linux_amd64`
  if (options.dryRun) {
    log(`[dry-run] download headscale ${HEADSCALE_VERSION} -> ${target}`)
    return target
  }
  atomicWrite(
    target,
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', '-', url], { maxBuffer: 64 * 1024 * 1024 }),
    0o755,
  )
  log(`headscale installed: ${target}`)
  return target
}

function ensureTailscalePackage(options, hub) {
  const source = options.tailscaleTgz
  const target = join(hub.bootstrapDir, DEFAULT_TAILSCALE_PACKAGE)
  if (source === undefined) {
    const url = `https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz`
    if (options.dryRun) {
      log(`[dry-run] download tailscale ${TAILSCALE_VERSION} -> ${target}`)
      return target
    }
    mkdirSync(hub.bootstrapDir, { recursive: true, mode: 0o700 })
    // 下载失败必须直接抛错，不能留下半截包继续签 join.sh。
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', target, url], { stdio: 'inherit' })
  } else if (!options.dryRun) {
    mkdirSync(hub.bootstrapDir, { recursive: true, mode: 0o700 })
    copyFileSync(source, target)
  }
  if (!options.dryRun) verifyTailscalePackage(target)
  log(`tailscale package: ${target}`)
  return target
}

/** join.sh 用 `tar -xzf ... tailscale tailscaled`，包里必须是顶层同名文件。 */
export function verifyTailscalePackage(path) {
  const listing = execFileSync('tar', ['-tzf', path], { encoding: 'utf8' })
  const entries = new Set(listing.split('\n').map(line => line.replace(/^\.\//, '').trim()))
  for (const required of ['tailscale', 'tailscaled']) {
    if (!entries.has(required)) {
      throw new Error(`tailscale package missing top-level ${required}: ${path}`)
    }
  }
}

function headscaleCommand(options) {
  return options.headscaleBin ?? join(options.netRoot, 'headscale')
}

function headscaleCli(options, paths, args) {
  const bin = headscaleCommand(options)
  const full = ['--config', paths.config, ...args]
  log(`run: ${bin} ${full.join(' ')}`)
  try {
    return execFileSync(bin, full, { stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8')
  } catch (error) {
    const stderr = error instanceof Error ? error.stderr?.toString().trim() : undefined
    throw new Error(`headscale ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`)
  }
}

function ensureHeadscaleUser(options, paths) {
  let users
  try {
    users = JSON.parse(headscaleCli(options, paths, ['users', 'list', '--output', 'json']))
  } catch {
    users = undefined
  }
  if (Array.isArray(users) && users.some(user => user.name === options.user)) {
    log(`headscale user exists: ${options.user}`)
    return
  }
  log(`creating headscale user: ${options.user}`)
  try {
    headscaleCli(options, paths, ['users', 'create', options.user])
  } catch (error) {
    if (!String(error?.message ?? error).includes('already exists')) throw error
    log(`headscale user already exists: ${options.user}`)
  }
}

function parseApiKeyOutput(output) {
  const text = String(output).trim()
  try {
    const parsed = JSON.parse(text)
    for (const field of ['key', 'apiKey', 'api_key', 'prefix']) {
      if (typeof parsed?.[field] === 'string' && parsed[field].trim() !== '') return parsed[field].trim()
    }
  } catch {
    // 不是 JSON：按行取最后一个非空行
  }
  const line = text.split('\n').map(entry => entry.trim()).filter(entry => entry !== '').at(-1)
  if (line !== undefined && !line.includes(' ') && !line.includes(':')) return line
  throw new Error('headscale apikeys create returned no usable key')
}

function ensureApiKey(options, hub, paths) {
  if (existsSync(hub.apiKeyFile) && !options.rotateApiKey) {
    log(`headscale API key kept: ${hub.apiKeyFile}`)
    return
  }
  if (options.dryRun) {
    log(`[dry-run] issue headscale API key -> ${hub.apiKeyFile} (0600, 内容不打印)`)
    return
  }
  const key = parseApiKeyOutput(headscaleCli(options, paths, ['apikeys', 'create', '--expiration', '8760h']))
  atomicWrite(hub.apiKeyFile, `${key}\n`, 0o600)
  log(`headscale API key written: ${hub.apiKeyFile}`)
}

function resolveHubPin(options, hub) {
  if (options.hubPin !== undefined) {
    if (!PIN_PATTERN.test(options.hubPin)) throw new Error('--hub-pin must look like sha256//<base64>')
    return options.hubPin
  }
  if (options.dryRun) {
    log('[dry-run] hub pin <- <hub-root>/state/tls/server.crt')
    return 'sha256//DRYRUNPIN='
  }
  if (!existsSync(hub.serverCert)) {
    throw new Error(`hub certificate not found: ${hub.serverCert}（先运行 install-hub.mjs）`)
  }
  return spkiPin(readFileSync(hub.serverCert, 'utf8'))
}

function detectHubTailnetUrl() {
  const output = runQuiet('tailscale', ['status', '--json'])
  if (output === undefined) return undefined
  try {
    const parsed = JSON.parse(output.toString('utf8'))
    const ips = Array.isArray(parsed.Self?.TailscaleIPs) ? parsed.Self.TailscaleIPs : []
    const ipv4 = ips.find(ip => typeof ip === 'string' && isIpv4(ip))
    return ipv4 === undefined ? undefined : `https://${ipv4}:8443`
  } catch {
    return undefined
  }
}

function resolveHubTailnetUrl(options) {
  if (options.hubTailnetUrl !== undefined) return assertHttpsOrigin(options.hubTailnetUrl, '--hub-tailnet-url')
  if (options.dryRun) {
    log('[dry-run] hub tailnet url <- 本机 tailscale status')
    return 'https://100.64.0.1:8443'
  }
  const detected = detectHubTailnetUrl()
  if (detected !== undefined) return detected
  throw new Error(
    '无法确定 hub 的 tailnet 地址：请在本机入网后重跑，或显式传 --hub-tailnet-url https://<hub-tailnet-ip>:8443',
  )
}

export async function runInit(options) {
  const paths = netPaths(options.netRoot)
  const hub = hubPaths(options.hubRoot)
  const systemdDir = systemdUserDir()
  const controlUrl = assertHttpsOrigin(
    options.controlUrl ?? `https://${options.controlHost}:${DEFAULT_CONTROL_PORT}`,
    '--control-url',
  )
  if (!DNS_NAME_PATTERN.test(options.controlHost)) throw new Error(`invalid --control-host: ${options.controlHost}`)
  if (!isIpv4(options.initialRelayIp)) throw new Error(`invalid --initial-relay-ip: ${options.initialRelayIp}`)

  // Step 1：空闲回环端口
  const used = new Set()
  const httpPort = options.httpPort ?? (await findFreePort(undefined, used))
  used.add(httpPort)
  const grpcPort = options.grpcPort ?? (await findFreePort(undefined, used))
  used.add(grpcPort)
  const metricsPort = options.metricsPort ?? (await findFreePort(undefined, used))
  log(`Step 1: headscale ports http=${httpPort} grpc=${grpcPort} metrics=${metricsPort}`)

  // Step 2：control 证书 + 初始 derp.yaml
  log(`Step 2: issue control certificate for ${options.controlHost}`)
  if (!options.dryRun) mkdirSync(paths.root, { recursive: true, mode: 0o700 })
  issueControlCert(options, paths)
  const initialRegion = {
    regionId: DEFAULT_REGION_ID,
    name: options.initialRelayName,
    ip: options.initialRelayIp,
    derpPort: options.initialRelayDerpPort,
    stunPort: options.initialRelayStunPort,
  }
  const derpContent = existsSync(paths.derp)
    ? mergeDerpRegions(parseDerpConfig(readFileSync(paths.derp, 'utf8')), initialRegion)
    : renderDerpConfig([initialRegion])
  if (options.dryRun) log(`[dry-run] derp.yaml:\n${derpContent}`)
  else atomicWrite(paths.derp, derpContent, 0o600)

  // Step 3：headscale config.yaml + 二进制 + unit
  // headscale v0.29 启动时会读取 policy.path；首次启动前 user 尚未创建，先落一个最小空 ACL 占位。
  log('Step 3: headscale config/unit')
  if (!options.dryRun && !existsSync(paths.acl)) {
    atomicWrite(paths.acl, `${JSON.stringify({ acls: [] }, null, 2)}\n`, 0o600)
  }
  const configContent = renderHeadscaleConfig({
    controlUrl,
    httpPort,
    grpcPort,
    metricsPort,
    noiseKey: paths.noiseKey,
    dbPath: paths.db,
    derpPath: paths.derp,
    aclPath: paths.acl,
    socketPath: paths.socket,
  })
  if (options.dryRun) log(`[dry-run] config.yaml:\n${configContent}`)
  else atomicWrite(paths.config, configContent, 0o600)
  const headscaleBin = installHeadscaleBinary(options, paths)
  writeUnit(
    systemdDir,
    'starhive-headscale.service',
    unitHeadscale({ binPath: headscaleBin, configPath: paths.config }),
    options.dryRun,
  )
  if (!options.dryRun && !options.noSystemd) {
    run('systemctl', ['--user', 'daemon-reload'])
    run('systemctl', ['--user', 'enable', 'starhive-headscale.service'])
    run('systemctl', ['--user', 'restart', 'starhive-headscale.service'])
    await waitFor('headscale /health', () => curlHealth(`http://127.0.0.1:${httpPort}/health`))
    log('Step 3: headscale is healthy')
  }

  // Step 4：user + API key
  log('Step 4: headscale user and API key')
  if (options.dryRun) {
    log(`[dry-run] headscale users create ${options.user}（已存在则跳过）`)
    ensureApiKey(options, hub, paths)
  } else {
    ensureHeadscaleUser(options, paths)
    ensureApiKey(options, hub, paths)
  }

  // Step 5：ACL（user 创建完成后写入完整策略并重载 headscale）
  log('Step 5: ACL')
  const aclContent = renderAcl({ user: options.user })
  validateAcl(aclContent)
  if (options.dryRun) log(`[dry-run] acl.json:\n${aclContent}`)
  else {
    atomicWrite(paths.acl, aclContent, 0o600)
    if (!options.noSystemd) {
      run('systemctl', ['--user', 'restart', 'starhive-headscale.service'])
      await waitFor('headscale /health', () => curlHealth(`http://127.0.0.1:${httpPort}/health`))
    }
  }

  // Step 6：bootstrap
  log('Step 6: bootstrap (tailscale package, CA, join.sh)')
  const tailscalePackage = ensureTailscalePackage(options, hub)
  const bootstrapCa = join(hub.bootstrapDir, 'ca.crt')
  if (!options.dryRun) {
    if (!existsSync(hub.caCert)) throw new Error(`hub CA not found: ${hub.caCert}`)
    copyFileSync(hub.caCert, bootstrapCa)
  }
  const frontPin = options.dryRun
    ? 'sha256//DRYRUNFRONTPIN='
    : spkiPin(readFileSync(paths.frontCert, 'utf8'))
  const hubPin = resolveHubPin(options, hub)
  const hubTailnetUrl = resolveHubTailnetUrl(options)
  const tailscaleSha256 = options.dryRun ? '0'.repeat(64) : sha256File(tailscalePackage)
  const joinScript = renderJoinScript({
    controlUrl,
    controlHost: options.controlHost,
    bootstrapPin: frontPin,
    tailscaleUrl: `${controlUrl}/bootstrap/${DEFAULT_TAILSCALE_PACKAGE}`,
    tailscaleSha256,
    darwinPackages: options.dryRun ? [] : collectDarwinPackages(hub.bootstrapDir, controlUrl),
    caPem: options.dryRun
      ? '-----BEGIN CERTIFICATE-----\nDRY RUN\n-----END CERTIFICATE-----'
      : readFileSync(hub.caCert, 'utf8'),
    hubTailnetUrl,
    hubPin,
  })
  if (options.dryRun) log(`[dry-run] join.sh (${joinScript.length} bytes) -> ${hub.bootstrapDir}/join.sh`)
  else writeJoinScript(hub.bootstrapDir, joinScript)

  // Step 7：net-front
  log('Step 7: net-front unit')
  const frontListen = options.frontListen
  const frontPort = Number(frontListen.slice(frontListen.lastIndexOf(':') + 1))
  if (!Number.isInteger(frontPort)) throw new Error(`invalid --front-listen: ${frontListen}`)
  const nodePath = existsSync(hub.nodeBin) ? hub.nodeBin : process.execPath
  writeUnit(
    systemdDir,
    'starhive-net-front.service',
    unitNetFront({
      nodePath,
      gatewayMain: hub.gatewayMain,
      listen: frontListen,
      certPath: paths.frontCert,
      keyPath: paths.frontKey,
      upstreamPort: httpPort,
      bootstrapDir: hub.bootstrapDir,
    }),
    options.dryRun,
  )
  if (!options.dryRun && !options.noSystemd) {
    run('systemctl', ['--user', 'daemon-reload'])
    run('systemctl', ['--user', 'enable', '--now', 'starhive-net-front.service'])
    await waitFor('net-front /health', () =>
      curlHealth(`https://${options.controlHost}:${frontPort}/health`, [
        '--resolve',
        `${options.controlHost}:${frontPort}:127.0.0.1`,
      ]),
    )
    log('Step 7: net-front is healthy')
  }

  // Step 8：hub state/config.json
  log('Step 8: merge hub state/config.json tailnet')
  const tailnet = {
    controlUrl,
    apiUrl: `http://127.0.0.1:${httpPort}`,
    apiKeyFile: 'state/headscale-api-key',
    user: options.user,
    bootstrapPin: frontPin,
    controlHost: options.controlHost,
    entries: [{ name: options.initialRelayName, publicIp: options.initialRelayIp }],
    hubTailnetUrl,
    hubPin,
    tailscalePackage: DEFAULT_TAILSCALE_PACKAGE,
    deviceTag: TAGS.device,
    adminTag: TAGS.admin,
  }
  assertTailnetConfig(tailnet)
  let existing = {}
  if (existsSync(hub.config)) {
    try {
      existing = JSON.parse(readFileSync(hub.config, 'utf8'))
    } catch {
      throw new Error(`existing config is not valid JSON: ${hub.config}`)
    }
  }
  const merged = mergeHubConfig(existing, tailnet)
  const serialized = `${JSON.stringify(merged, null, 2)}\n`
  if (options.dryRun) log(`[dry-run] hub state/config.json:\n${serialized}`)
  else atomicWrite(hub.config, serialized, 0o600)

  log(`init done${options.dryRun ? ' (dry-run)' : ''}`)
  log(`  控制面：${controlUrl}（入口由 relay add 建立反向隧道后可达）`)
  log(`  API：http://127.0.0.1:${httpPort}`)
  log(`  front 证书：${paths.frontCert}`)
  log(`  bootstrap：${hub.bootstrapDir}`)
  return 0
}

/* ------------------------------------------------------------------ */
/* relay add                                                            */
/* ------------------------------------------------------------------ */

function sshArgs(options, extra = []) {
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    ...extra,
    options.sshTarget,
  ]
}

/** 远端脚本经 `sh -c` 进入 argv（不含密钥）；密钥与二进制只经 stdin 的 tar 流送入。 */
function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function runSsh(options, script, stdin) {
  return execFileSync('ssh', [...sshArgs(options), `sh -c ${shq(script)}`], {
    input: stdin ?? '',
    stdio: [stdin === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
  })
}

/** 把 {name: Buffer} 打成 tar.gz 内存流；私钥/authkey 不落本机明文文件。 */
export function packPayload(files) {
  const staging = mkdtempSync(join(homedir(), '.starhive-net-stage-'))
  try {
    chmodSync(staging, 0o700)
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(staging, name), content, { mode: 0o600 })
    }
    return execFileSync('tar', ['-czf', '-', '-C', staging, ...Object.keys(files)], {
      maxBuffer: 128 * 1024 * 1024,
    })
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function ensureTunnelKey(options) {
  if (existsSync(options.tunnelKey)) {
    log(`tunnel key exists: ${options.tunnelKey}`)
    return
  }
  if (options.dryRun) {
    log(`[dry-run] ssh-keygen -t ed25519 -N '' -f ${options.tunnelKey}`)
    return
  }
  mkdirSync(dirname(options.tunnelKey), { recursive: true, mode: 0o700 })
  run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'starhive-tunnel', '-f', options.tunnelKey], {
    stdio: 'ignore',
  })
  log(`tunnel key created: ${options.tunnelKey}`)
}

const REMOTE_TUNNEL_SETUP = `set -eu
sudo -n true || { echo "需要中继上的免密 sudo" >&2; exit 1; }
if ! id -u "$STARHIVE_TUNNEL_USER" >/dev/null 2>&1; then
  sudo useradd --system --create-home --home-dir /var/lib/starhive-tunnel --shell /usr/sbin/nologin "$STARHIVE_TUNNEL_USER"
else
  sudo usermod --shell /usr/sbin/nologin "$STARHIVE_TUNNEL_USER"
fi
sudo install -d -m 700 -o "$STARHIVE_TUNNEL_USER" -g "$STARHIVE_TUNNEL_USER" /var/lib/starhive-tunnel/.ssh
TMP_KEYS=$(mktemp)
cat > "$TMP_KEYS"
sudo install -m 600 -o "$STARHIVE_TUNNEL_USER" -g "$STARHIVE_TUNNEL_USER" "$TMP_KEYS" /var/lib/starhive-tunnel/.ssh/authorized_keys
rm -f "$TMP_KEYS"
printf '%s' "$STARHIVE_SSHD_DROPIN" | sudo tee /etc/ssh/sshd_config.d/90-starhive-tunnel.conf >/dev/null
sudo chmod 644 /etc/ssh/sshd_config.d/90-starhive-tunnel.conf
sudo sshd -t
if systemctl is-active --quiet ssh.service 2>/dev/null; then
  sudo systemctl reload ssh.service
elif systemctl is-active --quiet sshd.service 2>/dev/null; then
  sudo systemctl reload sshd.service
else
  echo "未找到活动的 ssh.service/sshd.service，已通过 sshd -t，需手动 reload" >&2
fi
`

function setupRemoteTunnelUser(options, paths) {
  const publicKey = options.dryRun
    ? '<tunnel public key>'
    : readFileSync(`${options.tunnelKey}.pub`, 'utf8')
  const dropin = renderSshdDropin({ user: DEFAULT_TUNNEL_USER })
  if (options.dryRun) {
    log(`[dry-run] remote setup on ${options.sshTarget}:`)
    log(REMOTE_TUNNEL_SETUP)
    log(`[dry-run] sshd drop-in:\n${dropin}`)
    return
  }
  log(`Step 1: create ${DEFAULT_TUNNEL_USER} on ${options.sshTarget}`)
  const header = [
    `STARHIVE_TUNNEL_USER=${shq(DEFAULT_TUNNEL_USER)}`,
    `STARHIVE_SSHD_DROPIN=${shq(dropin)}`,
  ].join('\n')
  runSsh(options, `${header}\n${REMOTE_TUNNEL_SETUP}`, publicKey)
}

function setupLocalTunnel(options, paths) {
  const envPath = join(paths.tunnelsDir, `${systemdEscapeInstance(options.alias)}.env`)
  const envContent = renderTunnelEnv({
    tunnelKey: options.tunnelKey,
    publicIp: options.publicIp,
    frontPort: 18443,
  })
  const unitName = `starhive-net-tunnel@${systemdEscapeInstance(options.alias)}.service`
  const templatePath = join(systemdUserDir(), 'starhive-net-tunnel@.service')
  if (options.dryRun) {
    log(`[dry-run] write ${templatePath}:\n${unitNetTunnelTemplate()}`)
    log(`[dry-run] write ${envPath}:\n${envContent}`)
    log(`[dry-run] systemctl --user enable --now ${unitName}`)
    return
  }
  atomicWrite(templatePath, unitNetTunnelTemplate(), 0o644)
  atomicWrite(envPath, envContent, 0o600)
  run('systemctl', ['--user', 'daemon-reload'])
  run('systemctl', ['--user', 'enable', '--now', unitName])
  log(`Step 2: tunnel unit started: ${unitName}`)
}

async function waitTunnelHealth(options) {
  const port = DEFAULT_CONTROL_PORT
  await waitFor(
    `control front through ${options.publicIp}:${port}`,
    () => curlHealth(`https://${options.controlHost}:${port}/health`, [
      '--resolve',
      `${options.controlHost}:${port}:${options.publicIp}`,
      '--cacert',
      join(hubPaths(options.hubRoot).bootstrapDir, 'ca.crt'),
    ]),
    90_000,
    2_000,
  )
  log(`Step 2: control front reachable at ${options.publicIp}:${port}`)
}

async function createRelayPreAuthKey(options, hub) {
  const config = JSON.parse(readFileSync(hub.config, 'utf8'))
  if (typeof config?.tailnet?.apiUrl !== 'string') throw new Error('hub config missing tailnet.apiUrl: run init first')
  const client = new HeadscaleClient({
    apiUrl: config.tailnet.apiUrl,
    apiKeyFile: hub.apiKeyFile,
    user: config.tailnet.user ?? DEFAULT_TAILNET_USER,
  })
  const key = await client.createPreAuthKey({
    expiration: new Date(Date.now() + 30 * 60 * 1000),
    aclTags: [TAGS.relay],
  })
  if (!key.key.startsWith('tskey-') && !key.key.startsWith('hskey-')) {
    throw new Error('headscale returned an unexpected pre-auth key')
  }
  return key.key
}

const TAILSCALED_UNIT = `[Unit]
Description=Tailscale node agent (starhive relay)
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
RuntimeDirectory=tailscale
RuntimeDirectoryMode=0755
StateDirectory=tailscale
StateDirectoryMode=0700
ExecStart=/usr/local/bin/tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/run/tailscale/tailscaled.sock --no-logs-no-support
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`

/** 中继侧入网脚本：payload tar 含 tailscale.tgz、starhive-net.crt、authkey、tailscaled.service。 */
const REMOTE_TAILSCALE_INSTALL = `set -eu
sudo -n true || { echo "需要中继上的免密 sudo" >&2; exit 1; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
(umask 077; tar -xzf - -C "$TMP")
tar -xzf "$TMP/tailscale.tgz" -C "$TMP" tailscale tailscaled
sudo install -m 755 "$TMP/tailscale" /usr/local/bin/tailscale
sudo install -m 755 "$TMP/tailscaled" /usr/local/bin/tailscaled
sudo install -d -m 755 /usr/local/share/ca-certificates
sudo install -m 644 "$TMP/starhive-net.crt" /usr/local/share/ca-certificates/starhive-net.crt
sudo update-ca-certificates >/dev/null 2>&1 || sudo update-ca-certificates
: > "$TMP/hosts"
if [ -e /etc/hosts ]; then
  sudo cat /etc/hosts \\
    | awk 'BEGIN{skip=0} /^# starhive-net begin$/{skip=1;next} /^# starhive-net end$/{skip=0;next} !skip' \\
    > "$TMP/hosts"
  [ -s "$TMP/hosts" ] || { echo "/etc/hosts 读取失败，拒绝覆盖" >&2; exit 1; }
fi
printf '%s\\n' '# starhive-net begin' "$STARHIVE_CONTROL_IP $STARHIVE_CONTROL_HOST" '# starhive-net end' >> "$TMP/hosts"
sudo install -m 644 "$TMP/hosts" /etc/hosts
sudo install -d -m 755 /var/lib/tailscale /run/tailscale
sudo install -m 644 "$TMP/tailscaled.service" /etc/systemd/system/tailscaled.service
sudo systemctl daemon-reload
sudo systemctl enable --now tailscaled.service
JOINED=0
if sudo tailscale status --json 2>/dev/null | grep -Eq '"BackendState"[[:space:]]*:[[:space:]]*"Running"'; then JOINED=1; fi
if [ "$JOINED" = "0" ]; then
  HOSTNAME_VALUE=$(hostname 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-' | cut -c1-63)
  [ -n "$HOSTNAME_VALUE" ] || HOSTNAME_VALUE=starhive-relay
  sudo -n tailscale up --login-server="$STARHIVE_CONTROL_URL" --auth-key="file:$TMP/authkey" --hostname="$HOSTNAME_VALUE" --accept-dns=false
fi
echo "relay joined tailnet"
`

async function joinRelayTailnet(options, paths, hub) {
  const packagePath = join(hub.bootstrapDir, DEFAULT_TAILSCALE_PACKAGE)
  if (options.dryRun) {
    log(`[dry-run] issue tag ${TAGS.relay} pre-auth key（经 stdin，不进 argv）`)
    log(`[dry-run] install tailscale/CA/hosts/tailscaled on ${options.sshTarget} and join tailnet`)
    return
  }
  log('Step 3: relay joins tailnet')
  if (!existsSync(packagePath)) throw new Error(`tailscale package not found: ${packagePath}`)
  if (!existsSync(hub.caCert)) throw new Error(`hub CA not found: ${hub.caCert}`)
  const authKey = await createRelayPreAuthKey(options, hub)
  const payload = packPayload({
    'tailscale.tgz': readFileSync(packagePath),
    'starhive-net.crt': readFileSync(hub.caCert),
    authkey: Buffer.from(authKey),
    'tailscaled.service': Buffer.from(TAILSCALED_UNIT),
  })
  const controlUrl = options.controlUrl ?? `https://${options.controlHost}:${DEFAULT_CONTROL_PORT}`
  const envPrefix = [
    `STARHIVE_CONTROL_IP=${shq(options.publicIp)}`,
    `STARHIVE_CONTROL_HOST=${shq(options.controlHost)}`,
    `STARHIVE_CONTROL_URL=${shq(controlUrl)}`,
  ].join('\n')
  runSsh(options, `${envPrefix}\n${REMOTE_TAILSCALE_INSTALL}`, payload)
  log('Step 3: relay joined tailnet')
}

/** derper 安装：二进制、证书、私钥、unit 全部经 stdin 的 tar 流送入。 */
function installDerper(options, paths) {
  const certBase = join(paths.derpCertDir, options.publicIp)
  if (options.dryRun) {
    log(`[dry-run] install derper -> /usr/local/bin/derper, certs ${certBase}.{crt,key}, unit starhive-derper.service`)
    return
  }
  log('Step 4: install derper')
  const binary =
    options.derperBin !== undefined
      ? readFileSync(options.derperBin)
      : execFileSync('curl', ['-fsSL', '--retry', '3', '-o', '-', `https://pkgs.tailscale.com/stable/derper_${DERPER_VERSION}_linux_amd64`], {
          maxBuffer: 128 * 1024 * 1024,
        })
  const payload = packPayload({
    derper: binary,
    cert: readFileSync(`${certBase}.crt`),
    key: readFileSync(`${certBase}.key`),
    'starhive-derper.service': Buffer.from(unitDerper(options)),
  })
  const script = `set -eu
sudo -n true || { echo "需要中继上的免密 sudo" >&2; exit 1; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
(umask 077; tar -xzf - -C "$TMP")
sudo install -m 755 "$TMP/derper" /usr/local/bin/derper
sudo install -d -m 700 /etc/starhive-derper/certs
sudo install -m 644 "$TMP/cert" /etc/starhive-derper/certs/${options.publicIp}.crt
sudo install -m 600 "$TMP/key" /etc/starhive-derper/certs/${options.publicIp}.key
sudo install -m 644 "$TMP/starhive-derper.service" /etc/systemd/system/starhive-derper.service
sudo systemctl daemon-reload
sudo systemctl enable --now starhive-derper.service
echo "derper started"
`
  runSsh(options, script, payload)
  log('Step 4: derper installed and started')
}

function issueDerpCert(options, paths) {
  const gatewayMain = hubPaths(options.hubRoot).gatewayMain
  const outDir = paths.derpCertDir
  if (options.dryRun) {
    log(`[dry-run] tls issue --out ${outDir} --name ${options.publicIp} --san ${options.publicIp}`)
    return
  }
  run(process.execPath, [
    gatewayMain,
    'tls',
    'issue',
    '--out',
    outDir,
    '--name',
    options.publicIp,
    '--san',
    options.publicIp,
    '--ca-dir',
    options.caDir,
  ])
}

async function updateDerpAndHub(options, paths, hub) {
  const derpCertPath = join(paths.derpCertDir, `${options.publicIp}.crt`)
  const certName =
    !options.dryRun && existsSync(derpCertPath)
      ? `sha256-raw:${createHash('sha256').update(new X509Certificate(readFileSync(derpCertPath, 'utf8')).raw).digest('hex')}`
      : undefined
  const region = {
    regionId: options.regionId,
    code: options.alias,
    name: options.label,
    ip: options.publicIp,
    derpPort: options.derpPort,
    stunPort: options.stunPort,
    ...(certName !== undefined ? { certName } : {}),
  }
  const existingRegions = existsSync(paths.derp) ? parseDerpConfig(readFileSync(paths.derp, 'utf8')) : []
  const derpContent = mergeDerpRegions(existingRegions, region)
  if (options.dryRun) {
    log(`[dry-run] derp.yaml:\n${derpContent}`)
  } else {
    atomicWrite(paths.derp, derpContent, 0o600)
    run('systemctl', ['--user', 'restart', 'starhive-headscale.service'])
    await waitFor('headscale /health', async () => {
      const config = readFileSync(paths.config, 'utf8')
      const match = /listen_addr: 127\.0\.0\.1:(\d+)/.exec(config)
      return match !== null && curlHealth(`http://127.0.0.1:${match[1]}/health`)
    })
    log('Step 5: derp.yaml updated; headscale restarted')
  }

  // hub state/config.json
  let existing = {}
  if (existsSync(hub.config)) {
    try {
      existing = JSON.parse(readFileSync(hub.config, 'utf8'))
    } catch {
      throw new Error(`existing config is not valid JSON: ${hub.config}`)
    }
  }
  const current = existing?.tailnet
  if (typeof current !== 'object' || current === null) {
    if (options.dryRun) {
      log('[dry-run] hub state/config.json 尚无 tailnet 段，真实运行会在此停止（先 init）')
      return
    }
    throw new Error('hub state/config.json 没有 tailnet 段：先运行 install-net.mjs init')
  }
  const tailnet = {
    ...current,
    entries: upsertTailnetEntry(current.entries ?? [], {
      name: options.alias,
      publicIp: options.publicIp,
      ...(options.label !== undefined ? { label: options.label } : {}),
    }),
  }
  if (options.hubTailnetUrl !== undefined) {
    tailnet.hubTailnetUrl = assertHttpsOrigin(options.hubTailnetUrl, '--hub-tailnet-url')
  }
  assertTailnetConfig(tailnet)
  const merged = mergeHubConfig(existing, tailnet)
  const serialized = `${JSON.stringify(merged, null, 2)}\n`
  if (options.dryRun) {
    log(`[dry-run] hub state/config.json:\n${serialized}`)
  } else {
    atomicWrite(hub.config, serialized, 0o600)
    log(`Step 5: hub tailnet entries updated (${tailnet.entries.map(entry => entry.name).join(', ')})`)
  }

  // join.sh 重新渲染（bootstrapPin 与 ca 不变，entries 变化不影响脚本，但保持幂等）
  if (!options.dryRun) {
    rerenderJoinScript(tailnet, hub)
    log('Step 5: join.sh re-rendered')
  }
}

/** 按 hub config 的 tailnet 段与 bootstrap 目录现状重写 join.sh（hub 启动时也会做同样的事）。 */
function rerenderJoinScript(tailnet, hub) {
  const joinScript = renderJoinScript({
    controlUrl: tailnet.controlUrl,
    controlHost: tailnet.controlHost,
    bootstrapPin: tailnet.bootstrapPin,
    tailscaleUrl: `${tailnet.controlUrl}/bootstrap/${tailnet.tailscalePackage}`,
    tailscaleSha256: sha256File(join(hub.bootstrapDir, tailnet.tailscalePackage)),
    darwinPackages: collectDarwinPackages(hub.bootstrapDir, tailnet.controlUrl),
    caPem: readFileSync(hub.caCert, 'utf8'),
    hubTailnetUrl: tailnet.hubTailnetUrl,
    hubPin: tailnet.hubPin,
  })
  writeJoinScript(hub.bootstrapDir, joinScript)
}

/* ------------------------------------------------------------------ */
/* macos：交叉编译 macOS 版 tailscale 并放进 bootstrap 目录                */
/* ------------------------------------------------------------------ */

export function parseMacosArgs(argv) {
  const { flags, positionals } = splitFlags(argv)
  if (flags.has('--help') || flags.has('-h')) return undefined
  if (positionals.length > 0) throw new Error(`unexpected argument: ${positionals[0]}`)
  rejectUnknown(flags, ['--net-root', '--hub-root', '--dry-run'])
  const options = baseOptions()
  applyCommonOptions(options, flags)
  return options
}

/** Go 工具链装在 <net-root>/toolchain/go<ver>；先校验 sha256 再解压，解压完整后才改名就位。 */
function ensureGoToolchain(options) {
  const toolchainDir = join(options.netRoot, 'toolchain')
  const goRoot = join(toolchainDir, `go${GO_VERSION}`)
  const goBin = join(goRoot, 'bin', 'go')
  if (existsSync(goBin)) return goBin
  const url = `https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz`
  if (options.dryRun) {
    log(`[dry-run] download ${url} -> ${goRoot}`)
    return goBin
  }
  mkdirSync(toolchainDir, { recursive: true, mode: 0o700 })
  const archive = join(toolchainDir, `go${GO_VERSION}.tgz.tmp-${process.pid}`)
  const staging = `${goRoot}.tmp-${process.pid}`
  try {
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', archive, url], { stdio: 'inherit' })
    const actual = sha256File(archive)
    if (actual !== GO_SHA256) throw new Error(`go toolchain sha256 mismatch: ${actual}`)
    mkdirSync(staging, { recursive: true })
    execFileSync('tar', ['-xzf', archive, '-C', staging, '--strip-components=1'])
    renameSync(staging, goRoot)
  } finally {
    rmSync(archive, { force: true })
    rmSync(staging, { recursive: true, force: true })
  }
  log(`go toolchain installed: ${goRoot}`)
  return goBin
}

function buildDarwinPackages(options, hub, goBin) {
  const toolchainDir = join(options.netRoot, 'toolchain')
  const gopath = join(toolchainDir, 'gopath')
  const { GOBIN: _ignored, ...inherited } = process.env // 交叉编译的 go install 不允许设置 GOBIN
  const env = {
    ...inherited,
    GOPATH: gopath,
    GOCACHE: join(toolchainDir, 'gocache'),
    GOTOOLCHAIN: 'local',
    GOFLAGS: '-trimpath',
    CGO_ENABLED: '0',
    GOOS: 'darwin',
  }
  for (const platform of DARWIN_PLATFORMS) {
    const goarch = platform.slice('darwin-'.length)
    const target = join(hub.bootstrapDir, darwinPackageName(platform))
    if (options.dryRun) {
      log(`[dry-run] build tailscale ${TAILSCALE_VERSION} for ${platform} -> ${target}`)
      continue
    }
    run(
      goBin,
      [
        'install',
        '-ldflags=-s -w',
        `tailscale.com/cmd/tailscale@v${TAILSCALE_VERSION}`,
        `tailscale.com/cmd/tailscaled@v${TAILSCALE_VERSION}`,
      ],
      { env: { ...env, GOARCH: goarch } },
    )
    mkdirSync(hub.bootstrapDir, { recursive: true, mode: 0o700 })
    const tmp = `${target}.tmp-${process.pid}`
    try {
      execFileSync('tar', ['-czf', tmp, '-C', join(gopath, 'bin', `darwin_${goarch}`), 'tailscale', 'tailscaled'])
      verifyTailscalePackage(tmp)
      chmodSync(tmp, 0o644)
      renameSync(tmp, target)
    } finally {
      rmSync(tmp, { force: true })
    }
    log(`tailscale package: ${target}`)
  }
}

export async function runMacos(options) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('macOS 包只能在 Linux x86_64 的 hub 上构建')
  }
  const hub = hubPaths(options.hubRoot)
  if (!existsSync(hub.config) && !options.dryRun) {
    throw new Error(`hub config not found: ${hub.config}（先运行 install-net.mjs init）`)
  }
  const goBin = ensureGoToolchain(options)
  buildDarwinPackages(options, hub, goBin)
  if (options.dryRun) {
    log(`[dry-run] join.sh re-render -> ${hub.bootstrapDir}/join.sh`)
    return 0
  }
  const tailnet = JSON.parse(readFileSync(hub.config, 'utf8'))?.tailnet
  if (typeof tailnet !== 'object' || tailnet === null) {
    throw new Error('hub state/config.json 没有 tailnet 段：先运行 install-net.mjs init')
  }
  rerenderJoinScript(tailnet, hub)
  log('join.sh re-rendered（含 macOS 包）')
  return 0
}

export async function runRelayAdd(options) {
  const paths = netPaths(options.netRoot)
  const hub = hubPaths(options.hubRoot)
  if (!isIpv4(options.publicIp)) throw new Error(`invalid --public-ip: ${options.publicIp}`)
  if (!existsSync(hub.config) && !options.dryRun) {
    throw new Error(`hub config not found: ${hub.config}（先运行 install-net.mjs init）`)
  }

  ensureTunnelKey(options)
  setupRemoteTunnelUser(options, paths)
  setupLocalTunnel(options, paths)
  if (options.dryRun) {
    log(`[dry-run] curl --resolve ${options.controlHost}:${DEFAULT_CONTROL_PORT}:${options.publicIp} https://${options.controlHost}:${DEFAULT_CONTROL_PORT}/health`)
  } else {
    await waitTunnelHealth(options)
  }

  await joinRelayTailnet(options, paths, hub)
  issueDerpCert(options, paths)
  installDerper(options, paths)
  await updateDerpAndHub(options, paths, hub)

  log(`relay add done${options.dryRun ? ' (dry-run)' : ''}: ${options.alias} (${options.publicIp})`)
  return 0
}

/* ------------------------------------------------------------------ */
/* CLI                                                                  */
/* ------------------------------------------------------------------ */

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv
  if (command === undefined || command === '--help' || command === '-h') {
    process.stdout.write(USAGE)
    return 0
  }
  try {
    if (command === 'init') {
      const options = parseInitArgs(rest)
      if (options === undefined) {
        process.stdout.write(USAGE)
        return 0
      }
      return await runInit(options)
    }
    if (command === 'relay') {
      const [action, ...relayArgs] = rest
      if (action !== 'add') {
        process.stderr.write('usage: node scripts/install-net.mjs relay add <alias> [options]\n')
        return 2
      }
      const options = parseRelayArgs(relayArgs)
      if (options === undefined) {
        process.stdout.write(USAGE)
        return 0
      }
      return await runRelayAdd(options)
    }
    if (command === 'macos') {
      const options = parseMacosArgs(rest)
      if (options === undefined) {
        process.stdout.write(USAGE)
        return 0
      }
      return await runMacos(options)
    }
    process.stderr.write(`unknown command: ${command}\n`)
    return 2
  } catch (error) {
    process.stderr.write(`[install-net] ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
