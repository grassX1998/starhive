import {
  TAILNET_PORT_SPEC_REGEX,
  type TailnetNodePolicy,
  type TailnetNodeView,
  type TailnetPolicyModel,
} from '@starhive/protocol'

export type NetworkSection =
  | 'devices'
  | 'tags'
  | 'rules'
  | 'routes'
  | 'simulator'
  | 'preview'
  | 'history'

export function emptyNodePolicy(): TailnetNodePolicy {
  return {
    customTags: [],
    exposures: [],
    routes: {},
    exitNodeApproved: false,
    exitNodeSources: [],
  }
}

export function getNodePolicy(model: TailnetPolicyModel, nodeId: string): TailnetNodePolicy {
  return model.nodePolicies[nodeId] ?? emptyNodePolicy()
}

export function updateNodePolicy(
  model: TailnetPolicyModel,
  nodeId: string,
  updater: (current: TailnetNodePolicy) => TailnetNodePolicy,
): TailnetPolicyModel {
  const current = getNodePolicy(model, nodeId)
  return {
    ...model,
    nodePolicies: {
      ...model.nodePolicies,
      [nodeId]: updater(current),
    },
  }
}

export function isValidPortSpec(spec: string): boolean {
  const trimmed = spec.trim()
  if (!TAILNET_PORT_SPEC_REGEX.test(trimmed)) return false
  return trimmed.split(',').every(seg => {
    const part = seg.trim()
    if (part.includes('-')) {
      const [a, b] = part.split('-').map(Number)
      return (
        a !== undefined &&
        b !== undefined &&
        Number.isInteger(a) &&
        Number.isInteger(b) &&
        a >= 1 &&
        b <= 65535 &&
        a <= b
      )
    }
    const n = Number(part)
    return Number.isInteger(n) && n >= 1 && n <= 65535
  })
}

export function formatSourceLabel(
  token: string,
  model: TailnetPolicyModel,
  nodes: readonly TailnetNodeView[],
): string {
  if (token === 'tag:starhive-device') return '全部工作区设备'
  if (token === 'tag:starhive-admin') return '管理员终端'
  if (token === 'tag:starhive-hub') return '组网协调节点'
  if (token === 'tag:starhive-relay') return 'DERP 中继'
  const custom = model.customTags.find(t => t.name === token)
  if (custom !== undefined) return `标签: ${custom.label}`
  if (token.startsWith('node:')) {
    const node = nodes.find(n => n.nodeId === token.slice('node:'.length))
    return node !== undefined ? `设备: ${node.hostname}` : token
  }
  if (token.startsWith('device:')) {
    const node = nodes.find(n => n.deviceId === token.slice('device:'.length))
    return node !== undefined ? `设备: ${node.hostname}` : token
  }
  return token
}

export function summarizeDraftChanges(
  committed: TailnetPolicyModel,
  draft: TailnetPolicyModel,
  nodes: readonly TailnetNodeView[],
): string[] {
  const changes: string[] = []
  const nodeLabel = (nodeId: string): string =>
    nodes.find(n => n.nodeId === nodeId)?.hostname ?? `节点 ${nodeId}`

  const cTags = new Map(committed.customTags.map(t => [t.name, t]))
  const dTags = new Map(draft.customTags.map(t => [t.name, t]))
  for (const t of draft.customTags) {
    if (!cTags.has(t.name)) changes.push(`+ 新增角色标签「${t.label}」(${t.name})`)
    else if (JSON.stringify(cTags.get(t.name)) !== JSON.stringify(t)) {
      changes.push(`~ 更新角色标签「${t.label}」`)
    }
  }
  for (const t of committed.customTags) {
    if (!dTags.has(t.name)) changes.push(`- 删除角色标签「${t.label}」`)
  }

  const allNodeIds = new Set([
    ...Object.keys(committed.nodePolicies),
    ...Object.keys(draft.nodePolicies),
  ])
  for (const nodeId of allNodeIds) {
    const prev = getNodePolicy(committed, nodeId)
    const next = getNodePolicy(draft, nodeId)
    const label = nodeLabel(nodeId)
    if (
      JSON.stringify([...prev.customTags].sort()) !== JSON.stringify([...next.customTags].sort())
    ) {
      changes.push(`~ 修改「${label}」角色标签：${next.customTags.join(', ') || '无'}`)
    }
    const pExp = new Map(prev.exposures.map(e => [e.id, e]))
    const nExp = new Map(next.exposures.map(e => [e.id, e]))
    for (const e of next.exposures) {
      const old = pExp.get(e.id)
      if (old === undefined) {
        changes.push(`+ 新增「${label}」接口 ${e.name} (:${e.ports}/${e.proto.toUpperCase()})`)
      } else if (JSON.stringify(old) !== JSON.stringify(e)) {
        changes.push(`~ 更新「${label}」接口 ${e.name} (${e.enabled ? '已放行' : '已停用'})`)
      }
    }
    for (const e of prev.exposures) {
      if (!nExp.has(e.id)) changes.push(`- 移除「${label}」接口 ${e.name} (:${e.ports})`)
    }
    const cidrs = new Set([...Object.keys(prev.routes), ...Object.keys(next.routes)])
    for (const cidr of cidrs) {
      const pr = prev.routes[cidr]
      const nr = next.routes[cidr]
      if ((pr?.approved ?? false) !== (nr?.approved ?? false)) {
        changes.push(`${nr?.approved ? '+ 批准' : '- 撤销'}「${label}」子网路由 ${cidr}`)
      } else if (JSON.stringify(pr) !== JSON.stringify(nr)) {
        changes.push(`~ 更新「${label}」子网路由 ${cidr}`)
      }
    }
    if (
      prev.exitNodeApproved !== next.exitNodeApproved ||
      JSON.stringify(prev.exitNodeSources) !== JSON.stringify(next.exitNodeSources)
    ) {
      changes.push(`~ 更新「${label}」出口节点策略`)
    }
  }

  const cRules = new Map(committed.globalRules.map(r => [r.id, r]))
  const dRules = new Map(draft.globalRules.map(r => [r.id, r]))
  for (const r of draft.globalRules) {
    const old = cRules.get(r.id)
    if (old === undefined) changes.push(`+ 新增全局规则「${r.name}」`)
    else if (JSON.stringify(old) !== JSON.stringify(r)) changes.push(`~ 更新全局规则「${r.name}」`)
  }
  for (const r of committed.globalRules) {
    if (!dRules.has(r.id)) changes.push(`- 删除全局规则「${r.name}」`)
  }

  if (JSON.stringify(committed.rawAppendAcls) !== JSON.stringify(draft.rawAppendAcls)) {
    changes.push(`~ 更新高级附加 ACL 规则（${draft.rawAppendAcls.length} 条）`)
  }

  return changes
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx'
  text: string
}

export function buildLineDiff(before: string, after: string): DiffLine[] {
  const beforeLines = before.split('\n')
  const afterLines = after.split('\n')
  const beforeSet = new Set(beforeLines)
  const afterSet = new Set(afterLines)
  const out: DiffLine[] = []
  for (const line of beforeLines) {
    if (!afterSet.has(line)) out.push({ kind: 'del', text: `- ${line}` })
  }
  for (const line of afterLines) {
    if (!beforeSet.has(line)) out.push({ kind: 'add', text: `+ ${line}` })
  }
  return out
}
