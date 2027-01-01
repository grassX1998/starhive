import {
  WEB_PROXY_MAX_TARGETS,
  isAllowedProxyTargetUrl,
  webProxyTargetIdSchema,
  webProxyTargetSchema,
  webProxyTargetUpsertRequestSchema,
  type DeviceSummary,
  type WebProxyConfigTarget,
  type WebProxyTarget,
  type WebProxyTargetInput,
  type WebProxyTargetUpsertRequestInput,
  type WorkspaceDelta,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceStore } from './store.js'

/** Zero-Hub Workspace NS2 中按单条目持久化集群反代服务的配置键前缀（落入现有 other 分桶）。 */
export const CLUSTER_PROXY_TARGET_CONFIG_PREFIX = 'proxy.target.'

export function clusterProxyTargetConfigKey(id: string): string {
  return `${CLUSTER_PROXY_TARGET_CONFIG_PREFIX}${id}`
}

export function isClusterProxyTargetDelta(delta: WorkspaceDelta): boolean {
  return (
    delta.ns2?.some(entry => entry.data.key.startsWith(CLUSTER_PROXY_TARGET_CONFIG_PREFIX)) ?? false
  )
}

export function readClusterProxyTarget(store: WorkspaceStore, id: string): WebProxyTarget | undefined {
  if (!webProxyTargetIdSchema.safeParse(id).success) return undefined
  const raw = store.getConfigValue<unknown>(clusterProxyTargetConfigKey(id))
  if (raw === undefined) return undefined
  const parsed = webProxyTargetSchema.safeParse(raw)
  if (!parsed.success || parsed.data.id !== id) return undefined
  return parsed.data
}

export function listClusterProxyTargets(store: WorkspaceStore): WebProxyTarget[] {
  const result: WebProxyTarget[] = []
  for (const key of store.listActiveNs2Keys()) {
    if (!key.startsWith(CLUSTER_PROXY_TARGET_CONFIG_PREFIX)) continue
    const id = key.slice(CLUSTER_PROXY_TARGET_CONFIG_PREFIX.length)
    const target = readClusterProxyTarget(store, id)
    if (target !== undefined) result.push(target)
  }
  result.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  return result
}

export function applyClusterProxyTargetUpsert(
  store: WorkspaceStore,
  id: string,
  input: WebProxyTargetUpsertRequestInput,
): { target: WebProxyTarget; delta: WorkspaceDelta } {
  const parsedId = webProxyTargetIdSchema.safeParse(id)
  if (!parsedId.success) {
    throw new BrokerRequestError('BAD_REQUEST', `无效的反代目标 ID：${id}`)
  }
  const parsedInput = webProxyTargetUpsertRequestSchema.safeParse(input)
  if (!parsedInput.success) {
    const detail = parsedInput.error.issues
      .map(i => (i.path.length > 0 ? `${i.path.map(String).join('.')}: ${i.message}` : i.message))
      .join('; ')
    throw new BrokerRequestError('BAD_REQUEST', detail || '无效的反代目标配置')
  }
  if (parsedInput.data.id !== undefined && parsedInput.data.id !== parsedId.data) {
    throw new BrokerRequestError('BAD_REQUEST', '请求体中的 id 与路径参数不一致')
  }

  const existing = readClusterProxyTarget(store, parsedId.data)
  if (existing === undefined && listClusterProxyTargets(store).length >= WEB_PROXY_MAX_TARGETS) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `集群反代目标数量已达上限（最多 ${WEB_PROXY_MAX_TARGETS} 个）`,
    )
  }

  const target = webProxyTargetSchema.parse({
    ...parsedInput.data,
    id: parsedId.data,
  })
  const { delta } = store.putConfig(clusterProxyTargetConfigKey(target.id), target)
  return { target, delta }
}

export function applyClusterProxyTargetDelete(
  store: WorkspaceStore,
  id: string,
): { deleted: true; delta: WorkspaceDelta } {
  const parsedId = webProxyTargetIdSchema.safeParse(id)
  if (!parsedId.success) {
    throw new BrokerRequestError('BAD_REQUEST', `无效的反代目标 ID：${id}`)
  }
  const existing = readClusterProxyTarget(store, parsedId.data)
  if (existing === undefined) {
    throw new BrokerRequestError(
      'NOT_FOUND',
      `集群注册表中未找到反代目标：${parsedId.data}`,
    )
  }
  const { delta } = store.deleteConfig(clusterProxyTargetConfigKey(parsedId.data))
  return { deleted: true, delta }
}

export type ProxyEndpointPeerSource =
  | { readonly selfDeviceId?: string; listSummaries(): readonly DeviceSummary[] }
  | { readonly selfDeviceId?: string; readonly summaries: readonly DeviceSummary[] }

export interface ResolvedTargetEndpointResult {
  resolved: boolean
  targetUrl?: string
  unresolvedReason?: string
}

function getPeerSummaries(peerSource: ProxyEndpointPeerSource): readonly DeviceSummary[] {
  return 'listSummaries' in peerSource ? peerSource.listSummaries() : peerSource.summaries
}

function formatHostForUrl(host: string): string | null {
  const trimmed = host.trim()
  if (trimmed.length === 0 || /[\s/@?#\\]/.test(trimmed)) return null
  if (trimmed.includes(':')) {
    const bare = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
    return `[${bare}]`
  }
  return trimmed
}

/**
 * 动态解析反代目标的实际可达 URL：
 * - 若配置了 `deviceEndpoint`，优先按 `PeerRouter.listSummaries()` 解析目标设备最新 `tailnetIp`
 *   （命中本机且 `preferLoopback: true` 时走 `127.0.0.1`），拼装后强制经 `isAllowedProxyTargetUrl` 校验防 SSRF；
 * - 若目标设备离线或缺少有效内网 IP，保留条目并标记 `resolved: false`；
 * - 若仅配置静态 `targetUrl`，同样经 `isAllowedProxyTargetUrl` 校验后返回。
 */
export function resolveTargetEndpoint(
  target: WebProxyTarget,
  peerSource: ProxyEndpointPeerSource,
): ResolvedTargetEndpointResult {
  if (target.deviceEndpoint !== undefined) {
    const ep = target.deviceEndpoint
    const isSelf = peerSource.selfDeviceId !== undefined && ep.deviceId === peerSource.selfDeviceId
    let rawHost: string | undefined

    if (isSelf && ep.preferLoopback) {
      rawHost = '127.0.0.1'
    } else {
      const summaries = getPeerSummaries(peerSource)
      const summary = summaries.find(s => s.deviceId === ep.deviceId)
      if (summary === undefined) {
        return {
          resolved: false,
          unresolvedReason: `target device "${ep.deviceId}" not found in workspace`,
        }
      }
      if (summary.status !== 'online') {
        return {
          resolved: false,
          unresolvedReason: `target device "${ep.deviceId}" is offline`,
        }
      }
      const tailnetIp = summary.tailnet?.ip?.trim()
      if (tailnetIp === undefined || tailnetIp === '') {
        return {
          resolved: false,
          unresolvedReason: `target device "${ep.deviceId}" has no tailnet IP`,
        }
      }
      rawHost = tailnetIp
    }

    const formattedHost = formatHostForUrl(rawHost)
    if (formattedHost === null) {
      return {
        resolved: false,
        unresolvedReason: `target device "${ep.deviceId}" reported an invalid host`,
      }
    }
    const candidateUrl = `${ep.protocol}://${formattedHost}:${ep.port}${ep.basePath}`
    if (!isAllowedProxyTargetUrl(candidateUrl)) {
      return {
        resolved: false,
        unresolvedReason: `resolved endpoint for device "${ep.deviceId}" is rejected by SSRF allowlist`,
      }
    }
    return { resolved: true, targetUrl: candidateUrl }
  }

  if (target.targetUrl !== undefined && isAllowedProxyTargetUrl(target.targetUrl)) {
    return { resolved: true, targetUrl: target.targetUrl }
  }
  return { resolved: false, unresolvedReason: 'missing or disallowed targetUrl' }
}

/**
 * 合并本机 `node-config.json` 与集群 `ns2` 反代注册表，并动态解析所有端点：
 * - 同 `id` 时本机配置优先并标记 `source: 'local'`，其余标记 `source: 'cluster'`；
 * - 按 `order` 升序、`id` 字典序稳定排列，上限 `WEB_PROXY_MAX_TARGETS`。
 */
export function mergeProxyTargets(
  localTargets: readonly WebProxyTargetInput[] | undefined,
  clusterTargets: readonly WebProxyTargetInput[] | undefined,
  peerSource: ProxyEndpointPeerSource,
): WebProxyConfigTarget[] {
  const merged = new Map<string, { config: WebProxyTarget; source: 'local' | 'cluster' }>()

  for (const raw of localTargets ?? []) {
    const parsed = webProxyTargetSchema.safeParse(raw)
    if (!parsed.success || merged.has(parsed.data.id)) continue
    merged.set(parsed.data.id, { config: parsed.data, source: 'local' })
  }
  for (const raw of clusterTargets ?? []) {
    const parsed = webProxyTargetSchema.safeParse(raw)
    if (!parsed.success || merged.has(parsed.data.id)) continue
    merged.set(parsed.data.id, { config: parsed.data, source: 'cluster' })
  }

  const ordered = [...merged.values()]
    .sort((a, b) => a.config.order - b.config.order || a.config.id.localeCompare(b.config.id))
    .slice(0, WEB_PROXY_MAX_TARGETS)

  return ordered.map(({ config, source }) => {
    const endpoint = resolveTargetEndpoint(config, peerSource)
    return {
      ...config,
      source,
      resolved: endpoint.resolved,
      ...(endpoint.targetUrl !== undefined ? { resolvedTargetUrl: endpoint.targetUrl } : {}),
      ...(endpoint.unresolvedReason !== undefined
        ? { unresolvedReason: endpoint.unresolvedReason }
        : {}),
    }
  })
}
