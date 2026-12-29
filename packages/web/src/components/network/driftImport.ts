import {
  analyzeTailnetPolicyDrift,
  compileTailnetPolicy,
  SYSTEM_TAG_SET,
  TAILNET_TAG_REGEX,
  type TailnetExposure,
  type TailnetGlobalRule,
  type TailnetNodeView,
  type TailnetPolicyDriftKind,
  type TailnetPolicyModel,
  type TailnetPolicyStateResponse,
  type TailnetProtocol,
  type TailnetRawAclRule,
} from '@starhive/protocol'

import { emptyNodePolicy, isValidPortSpec } from './networkHelpers'

export interface DraftDriftCoverage {
  driftKind: TailnetPolicyDriftKind
  /** 仅 revision=0 且 unmanaged_live_policy 时，草稿已 100% 覆盖现网未纳管规则且无编译错误。 */
  losslessReady: boolean
  remainingUnmanagedAcls: TailnetRawAclRule[]
  remainingUnmanagedTags: string[]
  remainingUnmanagedTopLevelKeys: string[]
  compileErrors: string[]
}

export interface DriftImportFallbackItem {
  rule: TailnetRawAclRule
  reason: string
}

export interface DriftImportSummary {
  totalInput: number
  structuredCount: number
  exposuresAdded: number
  routesAdded: number
  globalRulesAdded: number
  fallbackCount: number
  skippedDuplicates: number
  customTagsAdded: string[]
  fallbackItems: DriftImportFallbackItem[]
}

export interface DriftImportResult {
  nextModel: TailnetPolicyModel
  summary: DriftImportSummary
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseLivePolicyMeta(livePolicyRaw: string | undefined): {
  hosts: Record<string, string>
  tagOwners: string[]
} {
  if (livePolicyRaw === undefined || livePolicyRaw.trim() === '') {
    return { hosts: {}, tagOwners: [] }
  }
  try {
    const parsed: unknown = JSON.parse(livePolicyRaw)
    if (!isPlainRecord(parsed)) return { hosts: {}, tagOwners: [] }
    const hosts: Record<string, string> = {}
    if (isPlainRecord(parsed.hosts)) {
      for (const [alias, addr] of Object.entries(parsed.hosts)) {
        if (typeof addr === 'string' && addr.trim() !== '') {
          hosts[alias.trim()] = addr.trim()
        }
      }
    }
    const tagOwners = isPlainRecord(parsed.tagOwners) ? Object.keys(parsed.tagOwners) : []
    return { hosts, tagOwners }
  } catch {
    return { hosts: {}, tagOwners: [] }
  }
}

function normalizePortList(ports: string): string {
  return ports
    .split(',')
    .map(p => p.trim())
    .filter(p => p !== '')
    .sort()
    .join(',')
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort()
  const sb = [...new Set(b)].sort()
  return sa.length === sb.length && sa.every((v, idx) => v === sb[idx])
}

function normalizeRawAclKey(rule: TailnetRawAclRule): string {
  const proto = rule.proto?.trim().toLowerCase() ?? ''
  const src = [...new Set(rule.src.map(s => s.trim()))].sort()
  const dst = [...new Set(rule.dst.map(d => d.trim()))].sort()
  return JSON.stringify({ proto, src, dst })
}

function stableHash(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function splitDst(rawDst: string): { host: string; portSpec: string } | undefined {
  const trimmed = rawDst.trim()
  const lastColon = trimmed.lastIndexOf(':')
  if (lastColon <= 0 || lastColon === trimmed.length - 1) return undefined
  const host = trimmed.slice(0, lastColon).trim()
  const portSpec = trimmed.slice(lastColon + 1).trim()
  if (host === '' || portSpec === '') return undefined
  return { host, portSpec }
}

function normalizeProtoForModel(proto: string | undefined): TailnetProtocol | undefined {
  if (proto === undefined || proto.trim() === '') return 'any'
  const lower = proto.trim().toLowerCase()
  if (lower === 'tcp' || lower === 'udp') return lower
  return undefined
}

function cloneModel(model: TailnetPolicyModel): TailnetPolicyModel {
  const nodePolicies: TailnetPolicyModel['nodePolicies'] = {}
  for (const [nodeId, cfg] of Object.entries(model.nodePolicies)) {
    const routes: TailnetPolicyModel['nodePolicies'][string]['routes'] = {}
    for (const [cidr, routeCfg] of Object.entries(cfg.routes)) {
      routes[cidr] = {
        ...routeCfg,
        allowedSources: [...routeCfg.allowedSources],
      }
    }
    nodePolicies[nodeId] = {
      customTags: [...cfg.customTags],
      exposures: cfg.exposures.map(exp => ({ ...exp, sources: [...exp.sources] })),
      routes,
      exitNodeApproved: cfg.exitNodeApproved,
      exitNodeSources: [...cfg.exitNodeSources],
    }
  }
  return {
    version: 1,
    customTags: model.customTags.map(tag => ({ ...tag })),
    nodePolicies,
    globalRules: model.globalRules.map(rule => ({
      ...rule,
      src: [...rule.src],
      dst: [...rule.dst],
    })),
    rawAppendAcls: model.rawAppendAcls.map(rule => ({
      ...rule,
      src: [...rule.src],
      dst: [...rule.dst],
    })),
  }
}

/**
 * 复用 @starhive/protocol 纯函数编译器与结构化漂移分析器，实时评估当前草稿对现网未纳管规则的覆盖度。
 */
export function evaluateDraftDriftCoverage(
  state: TailnetPolicyStateResponse | null,
  draft: TailnetPolicyModel | null,
): DraftDriftCoverage {
  if (state === null || !state.driftDetected) {
    return {
      driftKind: 'none',
      losslessReady: false,
      remainingUnmanagedAcls: [],
      remainingUnmanagedTags: [],
      remainingUnmanagedTopLevelKeys: [],
      compileErrors: [],
    }
  }

  const driftKind: TailnetPolicyDriftKind =
    state.driftKind ?? (state.revision === 0 ? 'unmanaged_live_policy' : 'external_modification')

  if (driftKind === 'unparseable_live_policy' || draft === null) {
    return {
      driftKind,
      losslessReady: false,
      remainingUnmanagedAcls: state.unmanagedAcls ?? [],
      remainingUnmanagedTags: [],
      remainingUnmanagedTopLevelKeys: [],
      compileErrors: [],
    }
  }

  const compiled = compileTailnetPolicy({
    model: draft,
    nodes: state.nodes,
    user: 'starhive',
  })

  const postDrift = analyzeTailnetPolicyDrift({
    controlMode: state.controlMode,
    revision: 0,
    ...(state.livePolicyRaw !== undefined ? { livePolicyRaw: state.livePolicyRaw } : {}),
    compiledPolicy: compiled.serialized,
  })

  const losslessReady =
    state.revision === 0 &&
    driftKind === 'unmanaged_live_policy' &&
    compiled.errors.length === 0 &&
    !postDrift.driftDetected

  return {
    driftKind,
    losslessReady,
    remainingUnmanagedAcls: postDrift.unmanagedAcls,
    remainingUnmanagedTags: postDrift.unmanagedTags,
    remainingUnmanagedTopLevelKeys: postDrift.unmanagedTopLevelKeys,
    compileErrors: compiled.errors,
  }
}

/**
 * 四级优先级无损导入现网未纳管规则至草稿：
 * 1. 单节点 exposures（明确节点 + 合法端口 + tcp/udp/any）
 * 2. 子网 routes（已宣告安全 CIDR:* + proto 为空/any）
 * 3. 全局规则 globalRules（合法标签/节点 + 统一合法端口 + tcp/udp/any）
 * 4. 兜底原样写入 rawAppendAcls（通配端口/来源、icmp、未知 IP、多节点异端口等），绝不静默丢弃。
 */
export function importUnmanagedAclsIntoDraft(
  draft: TailnetPolicyModel,
  state: TailnetPolicyStateResponse,
): DriftImportResult {
  const nextModel = cloneModel(draft)
  const unmanagedAcls = state.unmanagedAcls ?? []
  const liveMeta = parseLivePolicyMeta(state.livePolicyRaw)

  const nodeByAlias = new Map<string, TailnetNodeView>()
  const nodeByIp = new Map<string, TailnetNodeView>()
  const routeOwnerByCidr = new Map<string, TailnetNodeView>()

  for (const node of state.nodes) {
    nodeByAlias.set(node.hostAlias, node)
    if (node.primaryIp !== undefined) nodeByIp.set(node.primaryIp, node)
    for (const ip of node.ipAddresses) {
      nodeByIp.set(ip, node)
    }
    for (const route of node.availableRoutes) {
      if (!route.danger && !routeOwnerByCidr.has(route.cidr)) {
        routeOwnerByCidr.set(route.cidr, node)
      }
    }
  }

  const definedTags = new Set(nextModel.customTags.map(t => t.name))
  const customTagsAdded: string[] = []

  const ensureCustomTag = (tag: string): boolean => {
    if (SYSTEM_TAG_SET.has(tag)) return true
    if (!TAILNET_TAG_REGEX.test(tag)) return false
    if (!definedTags.has(tag)) {
      definedTags.add(tag)
      const label = tag.replace(/^tag:/, '')
      nextModel.customTags.push({ name: tag, label })
      customTagsAdded.push(tag)
    }
    return true
  }

  for (const tag of liveMeta.tagOwners) {
    ensureCustomTag(tag)
  }

  const resolveNode = (token: string): TailnetNodeView | undefined => {
    const trimmed = token.trim()
    const directAlias = nodeByAlias.get(trimmed)
    if (directAlias !== undefined) return directAlias
    const fromLiveHost = liveMeta.hosts[trimmed] ?? trimmed
    const stripped = fromLiveHost.endsWith('/32') ? fromLiveHost.slice(0, -3) : fromLiveHost
    return nodeByIp.get(stripped)
  }

  const resolveRefToken = (token: string): string | undefined => {
    const trimmed = token.trim()
    if (trimmed.startsWith('tag:')) {
      return ensureCustomTag(trimmed) ? trimmed : undefined
    }
    const node = resolveNode(trimmed)
    if (node !== undefined && node.primaryIp !== undefined) {
      return `node:${node.nodeId}`
    }
    return undefined
  }

  const existingRawKeys = new Set(nextModel.rawAppendAcls.map(normalizeRawAclKey))
  let exposuresAdded = 0
  let routesAdded = 0
  let globalRulesAdded = 0
  let fallbackCount = 0
  let skippedDuplicates = 0
  const fallbackItems: DriftImportFallbackItem[] = []

  const pushFallback = (rule: TailnetRawAclRule, reason: string): void => {
    // 即使降级进 rawAppendAcls，也补齐其中引用的自定义标签，避免编译报错
    for (const s of rule.src) {
      if (s.trim().startsWith('tag:')) ensureCustomTag(s.trim())
    }
    for (const d of rule.dst) {
      const parsed = splitDst(d)
      if (parsed !== undefined && parsed.host.startsWith('tag:')) ensureCustomTag(parsed.host)
    }
    const key = normalizeRawAclKey(rule)
    if (existingRawKeys.has(key)) {
      skippedDuplicates += 1
      return
    }
    existingRawKeys.add(key)
    nextModel.rawAppendAcls.push({
      action: 'accept',
      ...(rule.proto !== undefined ? { proto: rule.proto } : {}),
      src: [...rule.src],
      dst: [...rule.dst],
    })
    fallbackCount += 1
    fallbackItems.push({ rule, reason })
  }

  for (const rule of unmanagedAcls) {
    const modelProto = normalizeProtoForModel(rule.proto)
    if (modelProto === undefined) {
      pushFallback(rule, `包含非 tcp/udp 协议（${rule.proto ?? ''}）`)
      continue
    }

    const mappedSrcs: string[] = []
    const unresolvedSrcs: string[] = []
    for (const s of rule.src) {
      const resolved = resolveRefToken(s)
      if (resolved === undefined) {
        unresolvedSrcs.push(s)
      } else if (!mappedSrcs.includes(resolved)) {
        mappedSrcs.push(resolved)
      }
    }
    if (unresolvedSrcs.length > 0 || mappedSrcs.length === 0) {
      pushFallback(rule, `包含通配或未知来源（${unresolvedSrcs.join(', ')}）`)
      continue
    }

    const parsedDsts = rule.dst.map(splitDst)
    if (parsedDsts.some(item => item === undefined)) {
      pushFallback(rule, '目标地址端口格式无法解析')
      continue
    }
    const dstEntries = parsedDsts as Array<{ host: string; portSpec: string }>

    // 优先级 1：单节点 exposures
    const resolvedDstNodes = dstEntries.map(d => resolveNode(d.host))
    const firstNode = resolvedDstNodes[0]
    const allSameNode =
      firstNode !== undefined &&
      firstNode.primaryIp !== undefined &&
      resolvedDstNodes.every(n => n !== undefined && n.nodeId === firstNode.nodeId)

    if (allSameNode) {
      const hasWildcardPort = dstEntries.some(d => d.portSpec === '*')
      const combinedPorts = [...new Set(dstEntries.flatMap(d => d.portSpec.split(',').map(p => p.trim())))].join(',')
      if (!hasWildcardPort && isValidPortSpec(combinedPorts)) {
        const currentNodePolicy = nextModel.nodePolicies[firstNode.nodeId] ?? emptyNodePolicy()
        nextModel.nodePolicies[firstNode.nodeId] = currentNodePolicy
        const normPorts = normalizePortList(combinedPorts)
        const duplicate = currentNodePolicy.exposures.some(
          exp =>
            exp.enabled &&
            exp.proto === modelProto &&
            normalizePortList(exp.ports) === normPorts &&
            sameStringSet(exp.sources, mappedSrcs),
        )
        if (duplicate) {
          skippedDuplicates += 1
        } else {
          const expId = `import-exp-${stableHash(`${firstNode.nodeId}:${modelProto}:${normPorts}:${mappedSrcs.join(',')}`)}`
          const newExp: TailnetExposure = {
            id: expId,
            name: `现网导入 :${combinedPorts}`,
            ports: combinedPorts,
            proto: modelProto,
            sources: mappedSrcs,
            enabled: true,
            note: '从 Headscale 现网策略一键导入',
          }
          currentNodePolicy.exposures.push(newExp)
          exposuresAdded += 1
        }
        continue
      }
    }

    // 优先级 2：子网 routes（仅 proto=any 且所有目标为已宣告安全 CIDR:*）
    if (
      modelProto === 'any' &&
      dstEntries.every(d => d.portSpec === '*' && routeOwnerByCidr.has(d.host))
    ) {
      let anyRouteUpdated = false
      for (const entry of dstEntries) {
        const ownerNode = routeOwnerByCidr.get(entry.host)
        if (ownerNode === undefined) continue
        const currentNodePolicy = nextModel.nodePolicies[ownerNode.nodeId] ?? emptyNodePolicy()
        nextModel.nodePolicies[ownerNode.nodeId] = currentNodePolicy
        const existingRoute = currentNodePolicy.routes[entry.host]
        const mergedSources = [...new Set([...(existingRoute?.allowedSources ?? []), ...mappedSrcs])]
        if (
          existingRoute?.approved === true &&
          mergedSources.length === existingRoute.allowedSources.length
        ) {
          continue
        }
        currentNodePolicy.routes[entry.host] = {
          approved: true,
          allowedSources: mergedSources,
          note: existingRoute?.note ?? '从 Headscale 现网策略一键导入',
        }
        anyRouteUpdated = true
      }
      if (anyRouteUpdated) {
        routesAdded += 1
      } else {
        skippedDuplicates += 1
      }
      continue
    }

    // 优先级 3：全局规则 globalRules（目标均可解析为 tag/node 且共享同一合法端口表达式）
    const mappedDstRefs: string[] = []
    const unresolvedDstHosts: string[] = []
    for (const entry of dstEntries) {
      const ref = resolveRefToken(entry.host)
      if (ref === undefined) {
        unresolvedDstHosts.push(entry.host)
      } else if (!mappedDstRefs.includes(ref)) {
        mappedDstRefs.push(ref)
      }
    }
    const distinctPortSpecs = [...new Set(dstEntries.map(d => normalizePortList(d.portSpec)))]
    const rawPortSpec = dstEntries[0]?.portSpec ?? ''
    if (
      unresolvedDstHosts.length === 0 &&
      mappedDstRefs.length > 0 &&
      distinctPortSpecs.length === 1 &&
      rawPortSpec !== '*' &&
      isValidPortSpec(rawPortSpec)
    ) {
      const normPorts = distinctPortSpecs[0] ?? ''
      const duplicate = nextModel.globalRules.some(
        g =>
          g.enabled &&
          g.proto === modelProto &&
          normalizePortList(g.ports) === normPorts &&
          sameStringSet(g.src, mappedSrcs) &&
          sameStringSet(g.dst, mappedDstRefs),
      )
      if (duplicate) {
        skippedDuplicates += 1
      } else {
        const ruleId = `import-rule-${stableHash(`${modelProto}:${normPorts}:${mappedSrcs.join(',')}:${mappedDstRefs.join(',')}`)}`
        const newRule: TailnetGlobalRule = {
          id: ruleId,
          name: `现网导入规则 :${rawPortSpec}`,
          src: mappedSrcs,
          dst: mappedDstRefs,
          ports: rawPortSpec,
          proto: modelProto,
          enabled: true,
          note: '从 Headscale 现网策略一键导入',
        }
        nextModel.globalRules.push(newRule)
        globalRulesAdded += 1
      }
      continue
    }

    // 优先级 4：原样兜底进 rawAppendAcls
    const reason = dstEntries.some(d => d.portSpec === '*')
      ? '包含全端口通配（:*）规则'
      : unresolvedDstHosts.length > 0
        ? `包含未知或非节点目标（${unresolvedDstHosts.join(', ')}）`
        : distinctPortSpecs.length > 1
          ? '单条规则包含多个不同目标端口组合'
          : '包含高级端口或自定义目标表达式'
    pushFallback(rule, reason)
  }

  return {
    nextModel,
    summary: {
      totalInput: unmanagedAcls.length,
      structuredCount: exposuresAdded + routesAdded + globalRulesAdded,
      exposuresAdded,
      routesAdded,
      globalRulesAdded,
      fallbackCount,
      skippedDuplicates,
      customTagsAdded,
      fallbackItems,
    },
  }
}
