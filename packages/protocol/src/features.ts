/**
 * gateway/broker/Web 的功能协商（W1.1 / B1、B2）。
 *
 * - broker：连接 `/ws/broker` 时在 HTTP 升级请求头里带 `x-starhive-features`；
 *   新 gateway 在 101 响应头回同名头，值为双方交集。协商结果绑定当前 connGen。
 * - Web：浏览器 WebSocket 不能自定义头，改用 `/ws/ui?features=...` 查询参数 opt-in。
 *
 * 旧端会忽略未知头/未知查询参数，因此协商本身不改变 hello 回执形状。
 */

export const FEATURE_HEADER = 'x-starhive-features'

/** Web 用查询参数 opt-in（浏览器 WebSocket 不能自定义头）。 */
export const FEATURE_QUERY = 'features'

/**
 * 支持的全部 wire 特性词汇表（保留供握手头/查询参数宽容解析及跨版本 presence 过滤）。
 */
export const BROKER_FEATURES = [
  'chat.v2',
  'chat.v3',
  'chat.lazy.v1',
  'chat.childEvents.v1',
  'agentConfig.v1',
  'agentConfig.v2',
  'agentConfig.v3',
  'agentConfig.v4',
  'agentConfig.v5',
  'agentConfig.v6',
  'agentConfig.v7',
  'agentConfig.v8',
  'engines.v1',
  'engines.v2',
  'chat.images.v1',
  'chat.attachments.v1',
  'usage.v1',
  'tasks.v1',
  'tasks.v2',
  'scm.v1',
  'subtasks.v1',
  'mesh.v1',
  'workspace.v1',
  'hostAgent.v1',
  'hostAgent.v2',
  'hostAgent.projectVcs.v1',
  'hostAgent.remote.v1',
  'hostAgent.queue.v1',
  'hostAgent.retry.v1',
  'bot.v1',
  'telemetry.pull.v1',
] as const

export type BrokerFeature = (typeof BROKER_FEATURES)[number]

/**
 * 只用于握手协商、不得写入签名公告（NS4 presence / Peer 目录）的特性。
 *
 * 旧版节点用 `z.enum(BROKER_FEATURES)` 严格解析 presence 与目录条目的 `features`，
 * 遇到未知值会拒绝整个 snapshot / delta。新特性只应通过 WS 握手头协商，
 * 远端 link 的真实特性以握手结果为准（peerPool 在 upgrade 时覆盖 link.features）。
 */
export type HandshakeOnlyFeature =
  | 'chat.attachments.v1'
  | 'hostAgent.v2'
  | 'hostAgent.projectVcs.v1'
  | 'hostAgent.remote.v1'
  | 'hostAgent.queue.v1'
  | 'hostAgent.retry.v1'
  | 'bot.v1'
  | 'telemetry.pull.v1'

export const HANDSHAKE_ONLY_FEATURES: readonly BrokerFeature[] = [
  'chat.attachments.v1',
  'hostAgent.v2',
  'hostAgent.projectVcs.v1',
  'hostAgent.remote.v1',
  'hostAgent.queue.v1',
  'hostAgent.retry.v1',
  'bot.v1',
  'telemetry.pull.v1',
]

const HANDSHAKE_ONLY_FEATURE_SET: ReadonlySet<string> = new Set(HANDSHAKE_ONLY_FEATURES)

/** 过滤掉握手专用特性，得到可安全写入签名公告的已知特性列表。 */
export function toAnnouncedFeatures(features: Iterable<string>): BrokerFeature[] {
  const result: BrokerFeature[] = []
  for (const feature of features) {
    if (isBrokerFeature(feature) && !HANDSHAKE_ONLY_FEATURE_SET.has(feature)) {
      result.push(feature)
    }
  }
  return result
}

/** 已知 feature 名。 */
export function isBrokerFeature(value: string): value is BrokerFeature {
  return (BROKER_FEATURES as readonly string[]).includes(value)
}

/**
 * 解析逗号分隔的 feature 头/查询参数。
 * 去空白、去重、丢弃未知值；空值返回空数组。
 */
export function parseFeatureHeader(value: string | null | undefined): BrokerFeature[] {
  if (value === null || value === undefined || value.trim() === '') return []
  const seen = new Set<BrokerFeature>()
  for (const token of value.split(',')) {
    const feature = token.trim()
    if (isBrokerFeature(feature)) seen.add(feature)
  }
  return [...seen]
}

/** 生成逗号分隔的 feature 头/查询参数（去空白、去重，保留调用方给的顺序）。 */
export function formatFeatureHeader(features: readonly string[]): string {
  const seen = new Set<string>()
  for (const feature of features) {
    const token = feature.trim()
    if (token.length > 0) seen.add(token)
  }
  return [...seen].join(',')
}

/** 双方特性交集；返回顺序按 `supported` 的声明顺序，结果可重复。 */
export function negotiateFeatures(
  requested: readonly string[],
  supported: readonly string[],
): string[] {
  const offered = new Set(requested)
  const result: string[] = []
  for (const feature of supported) {
    if (offered.has(feature) && !result.includes(feature)) result.push(feature)
  }
  return result
}
