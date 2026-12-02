import type { IncomingMessage, ServerResponse } from 'node:http'

import type {
  AgentConfigGetResponse,
  AgentConfigPutRequest,
  AgentConfigSecretDeleteResponse,
  AgentConfigSecretPutResponse,
  AgentConfigSkillFileUploadRequest,
  AgentConfigSkillFileUploadResponse,
  AgentConfigSkillSourceSyncResponse,
  AutoUpdatePolicyState,
  BrokerFeature,
  BrokerReqBody,
  BrokerReqOp,
  BrokerResBody,
  DeviceCap,
  DeviceSummary,
  GatewayInfoResponse,
  GitHubReleasesResponse,
  GitHubSyncRequest,
  GitHubSyncResponse,
  PeerLinkMode,
  Project,
  ReleaseSourceConfig,
  ReleaseSourceUpdateRequest,
  TailnetPolicyPublishResponse,
  UpdateAvailable,
  UpdateRecord,
  UsageQueryResponse,
  WorkspaceApproveJoinRequest,
  WorkspaceApproveJoinResponse,
  WorkspaceInviteResponse,
  WorkspaceRejectJoinResponse,
  WorkspaceRevokeMemberResponse,
  WorkspaceRole,
  WorkspaceStatusResponse,
} from '@starhive/protocol'

export interface WorkspaceRuntimeInfo {
  workspaceId: string
  deviceId: string
  role: WorkspaceRole
  canWrite: boolean
}

export type OnTailnetPolicyPublished = (
  result: TailnetPolicyPublishResponse,
) => Promise<void> | void

export interface WebLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug?(message: string): void
}

export interface WebSessionResult {
  cookieValue: string
  expiresAt: string
}

/** 浏览器登录与会话校验接口（支持 Authority 本地 Auth 与分布式节点 scrypt-v1 + 一次性 Ticket Auth）。 */
export interface WebAuthProvider {
  readonly sessionTtlMs: number
  login(token: string): Promise<WebSessionResult | undefined> | WebSessionResult | undefined
  loginWithTicket?(ticket: string): WebSessionResult | undefined
  verifySession(cookieValue: string): boolean
  logout(cookieValue: string): void
}

/**
 * 统一设备通信路由器抽象（取代原 UiHub 对单点 BrokerHub 的硬依赖）：
 * - 本机设备走进程内零拷贝直调（mode = 'local'）；
 * - 远端入域设备走 Tailnet mTLS P2P 直连（mode = 'direct'）；
 * - 未升级老设备可选走过渡期中继（mode = 'relay'）。
 */
export interface PeerRouter {
  readonly selfDeviceId?: string
  isOnline(deviceId: string): boolean
  hasCap(deviceId: string, cap: DeviceCap): boolean
  hasFeature(deviceId: string, feature: BrokerFeature): boolean
  hasEnginesV2(deviceId: string): boolean
  currentGen(deviceId: string): number | undefined
  getSummary(deviceId: string): DeviceSummary | undefined
  listSummaries(): DeviceSummary[]
  getLinkMode(deviceId: string): PeerLinkMode | 'offline'

  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs?: number,
  ): Promise<BrokerResBody<T>>

  startExec(deviceId: string, execId: string, body: BrokerReqBody<'exec.start'>): Promise<void>
  hasActiveExec(deviceId: string, execId: string): boolean
  sendTerminalFrame(deviceId: string, channel: number, payload: Uint8Array, gen?: number): boolean

  /** 分布式项目聚合与直连写入。 */
  listProjects(): Promise<Project[]>
  addProject(deviceId: string, path: string): Promise<Project>
  deleteProject(deviceId: string, path: string): Promise<void>

  /** 分布式用量聚合查询。 */
  queryUsage?(params: URLSearchParams): Promise<UsageQueryResponse>
}

/**
 * 控制面代理接口：本地 Web 节点收到全局管理写操作时转发给 Authority；
 * Authority 离线时返回优雅降级错误（503），不影响本地及 P2P 直连开发工作。
 */
export interface AuthorityBridge {
  /** 是否配置了远端 Authority 地址。 */
  readonly available: boolean
  /** 转发受支持的全局管理路由（/api/agent-config*、/api/join-tokens、DELETE /api/devices/:id、/api/artifacts*、/api/updates*、/api/config*）。 */
  proxyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    sessionCookie: string,
  ): Promise<boolean>
  /** 查询全局升级记录（供 /ws/ui resume 回填，离线返回空数组）。 */
  listUpdates(ids?: readonly string[]): UpdateRecord[]
  /** 可选：向 Authority 查询控制面版本与可更新状态（离线/无会话返回 undefined，调用方降级本机信息）。 */
  getGatewayInfo?(sessionCookie: string): Promise<GatewayInfoResponse | undefined>
  /** 可选：向 Authority 同步各设备可更新版本缓存（内置短期去重；离线静默忽略）。 */
  syncDeviceUpdates?(sessionCookie: string, options?: { force?: boolean }): Promise<void>
  /** 可选：读取已缓存的设备可更新版本（若目标版本等于当前运行版本则自动忽略）。 */
  getDeviceUpdateAvailable?(deviceId: string, currentVersion: string): UpdateAvailable | undefined
  /** 可选：向 Authority 查询全量历史用量统计（离线或无控制面会话时返回 undefined，交由本机联邦聚合兜底）。 */
  getUsage?(search: string, sessionCookie: string): Promise<UsageQueryResponse | undefined>
}

export interface WebTlsMaterial {
  keyPem: string
  certPem: string
  caPem: string
}

export interface WebTlsPublicInfo {
  caFingerprint: string
  serverPin: string
  caUrl: string
}

/**
 * Zero-Hub 工作区本地权威控制器（注入给 `createMeshWebServer`，消除对中心 Hub 的代理依赖）：
 * - Workspace 成员、角色、入域邀请码、待审批队列与吊销；
 * - AgentConfig 与加密 Secrets（经 Workspace NS2 + WorkspaceBlobStore 同步）；
 * - 直连 GitHub Releases 检查与经 P2P RPC 触发节点自更新。
 */
export interface ZeroHubWebController {
  getWorkspaceStatus(): WorkspaceStatusResponse
  createWorkspaceInvite(ttlMs?: number): WorkspaceInviteResponse
  approveWorkspaceJoin(
    requestId: string,
    body: WorkspaceApproveJoinRequest,
  ): Promise<WorkspaceApproveJoinResponse>
  rejectWorkspaceJoin(requestId: string, reason?: string): Promise<WorkspaceRejectJoinResponse>
  revokeWorkspaceMember(deviceId: string, reason?: string): Promise<WorkspaceRevokeMemberResponse>

  getAgentConfig?(): AgentConfigGetResponse
  putAgentConfig?(
    body: AgentConfigPutRequest,
  ): Promise<{ ok: true; rev: number; updatedAt: string } | { ok: false; conflict: true; rev: number }>
  putAgentConfigSecret?(secretId: string, value: string): Promise<AgentConfigSecretPutResponse>
  deleteAgentConfigSecret?(secretId: string): Promise<AgentConfigSecretDeleteResponse>
  uploadAgentConfigSkillFile?(
    skillId: string,
    body: AgentConfigSkillFileUploadRequest,
  ): AgentConfigSkillFileUploadResponse
  syncAgentConfigSkillSource?(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse>

  getGitHubReleases?(): GitHubReleasesResponse
  updateReleaseSource?(patch: ReleaseSourceUpdateRequest): Promise<ReleaseSourceConfig>
  syncGitHubReleases?(req?: GitHubSyncRequest): Promise<GitHubSyncResponse>
  setAutoUpdate?(target: string, enabled: boolean): Promise<AutoUpdatePolicyState>
  listUpdates?(query?: { target?: string; status?: string; limit?: number }): UpdateRecord[]
  createDirectUpdate?(target: string, version: string): Promise<{ update: UpdateRecord }>
}
