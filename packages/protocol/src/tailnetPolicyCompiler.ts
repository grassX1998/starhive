import type { DeviceSummary } from './common.js'
import {
  TAILNET_SYSTEM_TAGS,
  type TailnetBaselineRule,
  type TailnetNodeKind,
  type TailnetNodeRouteInfo,
  type TailnetNodeView,
  type TailnetPolicyModel,
  type TailnetPolicySimulateResponse,
} from './tailnetPolicy.js'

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

/** 禁止审批的危险/冲突子网段（避免路由劫持导致 Tailnet 或既有管理网失联）。 */
const RESERVED_IPV4_CIDRS: ReadonlyArray<{ cidr: string; reason: string }> = [
  { cidr: '100.64.0.0/10', reason: '与 Starhive Tailnet 地址段 (100.64.0.0/10) 冲突' },
  { cidr: '127.0.0.0/8', reason: '与本机回环地址段 (127.0.0.0/8) 冲突' },
  { cidr: '169.254.0.0/16', reason: '与链路本地地址段 (169.254.0.0/16) 冲突' },
  { cidr: '10.156.217.0/24', reason: '与现有 ZeroTier 管理网段 (10.156.217.0/24) 冲突，批准可能导致管理通道失联' },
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

function resolveRefToken(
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

export function compileTailnetPolicy(input: {
  model: TailnetPolicyModel
  nodes: readonly TailnetNodeView[]
  user: string
}): {
  policy: CompiledHeadscalePolicy
  serialized: string
  errors: string[]
  warnings: string[]
} {
  const { model, nodes } = input
  const owner = input.user.includes('@') ? input.user : `${input.user}@`
  const errors: string[] = []
  const warnings: string[] = []

  const nodesById = new Map<string, TailnetNodeView>()
  const nodesByDeviceId = new Map<string, TailnetNodeView>()
  const hosts: Record<string, string> = {}
  for (const node of nodes) {
    nodesById.set(node.nodeId, node)
    if (node.deviceId !== undefined) nodesByDeviceId.set(node.deviceId, node)
    if (node.primaryIp !== undefined) hosts[node.hostAlias] = node.primaryIp
  }

  const tagOwners: Record<string, string[]> = {
    [TAG_HUB]: [owner],
    [TAG_DEVICE]: [owner],
    [TAG_ADMIN]: [owner],
    [TAG_RELAY]: [owner],
  }
  const definedCustomTags = new Set<string>()
  for (const tag of model.customTags) {
    if (SYSTEM_TAG_SET.has(tag.name)) {
      errors.push(`禁止重定义系统标签 ${tag.name}`)
      continue
    }
    if (definedCustomTags.has(tag.name)) {
      errors.push(`重复的自定义角色标签：${tag.name}`)
      continue
    }
    definedCustomTags.add(tag.name)
    tagOwners[tag.name] = [owner]
  }

  for (const [nodeId, cfg] of Object.entries(model.nodePolicies)) {
    for (const tag of cfg.customTags) {
      if (SYSTEM_TAG_SET.has(tag)) {
        errors.push(`节点 ${nodeId} 不能把系统标签 ${tag} 当作业务角色标签编辑`)
      } else if (!definedCustomTags.has(tag)) {
        errors.push(`节点 ${nodeId} 引用了未定义的自定义标签 ${tag}`)
      }
    }
  }

  const acls: CompiledAclRule[] = [
    { action: 'accept', src: [TAG_DEVICE], dst: [`${TAG_HUB}:${TAILNET_DEFAULT_HUB_PORT}`] },
    {
      action: 'accept',
      src: [TAG_DEVICE],
      dst: [`${TAG_DEVICE}:${TAILNET_DEFAULT_PEER_PORT}`, `${TAG_HUB}:${TAILNET_DEFAULT_PEER_PORT}`],
    },
    { action: 'accept', src: [TAG_ADMIN], dst: ['*:*'] },
    { action: 'accept', src: [TAG_HUB], dst: [`${TAG_DEVICE}:*`] },
    { action: 'accept', src: [TAG_HUB], dst: [`${TAG_RELAY}:${TAILNET_EGRESS_PROXY_PORT}`] },
    {
      action: 'accept',
      proto: 'icmp',
      src: [TAG_RELAY],
      dst: [TAG_DEVICE, TAG_HUB, TAG_ADMIN, TAG_RELAY].map(tag => `${tag}:*`),
    },
  ]

  const resolveSources = (sources: readonly string[], context: string): string[] => {
    const out: string[] = []
    for (const src of sources) {
      if (src.startsWith('tag:') && !SYSTEM_TAG_SET.has(src) && !definedCustomTags.has(src)) {
        errors.push(`${context} 引用了未定义的标签 ${src}`)
        continue
      }
      const resolved = resolveRefToken(src, nodesById, nodesByDeviceId)
      if (resolved === undefined) {
        warnings.push(`${context} 中的来源 ${src} 当前未匹配到在线/已分配 IP 的节点，已跳过`)
        continue
      }
      if (!out.includes(resolved)) out.push(resolved)
    }
    return out
  }

  for (const [nodeId, cfg] of Object.entries(model.nodePolicies)) {
    const node = nodesById.get(nodeId)
    const label = node?.hostname ?? `节点 ${nodeId}`

    for (const exp of cfg.exposures) {
      if (parsePortRanges(exp.ports) === undefined) {
        errors.push(`「${label}」接口「${exp.name}」的端口格式非法：${exp.ports}`)
        continue
      }
      if (!exp.enabled) continue
      if (node === undefined || node.primaryIp === undefined) {
        warnings.push(`「${label}」未在 Headscale 找到有效 IP，接口「${exp.name}」暂未编译`)
        continue
      }
      const srcs = resolveSources(exp.sources, `「${label}」接口「${exp.name}」`)
      if (srcs.length === 0) {
        warnings.push(`「${label}」接口「${exp.name}」没有有效的允许访问来源，将保持拒绝`)
        continue
      }
      const dst = exp.ports.split(',').map(p => `${node.hostAlias}:${p.trim()}`)
      acls.push({
        action: 'accept',
        ...(exp.proto !== 'any' ? { proto: exp.proto } : {}),
        src: srcs,
        dst,
      })
    }

    for (const [cidr, routeCfg] of Object.entries(cfg.routes)) {
      if (!routeCfg.approved) continue
      const danger = checkRouteDanger(cidr)
      if (danger.danger) {
        errors.push(`拒绝批准「${label}」的危险子网路由 ${cidr}：${danger.dangerReason ?? '网段冲突'}`)
        continue
      }
      const srcs = resolveSources(routeCfg.allowedSources, `「${label}」子网路由 ${cidr}`)
      if (srcs.length === 0) {
        warnings.push(`「${label}」子网路由 ${cidr} 已批准但未指定允许访问来源`)
        continue
      }
      acls.push({ action: 'accept', src: srcs, dst: [`${cidr}:*`] })
    }

    if (cfg.exitNodeApproved) {
      const srcs = resolveSources(cfg.exitNodeSources, `「${label}」出口节点`)
      if (srcs.length === 0) {
        errors.push(`启用「${label}」的出口节点时，必须至少指定一个允许使用的来源节点或角色标签`)
      } else {
        acls.push({ action: 'accept', src: srcs, dst: ['autogroup:internet:*'] })
      }
    }
  }

  for (const rule of model.globalRules) {
    if (parsePortRanges(rule.ports) === undefined) {
      errors.push(`全局规则「${rule.name}」的端口格式非法：${rule.ports}`)
      continue
    }
    if (!rule.enabled) continue
    const srcs = resolveSources(rule.src, `全局规则「${rule.name}」来源`)
    const dstTargets = resolveSources(rule.dst, `全局规则「${rule.name}」目标`)
    if (srcs.length === 0 || dstTargets.length === 0) {
      warnings.push(`全局规则「${rule.name}」缺少有效源或目标，已跳过`)
      continue
    }
    const portParts = rule.ports.split(',').map(p => p.trim())
    const dst = dstTargets.flatMap(target => portParts.map(port => `${target}:${port}`))
    acls.push({
      action: 'accept',
      ...(rule.proto !== 'any' ? { proto: rule.proto } : {}),
      src: srcs,
      dst,
    })
  }

  for (let i = 0; i < model.rawAppendAcls.length; i += 1) {
    const rawRule = model.rawAppendAcls[i]
    if (rawRule === undefined) continue
    if (
      rawRule.src.includes(TAG_RELAY) &&
      rawRule.proto === undefined &&
      rawRule.dst.some(d => d.endsWith(':*'))
    ) {
      errors.push(`高级附加规则 #${i + 1} 试图放开 ${TAG_RELAY} 的全端口访问，违反中继最小权限基线`)
      continue
    }
    acls.push({
      action: 'accept',
      ...(rawRule.proto !== undefined ? { proto: rawRule.proto } : {}),
      src: [...rawRule.src],
      dst: [...rawRule.dst],
    })
  }

  const tests: CompiledPolicyTest[] = []
  const hubNode = nodes.find(n => n.kind === 'hub' && n.primaryIp !== undefined)
  const deviceNodes = nodes.filter(n => n.kind === 'device' && n.primaryIp !== undefined)
  const relayNode = nodes.find(n => n.kind === 'relay' && n.primaryIp !== undefined)
  const firstDev = deviceNodes[0]
  const secondDev = deviceNodes[1]

  if (firstDev !== undefined && hubNode !== undefined) {
    const accept = [
      `${hubNode.hostAlias}:${TAILNET_DEFAULT_HUB_PORT}`,
      `${hubNode.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`,
    ]
    if (secondDev !== undefined) accept.push(`${secondDev.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`)
    tests.push({ src: firstDev.hostAlias, accept })
  } else if (firstDev !== undefined && secondDev !== undefined) {
    tests.push({ src: firstDev.hostAlias, accept: [`${secondDev.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`] })
  }
  if (hubNode !== undefined && relayNode !== undefined) {
    tests.push({ src: hubNode.hostAlias, accept: [`${relayNode.hostAlias}:${TAILNET_EGRESS_PROXY_PORT}`] })
  }
  if (relayNode !== undefined) {
    const deny: string[] = []
    if (firstDev !== undefined) deny.push(`${firstDev.hostAlias}:22`)
    if (hubNode !== undefined) deny.push(`${hubNode.hostAlias}:${TAILNET_DEFAULT_HUB_PORT}`)
    if (deny.length > 0) tests.push({ src: relayNode.hostAlias, deny })
  }

  const policy: CompiledHeadscalePolicy = {
    hosts,
    tagOwners,
    acls,
    ...(tests.length > 0 ? { tests } : {}),
  }
  return { policy, serialized: `${JSON.stringify(policy, null, 2)}\n`, errors, warnings }
}

export function summarizePolicyChanges(
  prev: TailnetPolicyModel,
  next: TailnetPolicyModel,
  nodes: readonly TailnetNodeView[],
): string[] {
  const changes: string[] = []
  const nodeName = (nodeId: string): string =>
    nodes.find(n => n.nodeId === nodeId)?.hostname ?? `节点 ${nodeId}`

  const prevTags = new Map(prev.customTags.map(t => [t.name, t]))
  const nextTags = new Map(next.customTags.map(t => [t.name, t]))
  for (const tag of next.customTags) {
    if (!prevTags.has(tag.name)) changes.push(`+ 新增角色标签「${tag.label}」(${tag.name})`)
    else if (JSON.stringify(prevTags.get(tag.name)) !== JSON.stringify(tag)) {
      changes.push(`~ 更新角色标签「${tag.label}」(${tag.name})`)
    }
  }
  for (const tag of prev.customTags) {
    if (!nextTags.has(tag.name)) changes.push(`- 删除角色标签「${tag.label}」(${tag.name})`)
  }

  const allNodeIds = new Set([...Object.keys(prev.nodePolicies), ...Object.keys(next.nodePolicies)])
  for (const nodeId of allNodeIds) {
    const p = prev.nodePolicies[nodeId] ?? {
      customTags: [],
      exposures: [],
      routes: {},
      exitNodeApproved: false,
      exitNodeSources: [],
    }
    const n = next.nodePolicies[nodeId] ?? {
      customTags: [],
      exposures: [],
      routes: {},
      exitNodeApproved: false,
      exitNodeSources: [],
    }
    const label = nodeName(nodeId)
    if (JSON.stringify([...p.customTags].sort()) !== JSON.stringify([...n.customTags].sort())) {
      changes.push(`~ 修改「${label}」业务标签：${n.customTags.join(', ') || '无'}`)
    }
    const pExp = new Map(p.exposures.map(e => [e.id, e]))
    const nExp = new Map(n.exposures.map(e => [e.id, e]))
    for (const e of n.exposures) {
      const old = pExp.get(e.id)
      if (old === undefined) {
        changes.push(`+ 新增「${label}」接口 ${e.name} (:${e.ports}/${e.proto.toUpperCase()})`)
      } else if (JSON.stringify(old) !== JSON.stringify(e)) {
        changes.push(`~ 更新「${label}」接口 ${e.name} (${e.enabled ? '已放行' : '已停用'})`)
      }
    }
    for (const e of p.exposures) {
      if (!nExp.has(e.id)) changes.push(`- 移除「${label}」接口 ${e.name} (:${e.ports})`)
    }
    const routeCidrs = new Set([...Object.keys(p.routes), ...Object.keys(n.routes)])
    for (const cidr of routeCidrs) {
      const pr = p.routes[cidr]
      const nr = n.routes[cidr]
      if ((pr?.approved ?? false) !== (nr?.approved ?? false)) {
        changes.push(`${nr?.approved ? '+ 批准' : '- 撤销'}「${label}」子网路由 ${cidr}`)
      } else if (JSON.stringify(pr) !== JSON.stringify(nr)) {
        changes.push(`~ 更新「${label}」子网路由 ${cidr} 访问来源`)
      }
    }
    if (
      p.exitNodeApproved !== n.exitNodeApproved ||
      JSON.stringify(p.exitNodeSources) !== JSON.stringify(n.exitNodeSources)
    ) {
      changes.push(`~ 更新「${label}」出口节点策略（${n.exitNodeApproved ? '启用' : '停用'}）`)
    }
  }

  const pRules = new Map(prev.globalRules.map(r => [r.id, r]))
  const nRules = new Map(next.globalRules.map(r => [r.id, r]))
  for (const r of next.globalRules) {
    const old = pRules.get(r.id)
    if (old === undefined) changes.push(`+ 新增全局规则「${r.name}」`)
    else if (JSON.stringify(old) !== JSON.stringify(r)) changes.push(`~ 更新全局规则「${r.name}」`)
  }
  for (const r of prev.globalRules) {
    if (!nRules.has(r.id)) changes.push(`- 删除全局规则「${r.name}」`)
  }

  if (JSON.stringify(prev.rawAppendAcls) !== JSON.stringify(next.rawAppendAcls)) {
    changes.push(`~ 变更高级附加 ACL 规则（当前 ${next.rawAppendAcls.length} 条）`)
  }

  return changes
}

export function simulateTailnetConnectivity(input: {
  model: TailnetPolicyModel
  nodes: readonly TailnetNodeView[]
  srcNodeId: string
  dstNodeId: string
  port: number
  proto: 'tcp' | 'udp'
}): TailnetPolicySimulateResponse {
  const { model, nodes, srcNodeId, dstNodeId, port, proto } = input
  const src = nodes.find(n => n.nodeId === srcNodeId)
  const dst = nodes.find(n => n.nodeId === dstNodeId)
  if (src === undefined || dst === undefined) {
    return { allowed: false, reason: '未找到指定的源或目标节点。', matchedRule: '无效节点' }
  }
  if (src.nodeId === dst.nodeId) {
    return { allowed: true, reason: '同一设备本机访问始终可达。', matchedRule: '本机回环' }
  }

  const srcPolicyTags = model.nodePolicies[src.nodeId]?.customTags ?? src.customTags
  const dstPolicyTags = model.nodePolicies[dst.nodeId]?.customTags ?? dst.customTags

  const srcTokens = new Set<string>([
    '*',
    `node:${src.nodeId}`,
    src.nodeId,
    ...(src.deviceId !== undefined ? [`device:${src.deviceId}`] : []),
    ...src.sysTags,
    ...srcPolicyTags,
  ])
  const dstTokens = new Set<string>([
    '*',
    `node:${dst.nodeId}`,
    dst.nodeId,
    ...(dst.deviceId !== undefined ? [`device:${dst.deviceId}`] : []),
    ...dst.sysTags,
    ...dstPolicyTags,
  ])

  if (src.sysTags.includes(TAG_ADMIN)) {
    return {
      allowed: true,
      reason: `命中系统基线：管理员终端 (${TAG_ADMIN}) 默认可访问域内全部设备与端口。`,
      matchedRule: '系统基线 · 管理员防自锁',
    }
  }
  if (src.sysTags.includes(TAG_HUB) && dst.sysTags.includes(TAG_DEVICE)) {
    return {
      allowed: true,
      reason: `命中系统基线：组网协调节点 (${TAG_HUB}) 可访问域内设备 (${TAG_DEVICE})。`,
      matchedRule: '系统基线 · 组网协调兼容通道',
    }
  }
  if (src.sysTags.includes(TAG_HUB) && dst.sysTags.includes(TAG_RELAY) && port === TAILNET_EGRESS_PROXY_PORT) {
    return {
      allowed: true,
      reason: `命中系统基线：组网协调节点可访问中继出口代理端口 ${TAILNET_EGRESS_PROXY_PORT}。`,
      matchedRule: '系统基线 · 出口代理',
    }
  }
  if (
    src.sysTags.includes(TAG_DEVICE) &&
    dst.sysTags.includes(TAG_HUB) &&
    (port === TAILNET_DEFAULT_HUB_PORT || port === TAILNET_DEFAULT_PEER_PORT)
  ) {
    return {
      allowed: true,
      reason: `命中系统基线：设备可连接协调节点的 ${port} 端口。`,
      matchedRule:
        port === TAILNET_DEFAULT_HUB_PORT ? '系统基线 · 过渡期兼容通道' : '系统基线 · Mesh P2P 对等直连',
    }
  }
  if (
    src.sysTags.includes(TAG_DEVICE) &&
    dst.sysTags.includes(TAG_DEVICE) &&
    port === TAILNET_DEFAULT_PEER_PORT
  ) {
    return {
      allowed: true,
      reason: `命中系统基线：设备间默认放行 Mesh mTLS 端口 ${TAILNET_DEFAULT_PEER_PORT}。`,
      matchedRule: '系统基线 · Mesh P2P 对等直连',
    }
  }

  const dstPolicy = model.nodePolicies[dst.nodeId]
  if (dstPolicy !== undefined) {
    for (const exp of dstPolicy.exposures) {
      if (!exp.enabled) continue
      if (exp.proto !== 'any' && exp.proto !== proto) continue
      if (!portMatchesSpec(port, exp.ports)) continue
      if (exp.sources.some(source => srcTokens.has(source))) {
        return {
          allowed: true,
          reason: `命中「${dst.hostname}」的域内暴露接口「${exp.name}」（:${exp.ports}/${exp.proto.toUpperCase()}）。`,
          matchedRule: `设备暴露接口 · ${exp.name}`,
        }
      }
    }
  }

  for (const rule of model.globalRules) {
    if (!rule.enabled) continue
    if (rule.proto !== 'any' && rule.proto !== proto) continue
    if (!portMatchesSpec(port, rule.ports)) continue
    if (rule.src.some(s => srcTokens.has(s)) && rule.dst.some(d => dstTokens.has(d))) {
      return {
        allowed: true,
        reason: `命中全局访问规则「${rule.name}」（:${rule.ports}/${rule.proto.toUpperCase()}）。`,
        matchedRule: `全局规则 · ${rule.name}`,
      }
    }
  }

  if (src.sysTags.includes(TAG_RELAY)) {
    return {
      allowed: false,
      reason: `已拦截：中继节点 (${TAG_RELAY}) 权限已收敛，仅保留 ICMP 最小可见性，禁止访问业务 TCP/UDP 端口。`,
      matchedRule: '默认拒绝（中继安全隔离）',
    }
  }

  return {
    allowed: false,
    reason: '默认拒绝：当前策略中未找到放行此连接的规则（域内默认最小权限）。',
    matchedRule: '默认最小权限拒绝',
  }
}
