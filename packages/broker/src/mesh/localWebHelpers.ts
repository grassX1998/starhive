import { createHash, X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_WEB_PORT,
  nodeWebConfigSchema,
  type NodeWebConfig,
  type PairingEndpoint,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import type { DeviceTlsMaterial } from '../shared/tlsMaterial.js'

const NODE_CONFIG_VERSION = 1

interface StoredNodeConfig {
  version: number
  web: NodeWebConfig
}

export function isLoopbackAdvertiseHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    normalized === '127.0.0.1' ||
    normalized.startsWith('127.')
  )
}

const IGNORED_LAN_IFACE_PATTERN =
  /^(?:lo\d*|docker\d*|br-|veth|virbr|utun\d*|tailscale\d*|wg\d*|tun\d*|tap\d*|cni|flannel|kube-)/i

function isTailnetCgnatIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127
}

function isLinkLocalIpv4(ip: string): boolean {
  return ip.startsWith('169.254.')
}

/**
 * 收集本机可用局域网 IPv4 地址（排除回环、链路本地、Tailnet 100.64.0.0/10 与容器/隧道虚拟网卡），
 * 最多返回 2 个候选地址以控制二维码载荷体积。
 */
export function collectLanIpv4Hosts(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
  maxCount = 2,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const [name, list] of Object.entries(ifaces)) {
    if (list === undefined || IGNORED_LAN_IFACE_PATTERN.test(name)) continue
    for (const info of list) {
      if (info.internal) continue
      const family = info.family as string | number
      if (family !== 'IPv4' && family !== 4) continue
      const ip = info.address.trim()
      if (
        ip === '' ||
        isLoopbackAdvertiseHost(ip) ||
        isLinkLocalIpv4(ip) ||
        isTailnetCgnatIpv4(ip) ||
        seen.has(ip)
      ) {
        continue
      }
      seen.add(ip)
      out.push(ip)
      if (out.length >= maxCount) return out
    }
  }
  return out
}

export function buildPairingEndpoints(input: {
  tailnetIp?: string
  lanIps: readonly string[]
  peerPort: number
  webPort?: number
  boundHosts: readonly string[]
  peerBoundHosts?: readonly string[]
}): { endpoints: PairingEndpoint[]; lanEndpoints: PairingEndpoint[] } {
  const toEp = (host: string): PairingEndpoint => ({
    host,
    port: input.peerPort,
    ...(input.webPort !== undefined && input.boundHosts.includes(host)
      ? { webPort: input.webPort }
      : {}),
  })

  const endpoints: PairingEndpoint[] = []
  const tip = input.tailnetIp?.trim()
  if (tip !== undefined && tip !== '' && !isLoopbackAdvertiseHost(tip)) {
    endpoints.push(toEp(tip))
  }

  const peerBound = input.peerBoundHosts?.map(h => h.trim()).filter(h => h !== '')
  const filterLanByPeerBound =
    peerBound !== undefined &&
    !peerBound.includes('0.0.0.0') &&
    !peerBound.includes('::')

  const lanEndpoints: PairingEndpoint[] = []
  const seenLan = new Set<string>(endpoints.map(e => e.host))
  for (const raw of input.lanIps) {
    const ip = raw.trim()
    if (ip === '' || isLoopbackAdvertiseHost(ip) || seenLan.has(ip)) continue
    if (filterLanByPeerBound && !peerBound.includes(ip)) continue
    seenLan.add(ip)
    lanEndpoints.push(toEp(ip))
  }

  // 仅当既无 Tailnet IP 又无任何局域网 IP 时回退 127.0.0.1，避免冗余回环地址占满二维码空间。
  if (endpoints.length === 0 && lanEndpoints.length === 0) {
    endpoints.push(toEp('127.0.0.1'))
  }
  return { endpoints, lanEndpoints }
}

export function isAddrInUseError(error: unknown): boolean {
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'EADDRINUSE'
  ) {
    return true
  }
  return error instanceof Error && error.message.includes('EADDRINUSE')
}

export function defaultWebConfig(overrides?: Partial<NodeWebConfig>): NodeWebConfig {
  return {
    enabled: overrides?.enabled ?? false,
    bind: overrides?.bind ?? 'loopback',
    port: overrides?.port ?? DEFAULT_WEB_PORT,
    ...(overrides?.proxyTargets !== undefined ? { proxyTargets: overrides.proxyTargets } : {}),
  }
}

export function loadStoredNodeConfig(
  configPath: string,
  overrides?: Partial<NodeWebConfig>,
): NodeWebConfig {
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<StoredNodeConfig>
      const parsed = nodeWebConfigSchema.safeParse(raw.web)
      if (parsed.success) {
        const proxyTargets = overrides?.proxyTargets ?? parsed.data.proxyTargets
        return {
          enabled: overrides?.enabled ?? parsed.data.enabled,
          bind: overrides?.bind ?? parsed.data.bind,
          port: overrides?.port ?? parsed.data.port,
          ...(proxyTargets !== undefined ? { proxyTargets } : {}),
        }
      }
    } catch {
      // ignore corrupted config
    }
  }
  return defaultWebConfig(overrides)
}

export function persistStoredNodeConfig(configPath: string, web: NodeWebConfig): void {
  const payload: StoredNodeConfig = { version: NODE_CONFIG_VERSION, web }
  atomicWriteJsonSync(configPath, payload, 0o600)
}

export function tlsPublicInfoOf(material: DeviceTlsMaterial): {
  caFingerprint: string
  serverPin: string
  caUrl: string
} {
  const caCert = new X509Certificate(material.caPem)
  const serverCert = new X509Certificate(material.certPem)
  const spki = serverCert.publicKey.export({ type: 'spki', format: 'der' })
  return {
    caFingerprint: createHash('sha256').update(caCert.raw).digest('hex'),
    serverPin: `sha256//${createHash('sha256').update(spki).digest('base64')}`,
    caUrl: '/ca.crt',
  }
}

export function extractCertSanIps(certPem: string): string[] {
  try {
    const san = new X509Certificate(certPem).subjectAltName ?? ''
    const ips: string[] = []
    for (const part of san.split(',')) {
      const trimmed = part.trim()
      if (trimmed.startsWith('IP Address:')) {
        const ip = trimmed.slice('IP Address:'.length).trim()
        if (ip !== '' && ip !== '0:0:0:0:0:0:0:1' && ip !== '::1') ips.push(ip)
      }
    }
    return ips
  } catch {
    return []
  }
}

export function resolveLocalWebListenHosts(
  bind: NodeWebConfig['bind'],
  tailnetIp: string | undefined,
  certPem: string | undefined,
): string[] {
  const hosts = ['127.0.0.1']
  if (bind !== 'tailnet') return hosts
  if (tailnetIp !== undefined && tailnetIp !== '' && tailnetIp !== '127.0.0.1' && !hosts.includes(tailnetIp)) {
    hosts.push(tailnetIp)
  }
  if (certPem !== undefined) {
    for (const sanIp of extractCertSanIps(certPem)) {
      if (!hosts.includes(sanIp)) hosts.push(sanIp)
    }
  }
  return hosts
}

/**
 * 若 `<root>/state/tls/{device.key,device.crt,ca.crt}` 存在且未过期（例如受系统钥匙串信任的私有 CA 签发证书），
 * 本地 Web 服务优先复用该证书，使浏览器在 Zero-Hub 切换后依然零告警直接访问。
 */
export function loadTrustedWebTlsFromDisk(root: string): DeviceTlsMaterial | null {
  const tlsDir = join(root, 'state', 'tls')
  const keyPath = join(tlsDir, 'device.key')
  const certPath = join(tlsDir, 'device.crt')
  const caPath = join(tlsDir, 'ca.crt')
  if (!existsSync(keyPath) || !existsSync(certPath) || !existsSync(caPath)) return null
  try {
    const keyPem = readFileSync(keyPath, 'utf8')
    const certPem = readFileSync(certPath, 'utf8')
    const caPem = readFileSync(caPath, 'utf8')
    const cert = new X509Certificate(certPem)
    const validToMs = Date.parse(cert.validTo)
    if (!Number.isFinite(validToMs) || validToMs <= Date.now() + 60_000) return null
    return {
      keyPem,
      certPem,
      caPem,
      expiresAt: new Date(validToMs).toISOString(),
    }
  } catch {
    return null
  }
}
