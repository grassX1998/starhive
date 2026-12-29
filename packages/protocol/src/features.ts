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
 * gateway 支持的全部特性；也是 broker 请求升级时携带的候选集合。
 *
 * - chat.images.v1：对话图片附件（ChatAttachment.kind === 'image'）。未协商的连接上，
 *   发送端必须把 chat.event 里的图片附件降级为 file（downgradeChatEventImages），
 *   gateway 也不得把带图片的 chat.send 转给未协商的 broker。
 * - chat.v3：对话事件 v3 形状（新事件类型与可选字段）与 chat.catalog / chat.blobGet。
 *   未协商的连接由 gateway 逐连接投影为 v2（projectChatFrameToV2）。
 * - agentConfig.v2：Agent 配置模型目录（ModelService.models），独立于 chat.v3 协商。
 * - engines.v2：引擎集合可能含系统引擎 agy（A4）；只在同时协商了 engines.v1 时生效
 *   （用 `hasEnginesV2` 判断）。未协商的对端按 A4 投影：引擎状态去掉 agy、过滤 agy 对话、
 *   Agent 配置去掉 systemEngines。
 * - chat.lazy.v1：对话思考/diff/工具长载荷按需加载（reasoning_start、reasoning_end.textRef、
 *   file_diff.patchRef、tool_call.inputRef）。未协商的连接由发送端投影剥离引用并转成同 seq gap。
 * - chat.childEvents.v1：子会话历史（chat.childHistory）携带结构化事件流（events），
 *   与主对话保持一致的思考块、工具卡、工具组与文件改动展示；未协商的连接投影剥离 events。
 * - tasks.v1：Task vs Session 建模、Git Worktree 严格隔离原语、Draft 延迟创建与归档门禁
 *   （依赖 chat.v3，用 `hasTasksV1` 判断）。
 * - scm.v1：Broker 侧 GitHub/GitLab 凭据配置、git fetch/push、PR/MR 与分支 CI 监控
 *   （用 `hasScmV1` 判断）。
 * - hostAgent.queue.v1：Host Agent 运行中插话（steer）与排队（queue）、`hostAgent.queueEdit`
 *   与 `queue` 事件（依赖 hostAgent.v1，用 `hasHostAgentQueueV1` 判断）。未协商的对端不下发
 *   queue 事件、剥离 subscribe 响应中的 queue 字段，并拒绝带 delivery 的 send。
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

/** 过滤出可安全写入签名 presence / Peer 目录的特性集合（`toAnnouncedFeatures` 别名）。 */
export function presenceSafeFeatures(features: readonly BrokerFeature[]): BrokerFeature[] {
  return toAnnouncedFeatures(features)
}

/** `engines.v2` 只在同时协商 `engines.v1` 时生效（A4）。 */
export function hasEnginesV2(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('engines.v1') && set.has('engines.v2')
}

/** `chat.lazy.v1` 只在同时协商 `chat.v3` 时生效（依赖 v3 events 与 chat.blobGet）。 */
export function hasChatLazyV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('chat.v3') && set.has('chat.lazy.v1')
}

/** `chat.childEvents.v1` 只在同时协商 `chat.v3` 时生效（依赖 chat.childHistory 与 v3 events）。 */
export function hasChatChildEventsV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('chat.v3') && set.has('chat.childEvents.v1')
}

/** 是否协商 tasks.v1（Task 建模、Git Worktree 隔离与归档门禁，依赖 chat.v3）。 */
export function hasTasksV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('chat.v3') && set.has('tasks.v1')
}

/** 是否协商 tasks.v2（无远端 Git 本地闭环、无 Git 原地/副本隔离、项目能力探测与回滚，依赖 tasks.v1）。 */
export function hasTasksV2(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasTasksV1(set) && set.has('tasks.v2')
}

/** 是否协商 scm.v1（Broker 侧远端凭据、Push/Fetch 与 PR/CI 监控）。 */
export function hasScmV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('scm.v1')
}

/** 是否协商 subtasks.v1（去中心化跨项目只读 Subtask 编排与追踪，依赖 tasks.v1 与 chat.v3）。 */
export function hasSubtasksV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasTasksV1(set) && set.has('subtasks.v1')
}

/** 是否协商 agentConfig.v3（多 Provider、接入模式区分、动态版本、订阅登录态）。 */
export function hasAgentConfigV3(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('agentConfig.v3')
}

/** 是否协商 agentConfig.v4（插件化 Agent 管理：全插件指令追加、内置 Skills 启停、版本自动热更新）。 */
export function hasAgentConfigV4(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('agentConfig.v4')
}

/** 是否协商 agentConfig.v5（声明式 Git Skill 仓库源与托管 Skill 溯源）。 */
export function hasAgentConfigV5(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('agentConfig.v5')
}

/** 是否协商 agentConfig.v6（Provider 代理配置与分协议连通测试）。 */
export function hasAgentConfigV6(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('agentConfig.v6')
}

/** 是否协商 agentConfig.v7（Host Agent 全局默认模型配置）。 */
export function hasAgentConfigV7(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('agentConfig.v7')
}

/** 是否协商 agentConfig.v8（Skill 仓库源按设备订阅/跨节点拉取、Skill 多设备与配套环境变量）。 */
export function hasAgentConfigV8(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('agentConfig.v8')
}

/** 是否协商 hostAgent.retry.v1（Host Agent 轮次级自动重试提示与 hostAgent.retry 手动重试，依赖 hostAgent.v1）。 */
export function hasHostAgentRetryV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('hostAgent.v1') && set.has('hostAgent.retry.v1')
}

/** 是否协商 usage.v1（Token 与费用账本上报）。 */
export function hasUsageV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('usage.v1')
}

/** 是否协商 mesh.v1（分布式 P2P 直连、本地项目与可开关本地 Web）。 */
export function hasMeshV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('mesh.v1')
}

/** 是否协商 workspace.v1（Zero-Hub Workspace 双级信任与去中心化状态同步）。 */
export function hasWorkspaceV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('workspace.v1')
}

/** 是否协商 hostAgent.v1（Project/Device 内置 Host Agent、提案闭环与原生 Cron，依赖 tasks.v1）。 */
export function hasHostAgentV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasTasksV1(set) && set.has('hostAgent.v1')
}

/** 是否协商 hostAgent.v2（状态板透出后台子任务计数、PR Draft 与自动合并状态，依赖 hostAgent.v1）。 */
export function hasHostAgentV2(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasHostAgentV1(set) && set.has('hostAgent.v2')
}

/** 是否协商 hostAgent.projectVcs.v1（状态板 projectOverviews 透出 vcsKind/remoteProvider/remoteRepo/scmBound，依赖 hostAgent.v1）。 */
export function hasHostAgentProjectVcsV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasHostAgentV1(set) && set.has('hostAgent.projectVcs.v1')
}

/** 是否协商 hostAgent.remote.v1（Host Agent 跨设备态势感知、1 跳直连任务调度与远端委托，依赖 hostAgent.v1）。 */
export function hasHostAgentRemoteV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasHostAgentV1(set) && set.has('hostAgent.remote.v1')
}

/** 是否协商 hostAgent.queue.v1（Host Agent 运行中插话 / 排队，依赖 hostAgent.v1）。 */
export function hasHostAgentQueueV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasHostAgentV1(set) && set.has('hostAgent.queue.v1')
}

/** 是否协商 bot.v1（统一 Scenario Bot 多实例运行时、跨宿主透明路由与 bot.event 订阅）。 */
export function hasBotV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasHostAgentV1(set) && set.has('bot.v1')
}

/** 是否协商 chat.attachments.v1（通用文件附件 kind === 'attachment' 与 25 MiB 附件分块上传）。 */
export function hasChatAttachmentsV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return set.has('chat.attachments.v1')
}

/** 是否协商 telemetry.pull.v1（跨节点主动 Pull 遥测聚类摘要 `telemetry.pullClusters`，依赖 mesh.v1）。 */
export function hasTelemetryPullV1(features: Iterable<string>): boolean {
  const set = features instanceof Set ? (features as Set<string>) : new Set(features)
  return hasMeshV1(set) && set.has('telemetry.pull.v1')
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
