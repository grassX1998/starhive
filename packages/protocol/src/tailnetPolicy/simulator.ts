import type {
  TailnetNodeView,
  TailnetPolicyModel,
  TailnetPolicySimulateResponse,
} from '../tailnetPolicy.js'
import {
  portMatchesSpec,
  TAG_ADMIN,
  TAG_CLIENT,
  TAG_DEVICE,
  TAG_HUB,
  TAG_RELAY,
  TAILNET_DEFAULT_HUB_PORT,
  TAILNET_DEFAULT_PEER_PORT,
  TAILNET_EGRESS_PROXY_PORT,
} from './baseline.js'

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
  if (
    src.sysTags.includes(TAG_CLIENT) &&
    (dst.sysTags.includes(TAG_DEVICE) || dst.sysTags.includes(TAG_HUB)) &&
    (port === TAILNET_DEFAULT_HUB_PORT || port === TAILNET_DEFAULT_PEER_PORT)
  ) {
    return {
      allowed: true,
      reason: `命中系统基线：客户端 (${TAG_CLIENT}) 仅可访问域内节点的 ${port} 端口。`,
      matchedRule: '系统基线 · 客户端最小权限',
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
