import type { DeviceSummary } from '../common.js'
import {
  TAILNET_SYSTEM_TAGS,
  type TailnetBaselineRule,
  type TailnetNodeKind,
  type TailnetNodeRouteInfo,
  type TailnetNodeView,
} from '../tailnetPolicy.js'

/** 纯数据 Headscale 节点形状（供 protocol 编译器跨 broker 与 gateway 复用，不碰 IO）。 */
export interface HeadscaleNodeLike {
  id: string
  name: string
  givenName: string
  ipAddresses: string[]
  online: boolean
  tags: string[]
  availableRoutes: string[]
  approvedRoutes: string[]
  subnetRoutes: string[]
  lastSeen?: string
}

export const TAILNET_DEFAULT_PEER_PORT = 8445
export const TAILNET_DEFAULT_HUB_PORT = 8443
export const TAILNET_EGRESS_PROXY_PORT = 10808
const BASE_DOMAIN = 'hive.internal'

export const SYSTEM_TAG_SET = new Set<string>(TAILNET_SYSTEM_TAGS)

export const TAG_HUB = 'tag:starhive-hub'
export const TAG_DEVICE = 'tag:starhive-device'
export const TAG_ADMIN = 'tag:starhive-admin'
export const TAG_RELAY = 'tag:starhive-relay'
export const TAG_CLIENT = 'tag:starhive-client'

/** 禁止审批的危险/冲突子网段（避免路由劫持导致 Tailnet 或既有管理网失联）。 */
const RESERVED_IPV4_CIDRS: ReadonlyArray<{ cidr: string; reason: string }> = [
  { cidr: '100.64.0.0/10', reason: '与 Starhive Tailnet 地址段 (100.64.0.0/10) 冲突' },
  { cidr: '127.0.0.0/8', reason: '与本机回环地址段 (127.0.0.0/8) 冲突' },
  { cidr: '169.254.0.0/16', reason: '与链路本地地址段 (169.254.0.0/16) 冲突' },
]

export const SYSTEM_BASELINE_RULES: readonly TailnetBaselineRule[] = [
  {
    id: 'mesh-p2p',
    title: 'Mesh P2P 对等直连',
    src: TAG_DEVICE,
    dst: `${TAG_DEVICE}:${TAILNET_DEFAULT_PEER_PORT}, ${TAG_HUB}:${TAILNET_DEFAULT_PEER_PORT}`,
    reason: 'mesh.v1 / workspace.v1 设备间 mTLS 对等直连与 CRDT 状态同步',
  },
  {
    id: 'client-minimal',
    title: '客户端最小权限',
    src: TAG_CLIENT,
    dst: `${TAG_DEVICE}:${TAILNET_DEFAULT_HUB_PORT},${TAILNET_DEFAULT_PEER_PORT}, ${TAG_HUB}:${TAILNET_DEFAULT_HUB_PORT},${TAILNET_DEFAULT_PEER_PORT}`,
    reason: 'Android / 桌面客户端仅可访问域内节点的 :8443 Web 与 :8445 Peer 端口，禁止横向访问其他端口',
  },
  {
    id: 'admin-guard',
    title: '管理员防自锁',
    src: TAG_ADMIN,
    dst: '*:*',
    reason: '确保只入网管理终端始终可达，防止策略误配置自锁',
  },
  {
    id: 'relay-minimal',
    title: 'DERP 中继最小权限（已收敛）',
    src: TAG_RELAY,
    dst: 'icmp → 全网节点（禁止访问任意 TCP/UDP 业务端口）',
    reason: '满足 derper --verify-clients 节点可见性，替代旧高危 *:* 放行',
  },
  {
    id: 'device-hub',
    title: '过渡期兼容通道',
    src: TAG_DEVICE,
    dst: `${TAG_HUB}:${TAILNET_DEFAULT_HUB_PORT}`,
    reason: '兼容尚未切换至纯 Zero-Hub 的旧设备心跳与证书续签',
  },
  {
    id: 'hub-manage',
    title: '组网协调与出口代理（兼容）',
    src: TAG_HUB,
    dst: `${TAG_DEVICE}:*, ${TAG_RELAY}:${TAILNET_EGRESS_PROXY_PORT}`,
    reason: '兼容旧版协调节点管理设备与访问中继出口代理',
  },
]

export interface CompiledAclRule {
  action: 'accept'
  proto?: string
  src: string[]
  dst: string[]
}

export interface CompiledPolicyTest {
  src: string
  proto?: string
  accept?: string[]
  deny?: string[]
}

export interface CompiledHeadscalePolicy {
  hosts: Record<string, string>
  tagOwners: Record<string, string[]>
  acls: CompiledAclRule[]
  tests?: CompiledPolicyTest[]
}

function ipv4ToUint32(ip: string): number | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const num = Number(part)
    if (num < 0 || num > 255) return undefined
    value = (value << 8) | num
  }
  return value >>> 0
}

function isIpv4(ip: string): boolean {
  return ipv4ToUint32(ip) !== undefined
}

function parseIpv4Cidr(cidr: string): { network: number; mask: number; prefix: number } | undefined {
  const slash = cidr.indexOf('/')
  if (slash === -1) return undefined
  const ipStr = cidr.slice(0, slash)
  const prefixStr = cidr.slice(slash + 1)
  if (!/^\d{1,2}$/.test(prefixStr)) return undefined
  const prefix = Number(prefixStr)
  if (prefix < 0 || prefix > 32) return undefined
  const ip = ipv4ToUint32(ipStr)
  if (ip === undefined) return undefined
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return { network: (ip & mask) >>> 0, mask, prefix }
}

function ipv4CidrsOverlap(a: string, b: string): boolean {
  const pa = parseIpv4Cidr(a)
  const pb = parseIpv4Cidr(b)
  if (pa === undefined || pb === undefined) return false
  const minMask = pa.prefix <= pb.prefix ? pa.mask : pb.mask
  return ((pa.network & minMask) >>> 0) === ((pb.network & minMask) >>> 0)
}

export function isExitNodeRoute(cidr: string): boolean {
  return cidr === '0.0.0.0/0' || cidr === '::/0'
}

export function checkRouteDanger(cidr: string): { danger: boolean; dangerReason?: string } {
  if (isExitNodeRoute(cidr)) return { danger: false }
  if (cidr.includes(':')) {
    if (cidr.toLowerCase().startsWith('fd7a:115c:a1e0:')) {
      return { danger: true, dangerReason: '与 Tailnet IPv6 地址段 (fd7a:115c:a1e0::/48) 冲突' }
    }
    return { danger: false }
  }
  const parsed = parseIpv4Cidr(cidr)
  if (parsed === undefined) {
    return { danger: true, dangerReason: `无效的 IPv4 CIDR 格式：${cidr}` }
  }
  if (parsed.prefix < 8) {
    return { danger: true, dangerReason: `网段过宽 (/${parsed.prefix})，拒绝批准以防止全局路由劫持` }
  }
  for (const reserved of RESERVED_IPV4_CIDRS) {
    if (ipv4CidrsOverlap(cidr, reserved.cidr)) {
      return { danger: true, dangerReason: reserved.reason }
    }
  }
  return { danger: false }
}

export function parsePortRanges(spec: string): Array<[number, number]> | undefined {
  const segments = spec
    .split(',')
    .map(item => item.trim())
    .filter(item => item !== '')
  if (segments.length === 0) return undefined
  const ranges: Array<[number, number]> = []
  for (const seg of segments) {
    if (seg.includes('-')) {
      const parts = seg.split('-')
      if (parts.length !== 2) return undefined
      const start = Number(parts[0])
      const end = Number(parts[1])
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        end > 65535 ||
        start > end
      ) {
        return undefined
      }
      ranges.push([start, end])
    } else {
      const port = Number(seg)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
      ranges.push([port, port])
    }
  }
  return ranges
}

export function portMatchesSpec(port: number, spec: string): boolean {
  const ranges = parsePortRanges(spec)
  if (ranges === undefined) return false
  return ranges.some(([start, end]) => port >= start && port <= end)
}

function sanitizeHostAlias(raw: string, fallbackId: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned === '' || /^\d/.test(cleaned) ? `node-${cleaned || fallbackId}` : cleaned
}

function classifyNodeKind(tags: readonly string[]): TailnetNodeKind {
  if (tags.includes(TAG_HUB)) return 'hub'
  if (tags.includes(TAG_RELAY)) return 'relay'
  if (tags.includes(TAG_ADMIN)) return 'admin'
  if (tags.includes(TAG_DEVICE)) return 'device'
  if (tags.includes(TAG_CLIENT)) return 'client'
  return 'other'
}

export function buildNodeViews(
  hsNodes: readonly HeadscaleNodeLike[],
  devices: readonly DeviceSummary[],
  deviceToNodeId: ReadonlyMap<string, string> = new Map(),
): TailnetNodeView[] {
  const deviceByNodeId = new Map<string, DeviceSummary>()
  const deviceByIp = new Map<string, DeviceSummary>()
  for (const device of devices) {
    const mappedNodeId = deviceToNodeId.get(device.deviceId)
    if (mappedNodeId !== undefined) deviceByNodeId.set(mappedNodeId, device)
    const ip = device.tailnet?.ip
    if (ip !== undefined && ip !== '') deviceByIp.set(ip, device)
  }

  const usedAliases = new Set<string>()
  const views: TailnetNodeView[] = []
  const sorted = [...hsNodes].sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id))

  for (const node of sorted) {
    const ipv4 = node.ipAddresses.find(isIpv4)
    const primaryIp = ipv4 ?? node.ipAddresses[0]
    const matchedDevice =
      deviceByNodeId.get(node.id) ??
      (primaryIp !== undefined ? deviceByIp.get(primaryIp) : undefined)

    const sysTags = node.tags.filter(tag => SYSTEM_TAG_SET.has(tag))
    const customTags = node.tags.filter(tag => !SYSTEM_TAG_SET.has(tag))
    const kind = classifyNodeKind(sysTags)

    let alias = sanitizeHostAlias(node.givenName || node.name, node.id)
    if (usedAliases.has(alias)) alias = `${alias}-${node.id}`
    usedAliases.add(alias)

    const approvedSet = new Set(node.approvedRoutes)
    const allRoutes = [
      ...new Set([...node.availableRoutes, ...node.approvedRoutes, ...node.subnetRoutes]),
    ]
    const exitNodeAdvertised = allRoutes.some(isExitNodeRoute)
    const exitNodeApproved = node.approvedRoutes.some(isExitNodeRoute)
    const availableRoutes: TailnetNodeRouteInfo[] = allRoutes
      .filter(cidr => !isExitNodeRoute(cidr))
      .map(cidr => {
        const check = checkRouteDanger(cidr)
        return {
          cidr,
          approved: approvedSet.has(cidr),
          danger: check.danger,
          ...(check.dangerReason !== undefined ? { dangerReason: check.dangerReason } : {}),
        }
      })

    const hostname = matchedDevice?.hostname ?? node.givenName ?? node.name
    views.push({
      nodeId: node.id,
      ...(matchedDevice !== undefined ? { deviceId: matchedDevice.deviceId } : {}),
      hostname,
      givenName: node.givenName,
      hostAlias: alias,
      ipAddresses: node.ipAddresses,
      ...(primaryIp !== undefined ? { primaryIp } : {}),
      dnsName: `${node.givenName || node.name}.${BASE_DOMAIN}`,
      online: node.online,
      kind,
      sysTags,
      customTags,
      availableRoutes,
      exitNodeAdvertised,
      exitNodeApproved,
      ...(matchedDevice?.os !== undefined ? { os: matchedDevice.os } : {}),
      ...(matchedDevice?.arch !== undefined ? { arch: matchedDevice.arch } : {}),
      ...(node.lastSeen !== undefined ? { lastSeen: node.lastSeen } : {}),
    })
  }
  return views
}

export function resolveRefToken(
  token: string,
  nodesById: ReadonlyMap<string, TailnetNodeView>,
  nodesByDeviceId: ReadonlyMap<string, TailnetNodeView>,
): string | undefined {
  if (token === '*') return '*'
  if (token.startsWith('tag:')) return token
  if (token.startsWith('node:')) {
    const node = nodesById.get(token.slice('node:'.length))
    return node !== undefined && node.primaryIp !== undefined ? node.hostAlias : undefined
  }
  if (token.startsWith('device:')) {
    const node = nodesByDeviceId.get(token.slice('device:'.length))
    return node !== undefined && node.primaryIp !== undefined ? node.hostAlias : undefined
  }
  const direct = nodesById.get(token)
  if (direct !== undefined && direct.primaryIp !== undefined) return direct.hostAlias
  return undefined
}

export function normalizePolicyJson(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    return JSON.stringify(JSON.parse(trimmed))
  } catch {
    return trimmed
  }
}

export function detectRelayConverged(rawPolicy: string | undefined): boolean {
  if (rawPolicy === undefined || rawPolicy.trim() === '') return false
  try {
    const parsed = JSON.parse(rawPolicy) as { acls?: unknown }
    if (!Array.isArray(parsed.acls)) return false
    for (const item of parsed.acls) {
      if (typeof item !== 'object' || item === null) continue
      const rule = item as { src?: unknown; dst?: unknown; proto?: unknown }
      const src = Array.isArray(rule.src) ? rule.src : []
      const dst = Array.isArray(rule.dst) ? rule.dst : []
      if (!src.includes(TAG_RELAY)) continue
      const proto = typeof rule.proto === 'string' ? rule.proto.toLowerCase() : undefined
      if (proto === undefined && dst.some(d => typeof d === 'string' && d.endsWith(':*'))) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}
