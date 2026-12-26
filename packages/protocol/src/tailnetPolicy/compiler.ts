import type { TailnetNodeView, TailnetPolicyModel } from '../tailnetPolicy.js'
import {
  checkRouteDanger,
  parsePortRanges,
  resolveRefToken,
  SYSTEM_TAG_SET,
  TAG_ADMIN,
  TAG_CLIENT,
  TAG_DEVICE,
  TAG_HUB,
  TAG_RELAY,
  TAILNET_DEFAULT_HUB_PORT,
  TAILNET_DEFAULT_PEER_PORT,
  TAILNET_EGRESS_PROXY_PORT,
  type CompiledAclRule,
  type CompiledHeadscalePolicy,
  type CompiledPolicyTest,
} from './baseline.js'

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
    [TAG_CLIENT]: [owner],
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
    {
      action: 'accept',
      src: [TAG_CLIENT],
      dst: [
        `${TAG_DEVICE}:${TAILNET_DEFAULT_HUB_PORT},${TAILNET_DEFAULT_PEER_PORT}`,
        `${TAG_HUB}:${TAILNET_DEFAULT_HUB_PORT},${TAILNET_DEFAULT_PEER_PORT}`,
      ],
    },
    { action: 'accept', src: [TAG_ADMIN], dst: ['*:*'] },
    { action: 'accept', src: [TAG_HUB], dst: [`${TAG_DEVICE}:*`] },
    { action: 'accept', src: [TAG_HUB], dst: [`${TAG_RELAY}:${TAILNET_EGRESS_PROXY_PORT}`] },
    {
      action: 'accept',
      proto: 'icmp',
      src: [TAG_RELAY],
      dst: [TAG_DEVICE, TAG_HUB, TAG_ADMIN, TAG_RELAY, TAG_CLIENT].map(tag => `${tag}:*`),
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
  for (const node of nodes) {
    if (
      node.sysTags.includes(TAG_RELAY) &&
      (node.sysTags.includes(TAG_ADMIN) || node.sysTags.includes(TAG_HUB))
    ) {
      warnings.push(
        `节点「${node.hostname}」同时携带 ${TAG_RELAY} 与高权限系统标签（${node.sysTags.join(', ')}），已跳过将其作为纯中继拒绝测试样本`,
      )
    }
  }
  const relayNode = nodes.find(
    n =>
      n.kind === 'relay' &&
      n.primaryIp !== undefined &&
      !n.sysTags.includes(TAG_ADMIN) &&
      !n.sysTags.includes(TAG_HUB),
  )
  const firstDev = deviceNodes[0]
  const secondDev = deviceNodes[1]

  if (firstDev !== undefined && hubNode !== undefined) {
    const accept = [
      `${hubNode.hostAlias}:${TAILNET_DEFAULT_HUB_PORT}`,
      `${hubNode.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`,
    ]
    if (secondDev !== undefined) accept.push(`${secondDev.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`)
    tests.push({ src: firstDev.hostAlias, proto: 'tcp', accept })
  } else if (firstDev !== undefined && secondDev !== undefined) {
    tests.push({
      src: firstDev.hostAlias,
      proto: 'tcp',
      accept: [`${secondDev.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`],
    })
  }
  if (hubNode !== undefined && relayNode !== undefined) {
    tests.push({
      src: hubNode.hostAlias,
      proto: 'tcp',
      accept: [`${relayNode.hostAlias}:${TAILNET_EGRESS_PROXY_PORT}`],
    })
  }
  if (relayNode !== undefined) {
    const deny: string[] = []
    if (firstDev !== undefined) deny.push(`${firstDev.hostAlias}:22`)
    if (hubNode !== undefined) deny.push(`${hubNode.hostAlias}:${TAILNET_DEFAULT_HUB_PORT}`)
    if (deny.length > 0) {
      tests.push({ src: relayNode.hostAlias, proto: 'tcp', deny })
      tests.push({ src: relayNode.hostAlias, proto: 'udp', deny })
    }
  }
  const clientNode = nodes.find(
    n =>
      n.kind === 'client' &&
      n.primaryIp !== undefined &&
      !n.sysTags.includes(TAG_ADMIN) &&
      !n.sysTags.includes(TAG_HUB) &&
      !n.sysTags.includes(TAG_DEVICE),
  )
  if (clientNode !== undefined) {
    const accept: string[] = []
    const deny: string[] = []
    if (firstDev !== undefined) {
      accept.push(
        `${firstDev.hostAlias}:${TAILNET_DEFAULT_HUB_PORT}`,
        `${firstDev.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`,
      )
      deny.push(`${firstDev.hostAlias}:22`)
    }
    if (hubNode !== undefined) {
      accept.push(
        `${hubNode.hostAlias}:${TAILNET_DEFAULT_HUB_PORT}`,
        `${hubNode.hostAlias}:${TAILNET_DEFAULT_PEER_PORT}`,
      )
      deny.push(`${hubNode.hostAlias}:22`)
    }
    if (accept.length > 0 || deny.length > 0) {
      tests.push({
        src: clientNode.hostAlias,
        proto: 'tcp',
        ...(accept.length > 0 ? { accept } : {}),
        ...(deny.length > 0 ? { deny } : {}),
      })
    }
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
