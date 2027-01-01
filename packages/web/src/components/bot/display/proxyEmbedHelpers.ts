import {
  WEB_PROXY_QUERY_AUTH_PARAM_PATTERN,
  WEB_PROXY_TARGET_ID_PATTERN,
  isAllowedProxyTargetUrl,
  webProxyTargetUpsertRequestSchema,
  type WebProxyConfigTarget,
  type WebProxyEmbedMode,
  type WebProxyHealthResponse,
  type WebProxyPublicTarget,
  type WebProxyTargetKind,
  type WebProxyTargetUpsertRequestInput,
} from '@starhive/protocol'

export const ALL_GROUPS_VALUE = '__all__'
export const UNGROUPED_LABEL = '未分组'

export interface EffectiveQueryAuthConfig {
  param: string
  label: string
  placeholder: string
  isDshDefault: boolean
}

/**
 * 解析目标的有效 queryAuth 授权配置：
 * - 显式配置了 `queryAuth` 时优先使用（如 magpie 的 `?k=`）；
 * - 未显式配置但 `kind === 'dsh'` 时回退为 `?token=`；
 * - 其余 `generic` 目标返回 `null`（不展示授权按钮）。
 */
export function resolveEffectiveQueryAuth(
  target: Pick<WebProxyPublicTarget, 'kind' | 'queryAuth'> | null,
): EffectiveQueryAuthConfig | null {
  if (target === null) return null
  if (target.queryAuth !== undefined) {
    return {
      param: target.queryAuth.param,
      label: target.queryAuth.label ?? `${target.queryAuth.param} 授权`,
      placeholder: target.queryAuth.placeholder ?? `输入 ${target.queryAuth.param} 参数值`,
      isDshDefault: false,
    }
  }
  if (target.kind === 'dsh') {
    return {
      param: 'token',
      label: 'Token 授权',
      placeholder: '粘贴 dsh 启动日志中的 launch token',
      isDshDefault: true,
    }
  }
  return null
}

/** 归一化目标分组名（未声明时归入「未分组」）。 */
export function targetGroupName(target: Pick<WebProxyPublicTarget, 'group'>): string {
  const trimmed = target.group?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : UNGROUPED_LABEL
}

/** 提取有序分组列表：命名分组按首次出现顺序排列，存在未分组项时排在最后。 */
export function extractProxyGroups(targets: readonly WebProxyPublicTarget[]): string[] {
  const named: string[] = []
  let hasUngrouped = false
  for (const target of targets) {
    const trimmed = target.group?.trim()
    if (trimmed !== undefined && trimmed.length > 0) {
      if (!named.includes(trimmed)) named.push(trimmed)
    } else {
      hasUngrouped = true
    }
  }
  if (named.length === 0) return []
  return hasUngrouped ? [...named, UNGROUPED_LABEL] : named
}

export interface GroupedProxyTargets {
  group: string
  targets: WebProxyPublicTarget[]
}

/** 按分组聚合服务列表，用于「服务总览」卡片墙展示。 */
export function groupProxyTargets(targets: readonly WebProxyPublicTarget[]): GroupedProxyTargets[] {
  const map = new Map<string, WebProxyPublicTarget[]>()
  for (const target of targets) {
    const group = targetGroupName(target)
    const bucket = map.get(group)
    if (bucket !== undefined) {
      bucket.push(target)
    } else {
      map.set(group, [target])
    }
  }
  return [...map.entries()].map(([group, items]) => ({ group, targets: items }))
}

export type HealthTone = 'idle' | 'online' | 'auth' | 'offline'

export function describeTargetHealth(
  target: Pick<WebProxyPublicTarget, 'autoAuth' | 'resolved'> | null,
  health: WebProxyHealthResponse | null,
  probing: boolean,
): { tone: HealthTone; label: string } {
  if (target === null) return { tone: 'idle', label: '未检测' }
  if (target.resolved === false) return { tone: 'offline', label: '节点未解析' }
  if (probing && health === null) return { tone: 'idle', label: '检测中…' }
  if (health === null) return { tone: 'idle', label: '未检测' }
  if (!health.online) return { tone: 'offline', label: '离线' }
  if (health.authRequired === true) {
    return { tone: 'auth', label: `在线（需授权 · ${health.latencyMs}ms）` }
  }
  if (target.autoAuth === true) {
    return { tone: 'online', label: `在线（自动免密 · ${health.latencyMs}ms）` }
  }
  return { tone: 'online', label: `在线 · ${health.latencyMs}ms` }
}

export function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null) {
    const err = (payload as { error?: { message?: unknown } }).error
    if (typeof err?.message === 'string' && err.message.trim().length > 0) {
      return err.message.trim()
    }
    const msg = (payload as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg.trim()
    }
  }
  return fallback
}

// ---------------------------------------------------------------------------
// 集群服务管理表单草稿与序列化
// ---------------------------------------------------------------------------

export type ProxyAddressMode = 'device' | 'url'

export interface ProxyTargetFormDraft {
  id: string
  label: string
  kind: WebProxyTargetKind
  group: string
  order: string
  icon: string
  description: string
  addressMode: ProxyAddressMode
  targetUrl: string
  deviceId: string
  deviceProtocol: 'http' | 'https'
  devicePort: string
  deviceBasePath: string
  devicePreferLoopback: boolean
  embedMode: WebProxyEmbedMode
  directUrl: string
  healthPath: string
  allowUpstreamAuthorization: boolean
  queryAuthEnabled: boolean
  queryAuthParam: string
  queryAuthLabel: string
  queryAuthPlaceholder: string
}

export function createEmptyProxyTargetDraft(defaultDeviceId = ''): ProxyTargetFormDraft {
  return {
    id: '',
    label: '',
    kind: 'generic',
    group: '',
    order: '0',
    icon: '',
    description: '',
    addressMode: defaultDeviceId !== '' ? 'device' : 'url',
    targetUrl: '',
    deviceId: defaultDeviceId,
    deviceProtocol: 'http',
    devicePort: '8080',
    deviceBasePath: '/',
    devicePreferLoopback: true,
    embedMode: 'iframe',
    directUrl: '',
    healthPath: '/',
    allowUpstreamAuthorization: false,
    queryAuthEnabled: false,
    queryAuthParam: 'k',
    queryAuthLabel: '',
    queryAuthPlaceholder: '',
  }
}

export function draftFromConfigTarget(target: WebProxyConfigTarget): ProxyTargetFormDraft {
  const hasDevice = target.deviceEndpoint !== undefined
  return {
    id: target.id,
    label: target.label,
    kind: target.kind,
    group: target.group ?? '',
    order: String(target.order),
    icon: target.icon ?? '',
    description: target.description ?? '',
    addressMode: hasDevice ? 'device' : 'url',
    targetUrl: target.targetUrl ?? '',
    deviceId: target.deviceEndpoint?.deviceId ?? '',
    deviceProtocol: target.deviceEndpoint?.protocol ?? 'http',
    devicePort: target.deviceEndpoint !== undefined ? String(target.deviceEndpoint.port) : '8080',
    deviceBasePath: target.deviceEndpoint?.basePath ?? '/',
    devicePreferLoopback: target.deviceEndpoint?.preferLoopback ?? false,
    embedMode: target.embedMode,
    directUrl: target.directUrl ?? '',
    healthPath: target.healthPath,
    allowUpstreamAuthorization: target.allowUpstreamAuthorization,
    queryAuthEnabled: target.queryAuth !== undefined,
    queryAuthParam: target.queryAuth?.param ?? 'k',
    queryAuthLabel: target.queryAuth?.label ?? '',
    queryAuthPlaceholder: target.queryAuth?.placeholder ?? '',
  }
}

export function buildUpsertRequestFromDraft(
  draft: ProxyTargetFormDraft,
): { ok: true; id: string; body: WebProxyTargetUpsertRequestInput } | { ok: false; error: string } {
  const id = draft.id.trim()
  if (!WEB_PROXY_TARGET_ID_PATTERN.test(id)) {
    return { ok: false, error: '服务 ID 仅允许小写字母、数字和连字符（1~48 字符，须以字母或数字开头）' }
  }
  const label = draft.label.trim()
  if (label.length === 0) {
    return { ok: false, error: '请填写服务名称' }
  }
  const parsedOrder = Number.parseInt(draft.order.trim() || '0', 10)
  if (!Number.isInteger(parsedOrder)) {
    return { ok: false, error: '排序值必须是整数' }
  }
  const healthPath = draft.healthPath.trim() || '/'
  if (!healthPath.startsWith('/')) {
    return { ok: false, error: '探活路径 healthPath 必须以 / 开头' }
  }

  const body: WebProxyTargetUpsertRequestInput = {
    id,
    label,
    kind: draft.kind,
    order: parsedOrder,
    embedMode: draft.embedMode,
    healthPath,
    allowUpstreamAuthorization: draft.allowUpstreamAuthorization,
  }

  const group = draft.group.trim()
  if (group.length > 0) body.group = group
  const icon = draft.icon.trim()
  if (icon.length > 0) body.icon = icon
  const description = draft.description.trim()
  if (description.length > 0) body.description = description

  if (draft.addressMode === 'device') {
    const deviceId = draft.deviceId.trim()
    if (deviceId.length === 0) {
      return { ok: false, error: '请选择或填写目标集群设备 ID' }
    }
    const port = Number.parseInt(draft.devicePort.trim(), 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: '设备端口必须是 1~65535 的整数' }
    }
    const basePath = draft.deviceBasePath.trim() || '/'
    if (!basePath.startsWith('/') || basePath.startsWith('//') || basePath.includes('?') || basePath.includes('#')) {
      return { ok: false, error: '基础路径必须以单个 / 开头，且不能包含 ? 或 #' }
    }
    body.deviceEndpoint = {
      deviceId,
      protocol: draft.deviceProtocol,
      port,
      basePath,
      preferLoopback: draft.devicePreferLoopback,
    }
  } else {
    const targetUrl = draft.targetUrl.trim()
    if (targetUrl.length === 0) {
      return { ok: false, error: '请填写私网目标 URL' }
    }
    if (!isAllowedProxyTargetUrl(targetUrl)) {
      return { ok: false, error: '私网 URL 仅允许 loopback / RFC1918 私网 / Tailscale 100.64.0.0/10 / IPv6 ULA 地址' }
    }
    body.targetUrl = targetUrl
  }

  const directUrl = draft.directUrl.trim()
  if (directUrl.length > 0) {
    if (!isAllowedProxyTargetUrl(directUrl)) {
      return { ok: false, error: '直连地址 directUrl 仅允许内网/Tailscale 私网 http/https 地址' }
    }
    body.directUrl = directUrl
  }

  if (draft.queryAuthEnabled) {
    const param = draft.queryAuthParam.trim()
    if (!WEB_PROXY_QUERY_AUTH_PARAM_PATTERN.test(param)) {
      return { ok: false, error: 'Query 授权参数名仅允许字母、数字、下划线或连字符（1~32 字符）' }
    }
    const qLabel = draft.queryAuthLabel.trim()
    const qPlaceholder = draft.queryAuthPlaceholder.trim()
    body.queryAuth = {
      param,
      ...(qLabel.length > 0 ? { label: qLabel } : {}),
      ...(qPlaceholder.length > 0 ? { placeholder: qPlaceholder } : {}),
    }
  }

  const validated = webProxyTargetUpsertRequestSchema.safeParse(body)
  if (!validated.success) {
    const msg = validated.error.issues.map(i => i.message).join('; ')
    return { ok: false, error: msg || '服务配置校验失败' }
  }
  return { ok: true, id, body }
}
