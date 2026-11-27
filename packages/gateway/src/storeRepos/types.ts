import {
  deviceCapsSchema,
  deviceToolsSchema,
  engineInstallPolicySchema,
  engineStatusMapSchema,
  webBindModeSchema,
  type DeviceCap,
  type DeviceTools,
  type EngineInstallPolicy,
  type EngineStatusMap,
  type UpdateStatus,
  type WebBindMode,
} from '@starhive/protocol'

export interface DeviceRow {
  id: string
  hostname: string
  /** 管理员自定义的设备显示名；为 null 时使用系统上报的 hostname。 */
  displayName: string | null
  secretHash: string
  createdAt: string
  lastSeenAt: string | null
  version: string
  os: string
  arch: string
  configRevApplied: number | null
  /** 设备用户 home 目录（broker hello 上报）；旧设备可能为 null。 */
  home: string | null
  /** broker hello 上报的 agent 工具可用性；旧设备可能为 null。 */
  tools: DeviceTools | null
  /** broker hello 上报的能力（fs/git/chat）；旧 broker 为 null。 */
  caps: DeviceCap[] | null
  /** broker 上报的三引擎安装状态（Phase C）；未上报为 null。 */
  engines: EngineStatusMap | null
  /** 引擎安装策略（auto/manual/off）；未设置为 null（视为 auto）。 */
  enginePolicy: EngineInstallPolicy | null
  /** mesh.v1：设备 Tailnet IP。 */
  tailnetIp: string | null
  /** mesh.v1：设备 Tailnet 名称。 */
  tailnetName: string | null
  /** mesh.v1：Peer mTLS 监听端口（null/0 表示未开启）。 */
  peerPort: number | null
  /** mesh.v1：是否启用本地 Web 服务。 */
  webEnabled: boolean
  /** mesh.v1：本地 Web 监听模式。 */
  webBind: WebBindMode | null
  /** mesh.v1：本地 Web 端口。 */
  webPort: number | null
  /** mesh.v1：当前设备 mTLS 证书序列号。 */
  certSerial: string | null
  /** mesh.v1：当前设备 mTLS 证书到期时间（ISO）。 */
  certExpiresAt: string | null
  /** 是否开启该设备服务的自动更新（默认 false）。 */
  autoUpdate: boolean
}

export interface DeviceInsert {
  id: string
  hostname: string
  secretHash: string
  createdAt: string
  lastSeenAt: string | null
  version: string
  os: string
  arch: string
  configRevApplied: number | null
  home?: string | null
  tools?: DeviceTools | null
  caps?: DeviceCap[] | null
}

export interface DeviceHelloUpdate {
  hostname: string
  version: string
  os: string
  arch: string
  lastSeenAt: string
  /** 省略时保留已持久化的 home（兼容旧 broker）。 */
  home?: string | null
  /** 省略时保留已持久化的 tools（兼容旧 broker）。 */
  tools?: DeviceTools | null
  /** hello.caps；旧 broker 省略时传 null 清空旧能力声明。 */
  caps?: DeviceCap[] | null
  /** hello/heartbeat 上报的引擎状态；未协商 engines.v1 时传 null 清空旧值。 */
  engines?: EngineStatusMap | null
  /** mesh.v1：省略时保留已持久化值。 */
  tailnetIp?: string | null
  tailnetName?: string | null
  peerPort?: number | null
  webEnabled?: boolean
  webBind?: WebBindMode | null
  webPort?: number | null
}

export interface DeviceCertUpdate {
  serial: string
  expiresAt: string
  tailnetIp?: string | null
  tailnetName?: string | null
  peerPort?: number | null
  webEnabled?: boolean
  webBind?: WebBindMode | null
  webPort?: number | null
}

export interface RevokedDeviceRow {
  deviceId: string
  revokedAt: string
  reason: string | null
}

export interface UpdateRow {
  updateId: string
  target: string
  from: string
  to: string
  status: UpdateStatus
  createdAt: string
  finishedAt: string | null
  detail: string | null
  /** 最近一次上报的执行 phase（prepared/downloading/...），仅用于展示。 */
  phase: string | null
}

export interface UpdateInsert {
  updateId: string
  target: string
  from: string
  to: string
  status: UpdateStatus
  createdAt: string
  phase?: string | null
}

export interface UpdateQuery {
  target?: string
  status?: UpdateStatus
  limit?: number
}

export interface UpdatePatch {
  status?: UpdateStatus
  finishedAt?: string | null
  detail?: string | null
  phase?: string | null
}

/** tailnet 签发记录：pre-auth key ↔ join token ↔ headscale node。 */
export interface NetIssuanceRow {
  id: string
  keyId: string
  joinTokenHash: string | null
  tag: string
  createdAt: string
  nodeId: string | null
}

export interface JoinTokenRow {
  hash: string
  createdAt: string
  expiresAt: string
  usedAt: string | null
  usedByDevice: string | null
}

/** 项目行：设备 + 文件夹绝对路径。addedAt 为 epoch 毫秒，对外 DTO 转 ISO 时间戳。 */
export interface ProjectRow {
  deviceId: string
  path: string
  addedAt: number
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : String(value)
}

export function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : asString(value)
}

export function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function asTools(value: unknown): DeviceTools | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = deviceToolsSchema.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function asCaps(value: unknown): DeviceCap[] | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = deviceCapsSchema.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function serializeCaps(caps: DeviceCap[] | null | undefined): string | null {
  return caps === undefined || caps === null ? null : JSON.stringify(caps)
}

function asEngines(value: unknown): EngineStatusMap | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = engineStatusMapSchema.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function serializeEngines(engines: EngineStatusMap | null | undefined): string | null {
  return engines === undefined || engines === null ? null : JSON.stringify(engines)
}

export function asEnginePolicy(value: unknown): EngineInstallPolicy | null {
  if (typeof value !== 'string' || value === '') return null
  const parsed = engineInstallPolicySchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function asWebBindMode(value: unknown): WebBindMode | null {
  if (typeof value !== 'string' || value === '') return null
  const parsed = webBindModeSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function effectiveDeviceHostname(
  row: Pick<DeviceRow, 'hostname' | 'displayName'>,
): string {
  const custom = row.displayName?.trim()
  return custom !== undefined && custom.length > 0 ? custom : row.hostname
}

export function toDeviceRow(row: Record<string, unknown>): DeviceRow {
  return {
    id: asString(row.id),
    hostname: asString(row.hostname),
    displayName: asNullableString(row.display_name),
    secretHash: asString(row.secret_hash),
    createdAt: asString(row.created_at),
    lastSeenAt: asNullableString(row.last_seen_at),
    version: asString(row.version),
    os: asString(row.os),
    arch: asString(row.arch),
    configRevApplied: asNullableNumber(row.config_rev_applied),
    home: asNullableString(row.home),
    tools: asTools(row.tools),
    caps: asCaps(row.caps),
    engines: asEngines(row.engines),
    enginePolicy: asEnginePolicy(row.engine_policy),
    tailnetIp: asNullableString(row.tailnet_ip),
    tailnetName: asNullableString(row.tailnet_name),
    peerPort: asNullableNumber(row.peer_port),
    webEnabled: Number(row.web_enabled ?? 0) !== 0,
    webBind: asWebBindMode(row.web_bind),
    webPort: asNullableNumber(row.web_port),
    certSerial: asNullableString(row.cert_serial),
    certExpiresAt: asNullableString(row.cert_expires_at),
    autoUpdate: Number(row.auto_update ?? 0) === 1,
  }
}

export function toRevokedDeviceRow(row: Record<string, unknown>): RevokedDeviceRow {
  return {
    deviceId: asString(row.device_id),
    revokedAt: asString(row.revoked_at),
    reason: asNullableString(row.reason),
  }
}

export function toUpdateRow(row: Record<string, unknown>): UpdateRow {
  return {
    updateId: asString(row.update_id),
    target: asString(row.target),
    from: asString(row.from_version),
    to: asString(row.to_version),
    status: asString(row.status) as UpdateStatus,
    createdAt: asString(row.created_at),
    finishedAt: asNullableString(row.finished_at),
    detail: asNullableString(row.detail),
    phase: asNullableString(row.phase),
  }
}

export function toNetIssuanceRow(row: Record<string, unknown>): NetIssuanceRow {
  return {
    id: asString(row.id),
    keyId: asString(row.key_id),
    joinTokenHash: asNullableString(row.join_token_hash),
    tag: asString(row.tag),
    createdAt: asString(row.created_at),
    nodeId: asNullableString(row.node_id),
  }
}

export function toJoinTokenRow(row: Record<string, unknown>): JoinTokenRow {
  return {
    hash: asString(row.hash),
    createdAt: asString(row.created_at),
    expiresAt: asString(row.expires_at),
    usedAt: asNullableString(row.used_at),
    usedByDevice: asNullableString(row.used_by_device),
  }
}

export function toProjectRow(row: Record<string, unknown>): ProjectRow {
  return {
    deviceId: asString(row.device_id),
    path: asString(row.path),
    addedAt: Number(row.added_at),
  }
}
