import {
  tailnetRawAclRuleSchema,
  type TailnetControlMode,
  type TailnetPolicyDriftKind,
  type TailnetRawAclRule,
} from '../tailnetPolicy.js'
import { parsePortRanges, SYSTEM_TAG_SET } from './baseline.js'

export interface TailnetPolicyDriftInput {
  controlMode: TailnetControlMode
  revision: number
  livePolicyRaw?: string
  livePolicySha256?: string
  storedCompiledSha256?: string
  compiledPolicy: string
}

export interface TailnetPolicyDriftAnalysis {
  driftDetected: boolean
  driftKind: TailnetPolicyDriftKind
  unmanagedAcls: TailnetRawAclRule[]
  unmanagedTags: string[]
  unmanagedTopLevelKeys: string[]
  summary?: string
}

interface AtomicAcl {
  action: string
  proto: string
  src: string
  dstHost: string
  dstPort: string
}

const MANAGED_TOP_LEVEL_KEYS = new Set(['hosts', 'tagOwners', 'acls', 'tests'])
const IPV4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEmptyTopLevelValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (Array.isArray(value)) return value.length === 0
  if (isPlainRecord(value)) return Object.keys(value).length === 0
  return false
}

function extractHostsMap(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {}
  const map: Record<string, string> = {}
  for (const [alias, addr] of Object.entries(raw)) {
    if (typeof addr === 'string' && addr.trim() !== '') {
      map[alias.trim()] = addr.trim()
    }
  }
  return map
}

function canonicalizeAddress(token: string, hosts: Readonly<Record<string, string>>): string {
  const trimmed = token.trim()
  const resolved = hosts[trimmed] ?? trimmed
  if (IPV4_REGEX.test(resolved)) return `${resolved}/32`
  return resolved
}

function splitDst(rawDst: string): { host: string; ports: string[] } {
  const trimmed = rawDst.trim()
  const lastColon = trimmed.lastIndexOf(':')
  if (lastColon <= 0 || lastColon === trimmed.length - 1) {
    return { host: trimmed, ports: [''] }
  }
  const host = trimmed.slice(0, lastColon).trim()
  const portSpec = trimmed.slice(lastColon + 1).trim()
  if (portSpec === '*') return { host, ports: ['*'] }
  const ports = portSpec
    .split(',')
    .map(p => p.trim())
    .filter(p => p !== '')
  return { host, ports: ports.length > 0 ? ports : [portSpec] }
}

function normalizeProto(proto: unknown): string {
  if (typeof proto !== 'string') return '*'
  const trimmed = proto.trim().toLowerCase()
  return trimmed === '' ? '*' : trimmed
}

function expandRuleAtoms(
  rule: { action: string; proto?: string; src: readonly string[]; dst: readonly string[] },
  hosts: Readonly<Record<string, string>>,
): AtomicAcl[] {
  const action = rule.action.trim().toLowerCase()
  const proto = normalizeProto(rule.proto)
  const atoms: AtomicAcl[] = []
  for (const rawSrc of rule.src) {
    const src = canonicalizeAddress(rawSrc, hosts)
    for (const rawDst of rule.dst) {
      const { host, ports } = splitDst(rawDst)
      const dstHost = canonicalizeAddress(host, hosts)
      for (const dstPort of ports) {
        atoms.push({ action, proto, src, dstHost, dstPort })
      }
    }
  }
  return atoms
}

function portSpecCovered(livePort: string, compiledPort: string): boolean {
  if (compiledPort === '*') return true
  if (livePort === compiledPort) return true
  if (livePort === '*' || livePort === '' || compiledPort === '') return false
  const liveRanges = parsePortRanges(livePort)
  const compiledRanges = parsePortRanges(compiledPort)
  if (liveRanges === undefined || compiledRanges === undefined) return false
  return liveRanges.every(([lStart, lEnd]) =>
    compiledRanges.some(([cStart, cEnd]) => cStart <= lStart && cEnd >= lEnd),
  )
}

function isAtomCovered(liveAtom: AtomicAcl, compiledAtoms: readonly AtomicAcl[]): boolean {
  return compiledAtoms.some(cAtom => {
    if (cAtom.action !== liveAtom.action) return false
    if (cAtom.proto !== '*' && cAtom.proto !== liveAtom.proto) return false
    if (cAtom.src !== '*' && cAtom.src !== liveAtom.src) return false
    if (cAtom.dstHost !== '*' && cAtom.dstHost !== liveAtom.dstHost) return false
    return portSpecCovered(liveAtom.dstPort, cAtom.dstPort)
  })
}

function resolveUnmanagedToken(
  token: string,
  liveHosts: Readonly<Record<string, string>>,
  compiledHosts: Readonly<Record<string, string>>,
): string {
  const trimmed = token.trim()
  const liveIp = liveHosts[trimmed]
  if (liveIp !== undefined && compiledHosts[trimmed] === undefined) {
    return liveIp
  }
  return trimmed
}

function resolveUnmanagedDst(
  rawDst: string,
  liveHosts: Readonly<Record<string, string>>,
  compiledHosts: Readonly<Record<string, string>>,
): string {
  const trimmed = rawDst.trim()
  const lastColon = trimmed.lastIndexOf(':')
  if (lastColon <= 0 || lastColon === trimmed.length - 1) return trimmed
  const host = trimmed.slice(0, lastColon).trim()
  const port = trimmed.slice(lastColon + 1).trim()
  const resolvedHost = resolveUnmanagedToken(host, liveHosts, compiledHosts)
  return `${resolvedHost}:${port}`
}

function parseRawPolicyObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function parseAclList(
  rawAcls: unknown,
): { ok: true; rules: Array<{ action: string; proto?: string; src: string[]; dst: string[] }> } | { ok: false } {
  if (rawAcls === undefined) return { ok: true, rules: [] }
  if (!Array.isArray(rawAcls)) return { ok: false }
  const rules: Array<{ action: string; proto?: string; src: string[]; dst: string[] }> = []
  for (const item of rawAcls) {
    if (!isPlainRecord(item)) return { ok: false }
    if (typeof item.action !== 'string' || !Array.isArray(item.src) || !Array.isArray(item.dst)) {
      return { ok: false }
    }
    const src = item.src.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
    const dst = item.dst.filter((d): d is string => typeof d === 'string' && d.trim() !== '')
    if (src.length !== item.src.length || dst.length !== item.dst.length) return { ok: false }
    const proto = typeof item.proto === 'string' && item.proto.trim() !== '' ? item.proto.trim() : undefined
    rules.push({
      action: item.action,
      ...(proto !== undefined ? { proto } : {}),
      src,
      dst,
    })
  }
  return { ok: true, rules }
}

function buildDriftSummary(
  kind: TailnetPolicyDriftKind,
  unmanagedAcls: readonly TailnetRawAclRule[],
  unmanagedTags: readonly string[],
  unmanagedTopLevelKeys: readonly string[],
): string | undefined {
  if (kind === 'none') return undefined
  if (kind === 'unparseable_live_policy') {
    return 'Headscale 现网策略无法解析为标准 JSON（可能含 HuJSON 注释或非标准结构），已禁止静默覆盖'
  }
  const parts: string[] = []
  if (unmanagedAcls.length > 0) parts.push(`${unmanagedAcls.length} 条未纳管 ACL 规则`)
  if (unmanagedTags.length > 0) parts.push(`${unmanagedTags.length} 个未纳管标签（${unmanagedTags.join(', ')}）`)
  if (unmanagedTopLevelKeys.length > 0) {
    parts.push(`未纳管策略块（${unmanagedTopLevelKeys.join(', ')}）`)
  }
  if (kind === 'unmanaged_live_policy') {
    return `检测到 Headscale 现网存在 ${parts.join('、')}，首次纳管前已禁止静默覆盖`
  }
  return parts.length > 0
    ? `检测到 Headscale 实际策略与上次发布版本存在外部漂移（含 ${parts.join('、')}）`
    : '检测到 Headscale 实际策略与上次发布版本存在外部漂移'
}

/**
 * 纯函数结构化漂移分析器：
 * - `revision === 0` 时对 `livePolicyRaw` 与 `compiledPolicy` 做原子化结构比对，忽略 `hosts`/`tests`
 *   及规则顺序差异（避免 `install-net.mjs` 初始化的 6 条基线误报），但 100% 检出未纳管业务规则与策略块；
 * - 现网策略无法解析为标准 JSON 或含非 `accept` 规则时 Fail-Closed 阻断静默覆盖；
 * - `revision > 0` 时保持 SHA-256 漂移主判定并补充未纳管规则明细。
 */
export function analyzeTailnetPolicyDrift(input: TailnetPolicyDriftInput): TailnetPolicyDriftAnalysis {
  if (input.controlMode !== 'database' || input.livePolicyRaw === undefined || input.livePolicyRaw.trim() === '') {
    return {
      driftDetected: false,
      driftKind: 'none',
      unmanagedAcls: [],
      unmanagedTags: [],
      unmanagedTopLevelKeys: [],
    }
  }

  const liveObj = parseRawPolicyObject(input.livePolicyRaw)
  if (liveObj === undefined) {
    return {
      driftDetected: true,
      driftKind: 'unparseable_live_policy',
      unmanagedAcls: [],
      unmanagedTags: [],
      unmanagedTopLevelKeys: [],
      summary: buildDriftSummary('unparseable_live_policy', [], [], []),
    }
  }

  const liveParsedAcls = parseAclList(liveObj.acls)
  if (!liveParsedAcls.ok || liveParsedAcls.rules.some(rule => rule.action !== 'accept')) {
    return {
      driftDetected: true,
      driftKind: 'unparseable_live_policy',
      unmanagedAcls: [],
      unmanagedTags: [],
      unmanagedTopLevelKeys: [],
      summary: buildDriftSummary('unparseable_live_policy', [], [], []),
    }
  }

  const compiledObj = parseRawPolicyObject(input.compiledPolicy) ?? {}
  const compiledParsedAcls = parseAclList(compiledObj.acls)
  const liveHosts = extractHostsMap(liveObj.hosts)
  const compiledHosts = extractHostsMap(compiledObj.hosts)

  const compiledAtoms: AtomicAcl[] = []
  if (compiledParsedAcls.ok) {
    for (const rule of compiledParsedAcls.rules) {
      compiledAtoms.push(...expandRuleAtoms(rule, compiledHosts))
    }
  }

  const unmanagedAcls: TailnetRawAclRule[] = []
  for (const liveRule of liveParsedAcls.rules) {
    const atoms = expandRuleAtoms(liveRule, liveHosts)
    const fullyCovered = atoms.length > 0 && atoms.every(atom => isAtomCovered(atom, compiledAtoms))
    if (fullyCovered) continue

    const candidate = {
      action: 'accept' as const,
      ...(liveRule.proto !== undefined ? { proto: liveRule.proto } : {}),
      src: liveRule.src.map(s => resolveUnmanagedToken(s, liveHosts, compiledHosts)),
      dst: liveRule.dst.map(d => resolveUnmanagedDst(d, liveHosts, compiledHosts)),
    }
    const parsed = tailnetRawAclRuleSchema.safeParse(candidate)
    if (!parsed.success) {
      return {
        driftDetected: true,
        driftKind: 'unparseable_live_policy',
        unmanagedAcls: [],
        unmanagedTags: [],
        unmanagedTopLevelKeys: [],
        summary: buildDriftSummary('unparseable_live_policy', [], [], []),
      }
    }
    unmanagedAcls.push(parsed.data)
  }

  const unmanagedTags: string[] = []
  if (isPlainRecord(liveObj.tagOwners)) {
    const compiledTagOwners = isPlainRecord(compiledObj.tagOwners) ? compiledObj.tagOwners : {}
    for (const tag of Object.keys(liveObj.tagOwners)) {
      if (SYSTEM_TAG_SET.has(tag)) continue
      if (!(tag in compiledTagOwners)) unmanagedTags.push(tag)
    }
  }

  const unmanagedTopLevelKeys: string[] = []
  for (const [key, value] of Object.entries(liveObj)) {
    if (MANAGED_TOP_LEVEL_KEYS.has(key)) continue
    if (!isEmptyTopLevelValue(value)) {
      unmanagedTopLevelKeys.push(key)
    }
  }

  const hasUnmanaged =
    unmanagedAcls.length > 0 || unmanagedTags.length > 0 || unmanagedTopLevelKeys.length > 0

  if (input.revision === 0) {
    const driftKind: TailnetPolicyDriftKind = hasUnmanaged ? 'unmanaged_live_policy' : 'none'
    const summary = buildDriftSummary(driftKind, unmanagedAcls, unmanagedTags, unmanagedTopLevelKeys)
    return {
      driftDetected: hasUnmanaged,
      driftKind,
      unmanagedAcls,
      unmanagedTags,
      unmanagedTopLevelKeys,
      ...(summary !== undefined ? { summary } : {}),
    }
  }

  const shaMismatch =
    input.livePolicySha256 !== undefined &&
    input.storedCompiledSha256 !== undefined &&
    input.livePolicySha256 !== input.storedCompiledSha256

  const driftDetected = shaMismatch || hasUnmanaged
  const driftKind: TailnetPolicyDriftKind = driftDetected ? 'external_modification' : 'none'
  const summary = buildDriftSummary(driftKind, unmanagedAcls, unmanagedTags, unmanagedTopLevelKeys)
  return {
    driftDetected,
    driftKind,
    unmanagedAcls,
    unmanagedTags,
    unmanagedTopLevelKeys,
    ...(summary !== undefined ? { summary } : {}),
  }
}
