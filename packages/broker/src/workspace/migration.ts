import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname as osHostname } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  DEFAULT_PEER_PORT,
  WORKSPACE_DOMAIN_SEP,
  adminAuthVerifierSchema,
  agentConfigSchema,
  tailnetPolicyModelSchema,
  workspaceSnapshotSchema,
  type AdminAuthVerifier,
  type AgentConfig,
  type PeerPresenceData,
  type SignedPeerPresence,
  type TailnetPolicyModel,
  type WebBindMode,
  type WorkspaceSnapshot,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import {
  WORKSPACE_AUTO_UPDATE_KEY,
  WORKSPACE_RELEASE_SOURCE_KEY,
  WORKSPACE_RELEASE_TOKEN_SECRET,
} from '../releases/directReleaseService.js'
import {
  WORKSPACE_TAILNET_POLICY_KEY,
  type WorkspaceTailnetPolicyRecord,
} from '../tailnet/index.js'
import { addTrustKey, readTrustKeys } from '../trust.js'
import { WORKSPACE_AGENT_CONFIG_KEY } from './agentConfigService.js'
import { generateDeviceIdentity, signCanonical, type DeviceIdentity } from './crypto.js'
import { WorkspaceRuntime, workspaceStateDir } from './runtime.js'

const MEMBER_BUNDLE_VERSION = 1

function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, content, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, filePath)
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_')
}

export interface LegacyHubDeviceInfo {
  deviceId: string
  label: string
  hostname: string
  os: string
  arch: string
  version?: string
  tailnetIp?: string
  tailnetName?: string
  peerPort?: number
  autoUpdate: boolean
}

export interface LegacyHubReleaseSource {
  enabled: boolean
  repo: string
  apiBaseUrl: string
  pollIntervalMs: number
  includePrerelease: boolean
  proxyUrl?: string
  token?: string
}

export interface LegacyHubInspection {
  hubRoot: string
  hasAdminToken: boolean
  hasAdminVerifier: boolean
  agentConfigRev: number | null
  secretIds: string[]
  blobHashes: string[]
  tailnetPolicyRevision: number | null
  hasReleaseSource: boolean
  hasReleaseToken: boolean
  trustKeyCount: number
  hasHeadscaleApiKey: boolean
  activeDevices: LegacyHubDeviceInfo[]
  revokedDeviceIds: string[]
}

export interface WorkspaceMemberBundle {
  version: 1
  workspaceId: string
  deviceId: string
  role: 'trusted' | 'untrusted'
  label: string
  identity: DeviceIdentity
  snapshot: WorkspaceSnapshot
  blobs: Record<string, string>
  trustKeys: string[]
  createdAt: string
}

export interface MigrateHubOptions {
  hubRoot: string
  brokerRoot: string
  /** 指定作为 Root 管理员的设备 ID；默认读取 brokerRoot/state/credentials.json 或本机 hostname。 */
  rootDeviceId?: string
  /** Root 设备的显示名称（默认取对应设备记录或 hostname）。 */
  rootLabel?: string
  /** 额外授予 Trusted 管理员角色的设备 ID 列表（其余老设备默认为 untrusted）。 */
  trustedDeviceIds?: readonly string[]
  /** 显式覆盖 Web 管理员口令；省略时自动沿用旧 Hub 的 admin-token 或 admin-auth-verifier.json。 */
  passphrase?: string
  /** 其他老设备的成员迁移包输出目录（默认 `<brokerRoot>/state/workspace/migration-bundles`）。 */
  bundlesDir?: string
  /** Headscale 组网目录（默认 `~/.local/share/starhive-net`），用于解耦 headscale-api-key。 */
  netDir?: string
  /** 若目标 brokerRoot 已存在 Workspace，是否允许覆盖。 */
  force?: boolean
  /** 仅检查并输出迁移计划，不落盘写入。 */
  dryRun?: boolean
  logger?: Logger
  now?: () => number
}

export interface MigratedMemberEntry {
  deviceId: string
  label: string
  role: 'root' | 'trusted' | 'untrusted'
  bundlePath?: string
}

export interface MigrateHubSummary {
  dryRun: boolean
  workspaceId: string
  rootDeviceId: string
  rootLabel: string
  authSource: 'passphrase' | 'admin-token' | 'admin-auth-verifier'
  migratedAgentConfigRev: number | null
  migratedSecretIds: string[]
  migratedBlobCount: number
  migratedTailnetPolicyRevision: number | null
  migratedReleaseSource: boolean
  migratedAutoUpdateDevices: string[]
  migratedTrustKeys: number
  migratedHeadscaleKeyPath: string | null
  tailnetProviderConfigPath: string | null
  recoveryPhraseFile: string
  members: MigratedMemberEntry[]
}

interface ParsedHubData {
  adminToken?: string
  adminVerifier?: AdminAuthVerifier
  agentConfig?: AgentConfig
  secrets: Record<string, string>
  blobs: Map<string, Buffer>
  tailnetPolicy?: WorkspaceTailnetPolicyRecord
  releaseSource?: LegacyHubReleaseSource
  trustKeys: string[]
  headscaleApiKeyPath?: string
  activeDevices: LegacyHubDeviceInfo[]
  revokedDeviceIds: string[]
}

function readJsonSafe(filePath: string): unknown {
  if (!existsSync(filePath)) return undefined
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

function readHubDatabase(dbPath: string): {
  activeDevices: LegacyHubDeviceInfo[]
  revokedDeviceIds: string[]
  tailnetPolicy?: WorkspaceTailnetPolicyRecord
} {
  if (!existsSync(dbPath)) {
    return { activeDevices: [], revokedDeviceIds: [] }
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name?: unknown }>
      )
        .map(r => (typeof r.name === 'string' ? r.name : ''))
        .filter(Boolean),
    )

    const revokedSet = new Set<string>()
    if (tables.has('revoked_devices')) {
      const rows = db
        .prepare('SELECT device_id FROM revoked_devices')
        .all() as Array<{ device_id?: unknown }>
      for (const r of rows) {
        if (typeof r.device_id === 'string' && r.device_id !== '') revokedSet.add(r.device_id)
      }
    }

    const activeDevices: LegacyHubDeviceInfo[] = []
    if (tables.has('devices')) {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(devices)').all() as Array<{ name?: unknown }>).map(c =>
          String(c.name ?? ''),
        ),
      )
      const selectCols = [
        'id',
        'hostname',
        'os',
        'arch',
        cols.has('version') ? 'version' : 'NULL AS version',
        cols.has('display_name') ? 'display_name' : 'NULL AS display_name',
        cols.has('tailnet_ip') ? 'tailnet_ip' : 'NULL AS tailnet_ip',
        cols.has('tailnet_name') ? 'tailnet_name' : 'NULL AS tailnet_name',
        cols.has('peer_port') ? 'peer_port' : 'NULL AS peer_port',
        cols.has('auto_update') ? 'auto_update' : '0 AS auto_update',
      ]
      const rows = db
        .prepare(`SELECT ${selectCols.join(', ')} FROM devices ORDER BY created_at ASC`)
        .all() as Array<Record<string, unknown>>
      for (const row of rows) {
        const deviceId = typeof row.id === 'string' ? row.id : ''
        if (deviceId === '' || revokedSet.has(deviceId)) continue
        const hostname = typeof row.hostname === 'string' && row.hostname !== '' ? row.hostname : deviceId
        const displayName =
          typeof row.display_name === 'string' && row.display_name.trim() !== ''
            ? row.display_name.trim()
            : hostname
        const peerPortRaw = Number(row.peer_port)
        const peerPort =
          Number.isInteger(peerPortRaw) && peerPortRaw > 0 && peerPortRaw <= 65_535
            ? peerPortRaw
            : undefined
        activeDevices.push({
          deviceId,
          label: displayName,
          hostname,
          os: typeof row.os === 'string' && row.os !== '' ? row.os : 'linux',
          arch: typeof row.arch === 'string' && row.arch !== '' ? row.arch : 'x64',
          ...(typeof row.version === 'string' && row.version !== '' ? { version: row.version } : {}),
          ...(typeof row.tailnet_ip === 'string' && row.tailnet_ip !== ''
            ? { tailnetIp: row.tailnet_ip }
            : {}),
          ...(typeof row.tailnet_name === 'string' && row.tailnet_name !== ''
            ? { tailnetName: row.tailnet_name }
            : {}),
          ...(peerPort !== undefined ? { peerPort } : {}),
          autoUpdate: Number(row.auto_update ?? 0) === 1,
        })
      }
    }

    let tailnetPolicy: WorkspaceTailnetPolicyRecord | undefined
    if (tables.has('tailnet_policy_revisions')) {
      const latest = db
        .prepare(
          `SELECT revision, model_json, compiled_sha256, message, created_at
           FROM tailnet_policy_revisions
           ORDER BY revision DESC
           LIMIT 1`,
        )
        .get() as Record<string, unknown> | undefined
      if (latest !== undefined && typeof latest.model_json === 'string') {
        try {
          const parsedModel = tailnetPolicyModelSchema.safeParse(
            JSON.parse(latest.model_json) as unknown,
          )
          if (parsedModel.success) {
            tailnetPolicy = {
              model: parsedModel.data as TailnetPolicyModel,
              revision: Number(latest.revision ?? 1),
              updatedAt:
                typeof latest.created_at === 'string'
                  ? latest.created_at
                  : new Date().toISOString(),
              message:
                typeof latest.message === 'string' && latest.message !== ''
                  ? latest.message
                  : `网络策略 v${Number(latest.revision ?? 1)}`,
              ...(typeof latest.compiled_sha256 === 'string' && latest.compiled_sha256 !== ''
                ? { compiledSha256: latest.compiled_sha256 }
                : {}),
            }
          }
        } catch {
          // 忽略格式异常的历史修订记录。
        }
      }
    }

    return {
      activeDevices,
      revokedDeviceIds: [...revokedSet].sort(),
      ...(tailnetPolicy !== undefined ? { tailnetPolicy } : {}),
    }
  } finally {
    db.close()
  }
}

function loadLegacyHubData(hubRoot: string): ParsedHubData {
  const stateDir = join(hubRoot, 'state')
  const adminTokenPath = join(stateDir, 'admin-token')
  const adminToken = existsSync(adminTokenPath)
    ? readFileSync(adminTokenPath, 'utf8').trim() || undefined
    : undefined

  const verifierRaw = readJsonSafe(join(stateDir, 'admin-auth-verifier.json'))
  const verifierParsed = adminAuthVerifierSchema.safeParse(verifierRaw)
  const adminVerifier = verifierParsed.success ? verifierParsed.data : undefined

  const cfgRaw = readJsonSafe(join(stateDir, 'agent-config.json'))
  const cfgParsed = agentConfigSchema.safeParse(cfgRaw)
  const agentConfig = cfgParsed.success ? cfgParsed.data : undefined

  const secrets: Record<string, string> = {}
  const secretsRaw = readJsonSafe(join(stateDir, 'agent-secrets.json')) as
    | { secrets?: Record<string, { value?: unknown }> }
    | undefined
  if (secretsRaw?.secrets !== undefined && typeof secretsRaw.secrets === 'object') {
    for (const [id, rec] of Object.entries(secretsRaw.secrets)) {
      if (typeof rec?.value === 'string' && rec.value.length > 0) {
        secrets[id] = rec.value
      }
    }
  }

  const blobs = new Map<string, Buffer>()
  const blobDir = join(stateDir, 'agent-blobs')
  if (existsSync(blobDir)) {
    for (const name of readdirSync(blobDir)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue
      blobs.set(name, readFileSync(join(blobDir, name)))
    }
  }

  let releaseSource: LegacyHubReleaseSource | undefined
  const relRaw = readJsonSafe(join(stateDir, 'release-source.json')) as
    | Partial<LegacyHubReleaseSource>
    | undefined
  if (relRaw !== undefined && typeof relRaw.repo === 'string' && relRaw.repo.trim() !== '') {
    releaseSource = {
      enabled: relRaw.enabled !== false,
      repo: relRaw.repo.trim(),
      apiBaseUrl:
        typeof relRaw.apiBaseUrl === 'string' && relRaw.apiBaseUrl.trim() !== ''
          ? relRaw.apiBaseUrl.trim()
          : 'https://api.github.com',
      pollIntervalMs:
        typeof relRaw.pollIntervalMs === 'number' && Number.isFinite(relRaw.pollIntervalMs)
          ? relRaw.pollIntervalMs
          : 15 * 60 * 1000,
      includePrerelease: relRaw.includePrerelease === true,
      ...(typeof relRaw.proxyUrl === 'string' && relRaw.proxyUrl.trim() !== ''
        ? { proxyUrl: relRaw.proxyUrl.trim() }
        : {}),
      ...(typeof relRaw.token === 'string' && relRaw.token.trim() !== ''
        ? { token: relRaw.token.trim() }
        : {}),
    }
  }

  const trustRaw = readJsonSafe(join(stateDir, 'trust.json'))
  const trustKeys: string[] = []
  if (Array.isArray(trustRaw)) {
    for (const entry of trustRaw) {
      if (typeof entry === 'string' && entry.trim() !== '') trustKeys.push(entry)
    }
  } else if (
    typeof trustRaw === 'object' &&
    trustRaw !== null &&
    Array.isArray((trustRaw as { keys?: unknown }).keys)
  ) {
    for (const entry of (trustRaw as { keys: unknown[] }).keys) {
      const pem = (entry as { publicKeyPem?: unknown })?.publicKeyPem
      if (typeof pem === 'string' && pem.trim() !== '') trustKeys.push(pem)
    }
  }

  const hsKeyPath = join(stateDir, 'headscale-api-key')
  const headscaleApiKeyPath = existsSync(hsKeyPath) ? hsKeyPath : undefined

  const dbData = readHubDatabase(join(stateDir, 'gateway.db'))

  return {
    ...(adminToken !== undefined ? { adminToken } : {}),
    ...(adminVerifier !== undefined ? { adminVerifier } : {}),
    ...(agentConfig !== undefined ? { agentConfig } : {}),
    secrets,
    blobs,
    ...(dbData.tailnetPolicy !== undefined ? { tailnetPolicy: dbData.tailnetPolicy } : {}),
    ...(releaseSource !== undefined ? { releaseSource } : {}),
    trustKeys,
    ...(headscaleApiKeyPath !== undefined ? { headscaleApiKeyPath } : {}),
    activeDevices: dbData.activeDevices,
    revokedDeviceIds: dbData.revokedDeviceIds,
  }
}

/** 只读检查旧 Hub 目录中的所有可迁移状态（不打印或暴露任何密钥原文）。 */
export function inspectHubState(hubRoot: string): LegacyHubInspection {
  const data = loadLegacyHubData(hubRoot)
  return {
    hubRoot,
    hasAdminToken: data.adminToken !== undefined,
    hasAdminVerifier: data.adminVerifier !== undefined,
    agentConfigRev: data.agentConfig?.rev ?? null,
    secretIds: Object.keys(data.secrets).sort(),
    blobHashes: [...data.blobs.keys()].sort(),
    tailnetPolicyRevision: data.tailnetPolicy?.revision ?? null,
    hasReleaseSource: data.releaseSource !== undefined,
    hasReleaseToken: data.releaseSource?.token !== undefined,
    trustKeyCount: data.trustKeys.length,
    hasHeadscaleApiKey: data.headscaleApiKeyPath !== undefined,
    activeDevices: data.activeDevices,
    revokedDeviceIds: data.revokedDeviceIds,
  }
}

function readExistingBrokerDeviceId(brokerRoot: string): string | undefined {
  const parsed = readJsonSafe(join(brokerRoot, 'state', 'credentials.json')) as
    | { deviceId?: unknown }
    | undefined
  return typeof parsed?.deviceId === 'string' && parsed.deviceId.trim() !== ''
    ? parsed.deviceId.trim()
    : undefined
}

function detectHeadscaleListenUrl(netDir: string): string {
  const configYaml = join(netDir, 'config.yaml')
  if (!existsSync(configYaml)) return 'http://127.0.0.1:18080'
  try {
    const text = readFileSync(configYaml, 'utf8')
    const match = /^listen_addr:\s*['"]?([^\s'"]+)['"]?/m.exec(text)
    if (match?.[1] !== undefined) {
      const addr = match[1].trim()
      return addr.startsWith('http://') || addr.startsWith('https://') ? addr : `http://${addr}`
    }
  } catch {
    // 回退默认地址。
  }
  return 'http://127.0.0.1:18080'
}

/**
 * 将旧 Starhive Hub 状态无损迁移至 Zero-Hub Root Workspace，并为集群其他已有节点生成自包含成员迁移包。
 * - 全程保留原 `deviceId` 与管理员 Web 登录口令（平滑无缝切换）；
 * - 所有密钥按设备 X25519 + AES-256-GCM 密封写入 NS2，绝不在摘要或日志中回显明文；
 * - 支持 `dryRun: true` 零副作用预演。
 */
export async function migrateHubToZeroHub(options: MigrateHubOptions): Promise<MigrateHubSummary> {
  const data = loadLegacyHubData(options.hubRoot)
  const dryRun = options.dryRun === true
  const netDir = options.netDir ?? join(homedir(), '.local', 'share', 'starhive-net')
  const bundlesDir =
    options.bundlesDir ?? join(workspaceStateDir(options.brokerRoot), 'migration-bundles')
  const recoveryPhraseFile = join(workspaceStateDir(options.brokerRoot), 'recovery-phrase.txt')

  if (!dryRun && !options.force && WorkspaceRuntime.exists(options.brokerRoot)) {
    throw new Error(
      `workspace already exists at ${workspaceStateDir(options.brokerRoot)}; pass force=true to overwrite`,
    )
  }

  let authSource: MigrateHubSummary['authSource']
  if (options.passphrase !== undefined && options.passphrase.trim() !== '') {
    authSource = 'passphrase'
  } else if (data.adminToken !== undefined) {
    authSource = 'admin-token'
  } else if (data.adminVerifier !== undefined) {
    authSource = 'admin-auth-verifier'
  } else {
    throw new Error(
      `cannot find admin-token or admin-auth-verifier.json under ${join(options.hubRoot, 'state')}; pass --passphrase explicitly`,
    )
  }

  const brokerCredDeviceId = readExistingBrokerDeviceId(options.brokerRoot)
  const localHost = osHostname()
  const matchedByCred =
    brokerCredDeviceId !== undefined
      ? data.activeDevices.find(d => d.deviceId === brokerCredDeviceId)
      : undefined
  const matchedByHost = data.activeDevices.find(d => d.hostname === localHost)
  const rootDeviceId =
    options.rootDeviceId ?? matchedByCred?.deviceId ?? matchedByHost?.deviceId ?? brokerCredDeviceId ?? localHost
  const rootDeviceRecord = data.activeDevices.find(d => d.deviceId === rootDeviceId)
  const rootLabel = options.rootLabel ?? rootDeviceRecord?.label ?? localHost

  const trustedSet = new Set(options.trustedDeviceIds ?? [])
  const peerDevices = data.activeDevices.filter(d => d.deviceId !== rootDeviceId)

  const autoUpdateMap: Record<string, boolean> = {}
  const autoUpdateDevices: string[] = []
  for (const dev of data.activeDevices) {
    if (dev.autoUpdate) {
      autoUpdateMap[dev.deviceId] = true
      autoUpdateDevices.push(dev.deviceId)
    }
  }

  const shouldMigrateHeadscale =
    data.headscaleApiKeyPath !== undefined && existsSync(join(netDir, 'config.yaml'))
  const targetHsKeyPath = shouldMigrateHeadscale ? join(netDir, 'headscale-api-key') : null
  const tailnetProviderPath = shouldMigrateHeadscale
    ? join(options.brokerRoot, 'state', 'tailnet-provider.json')
    : null

  if (dryRun) {
    const members: MigratedMemberEntry[] = [
      { deviceId: rootDeviceId, label: rootLabel, role: 'root' },
      ...peerDevices.map(dev => ({
        deviceId: dev.deviceId,
        label: dev.label,
        role: (trustedSet.has(dev.deviceId) ? 'trusted' : 'untrusted') as 'trusted' | 'untrusted',
        bundlePath: join(bundlesDir, `member-bundle-${sanitizeFileSegment(dev.deviceId)}.json`),
      })),
    ]
    return {
      dryRun: true,
      workspaceId: '<preview-generated-on-apply>',
      rootDeviceId,
      rootLabel,
      authSource,
      migratedAgentConfigRev: data.agentConfig?.rev ?? null,
      migratedSecretIds: [
        ...Object.keys(data.secrets),
        ...(data.releaseSource?.token !== undefined ? [WORKSPACE_RELEASE_TOKEN_SECRET] : []),
      ].sort(),
      migratedBlobCount: data.blobs.size,
      migratedTailnetPolicyRevision: data.tailnetPolicy?.revision ?? null,
      migratedReleaseSource: data.releaseSource !== undefined,
      migratedAutoUpdateDevices: autoUpdateDevices.sort(),
      migratedTrustKeys: data.trustKeys.length,
      migratedHeadscaleKeyPath: targetHsKeyPath,
      tailnetProviderConfigPath: tailnetProviderPath,
      recoveryPhraseFile,
      members,
    }
  }

  // 1. 初始化 Root Workspace（保留原有 deviceId 与 Web 登录凭证）
  const { runtime, recoveryPhrase } = WorkspaceRuntime.initRoot({
    root: options.brokerRoot,
    label: rootLabel,
    deviceId: rootDeviceId,
    ...(authSource === 'passphrase'
      ? { webPassphrase: options.passphrase!.trim() }
      : authSource === 'admin-token'
        ? { webPassphrase: data.adminToken! }
        : { webAuthVerifier: data.adminVerifier! }),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  atomicWriteFile(recoveryPhraseFile, `${recoveryPhrase}\n`, 0o600)

  // 2. 迁移 Blobs + AgentConfig + Encrypted Secrets
  const blobBuffers: Buffer[] = []
  for (const buf of data.blobs.values()) {
    runtime.store.blobs.put(buf)
    blobBuffers.push(buf)
  }
  if (data.agentConfig !== undefined) {
    runtime.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, data.agentConfig, blobBuffers)
  }
  const migratedSecretIds: string[] = []
  for (const [secretId, plaintext] of Object.entries(data.secrets)) {
    runtime.store.putSecret(secretId, plaintext)
    migratedSecretIds.push(secretId)
  }

  // 3. 迁移 Tailnet 策略最新修订
  if (data.tailnetPolicy !== undefined) {
    runtime.store.putConfig(WORKSPACE_TAILNET_POLICY_KEY, data.tailnetPolicy)
  }

  // 4. 迁移 GitHub Release 发布源、Token 与设备自动更新开关
  if (data.releaseSource !== undefined) {
    const { token, ...publicSource } = data.releaseSource
    runtime.store.putConfig(WORKSPACE_RELEASE_SOURCE_KEY, publicSource)
    if (token !== undefined) {
      runtime.store.putSecret(WORKSPACE_RELEASE_TOKEN_SECRET, token)
      migratedSecretIds.push(WORKSPACE_RELEASE_TOKEN_SECRET)
    }
  }
  if (autoUpdateDevices.length > 0) {
    runtime.store.putConfig(WORKSPACE_AUTO_UPDATE_KEY, {
      gateway: false,
      devices: autoUpdateMap,
    })
  }

  // 5. 同步发布验签公钥到本机 Broker trust.json
  let migratedTrustKeys = 0
  for (const pem of data.trustKeys) {
    await addTrustKey(options.brokerRoot, pem)
    migratedTrustKeys += 1
  }
  const allTrustKeys = await readTrustKeys(options.brokerRoot)

  // 6. 解耦 Headscale API Key（从 starhive-hub/state 迁至 starhive-net）并写 tailnet-provider.json
  if (shouldMigrateHeadscale && targetHsKeyPath !== null && tailnetProviderPath !== null) {
    if (!existsSync(targetHsKeyPath)) {
      mkdirSync(dirname(targetHsKeyPath), { recursive: true, mode: 0o700 })
      copyFileSync(data.headscaleApiKeyPath!, targetHsKeyPath)
      chmodSync(targetHsKeyPath, 0o600)
    }
    atomicWriteFile(
      tailnetProviderPath,
      `${JSON.stringify(
        {
          kind: 'headscale',
          apiUrl: detectHeadscaleListenUrl(netDir),
          apiKeyFile: targetHsKeyPath,
          user: 'starhive',
        },
        null,
        2,
      )}\n`,
      0o600,
    )
  }

  // 6b. 若旧 Hub 持有受客户端信任的私有 CA 服务端证书（state/tls/{server.key,server.crt,ca.crt}），
  // 同步复制到本机 Broker state/tls/{device.key,device.crt,ca.crt}，使本地 Web 在 Zero-Hub 下保持浏览器零证书告警且兼容所有原监听 IP。
  const hubTlsDir = join(options.hubRoot, 'state', 'tls')
  const hubServerKey = join(hubTlsDir, 'server.key')
  const hubServerCrt = join(hubTlsDir, 'server.crt')
  const hubCaCrt = join(hubTlsDir, 'ca.crt')
  if (existsSync(hubServerKey) && existsSync(hubServerCrt) && existsSync(hubCaCrt)) {
    const brokerTlsDir = join(options.brokerRoot, 'state', 'tls')
    mkdirSync(brokerTlsDir, { recursive: true, mode: 0o700 })
    copyFileSync(hubServerKey, join(brokerTlsDir, 'device.key'))
    chmodSync(join(brokerTlsDir, 'device.key'), 0o600)
    copyFileSync(hubServerCrt, join(brokerTlsDir, 'device.crt'))
    chmodSync(join(brokerTlsDir, 'device.crt'), 0o644)
    copyFileSync(hubCaCrt, join(brokerTlsDir, 'ca.crt'))
    chmodSync(join(brokerTlsDir, 'ca.crt'), 0o644)
  }

  // 7. 为集群其他老设备预签发身份（保留原 deviceId）、自动 Re-wrap Secrets 并落盘成员迁移包
  const pendingBundles: Array<{
    device: LegacyHubDeviceInfo
    deviceId: string
    label: string
    role: 'trusted' | 'untrusted'
    identity: DeviceIdentity
    bundlePath: string
  }> = []
  for (const dev of peerDevices) {
    const role: 'trusted' | 'untrusted' = trustedSet.has(dev.deviceId) ? 'trusted' : 'untrusted'
    const identity = generateDeviceIdentity(dev.deviceId)
    runtime.store.approveDevice({
      deviceId: identity.deviceId,
      signPubKey: identity.sign.pubKey,
      boxPubKey: identity.box.pubKey,
      role,
      label: dev.label,
    })
    pendingBundles.push({
      device: dev,
      deviceId: dev.deviceId,
      label: dev.label,
      role,
      identity,
      bundlePath: join(bundlesDir, `member-bundle-${sanitizeFileSegment(dev.deviceId)}.json`),
    })
  }

  // 7b. 将旧 Hub 数据库已知的各节点 tailnet_ip / peer_port 预签名为初始 NS4 Presence，
  // 确保切换 Zero-Hub 首次冷启动时 Root 与所有成员节点即可直接互拨 :8445 建立 mTLS 互联。
  const nowMs = Math.floor((options.now ?? Date.now)())
  if (rootDeviceRecord?.tailnetIp !== undefined) {
    runtime.store.updateSelfPresence({
      tailnetIp: rootDeviceRecord.tailnetIp,
      ...(rootDeviceRecord.tailnetName !== undefined
        ? { tailnetName: rootDeviceRecord.tailnetName }
        : {}),
      peerPort: rootDeviceRecord.peerPort ?? DEFAULT_PEER_PORT,
      hostname: rootDeviceRecord.hostname,
      os: rootDeviceRecord.os,
      arch: rootDeviceRecord.arch,
      version: rootDeviceRecord.version ?? '0.0.0',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs', 'git'],
    })
  }
  const seededPresences: SignedPeerPresence[] = []
  for (const item of pendingBundles) {
    if (item.device.tailnetIp === undefined) continue
    const presenceData: PeerPresenceData = {
      workspaceId: runtime.workspaceId,
      deviceId: item.deviceId,
      tailnetIp: item.device.tailnetIp,
      ...(item.device.tailnetName !== undefined ? { tailnetName: item.device.tailnetName } : {}),
      peerPort: item.device.peerPort ?? DEFAULT_PEER_PORT,
      hostname: item.device.hostname,
      os: item.device.os,
      arch: item.device.arch,
      version: item.device.version ?? '0.0.0',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs', 'git'],
      hlc: { pt: nowMs, lc: 0, nodeId: item.deviceId },
    }
    seededPresences.push({
      data: presenceData,
      signerDeviceId: item.deviceId,
      signature: signCanonical(
        WORKSPACE_DOMAIN_SEP.presence,
        presenceData,
        item.identity.sign.privKey,
      ),
    })
  }
  if (seededPresences.length > 0) {
    runtime.store.mergeDelta({ ns4: seededPresences })
  }

  // 所有成员批准与初始路由写入完成后再取最终一致快照，确保每个迁移包均包含完整成员表、NS4 初始路由与已封装密钥！
  const finalSnapshot = runtime.store.getSnapshot()
  const blobsBase64: Record<string, string> = {}
  for (const [sha, buf] of data.blobs.entries()) {
    blobsBase64[sha] = buf.toString('base64')
  }
  const createdAt = new Date(nowMs).toISOString()

  const members: MigratedMemberEntry[] = [
    { deviceId: rootDeviceId, label: rootLabel, role: 'root' },
  ]
  for (const item of pendingBundles) {
    const bundle: WorkspaceMemberBundle = {
      version: MEMBER_BUNDLE_VERSION,
      workspaceId: runtime.workspaceId,
      deviceId: item.deviceId,
      role: item.role,
      label: item.label,
      identity: item.identity,
      snapshot: finalSnapshot,
      blobs: blobsBase64,
      trustKeys: allTrustKeys,
      createdAt,
    }
    atomicWriteFile(item.bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, 0o600)
    members.push({
      deviceId: item.deviceId,
      label: item.label,
      role: item.role,
      bundlePath: item.bundlePath,
    })
  }

  return {
    dryRun: false,
    workspaceId: runtime.workspaceId,
    rootDeviceId,
    rootLabel,
    authSource,
    migratedAgentConfigRev: data.agentConfig?.rev ?? null,
    migratedSecretIds: migratedSecretIds.sort(),
    migratedBlobCount: data.blobs.size,
    migratedTailnetPolicyRevision: data.tailnetPolicy?.revision ?? null,
    migratedReleaseSource: data.releaseSource !== undefined,
    migratedAutoUpdateDevices: autoUpdateDevices.sort(),
    migratedTrustKeys,
    migratedHeadscaleKeyPath: targetHsKeyPath,
    tailnetProviderConfigPath: tailnetProviderPath,
    recoveryPhraseFile,
    members,
  }
}

/** 从现有 Root/Trusted 节点为指定设备签发自包含成员迁移包（便于离线/跨平台一键入域）。 */
export async function exportMemberBundleFromRoot(options: {
  brokerRoot: string
  deviceId: string
  label: string
  role: 'trusted' | 'untrusted'
  outPath: string
  now?: () => number
}): Promise<{ workspaceId: string; deviceId: string; role: 'trusted' | 'untrusted'; outPath: string }> {
  const runtime = WorkspaceRuntime.load({ root: options.brokerRoot })
  if (runtime === null) {
    throw new Error(`workspace is not initialized at ${options.brokerRoot}`)
  }
  const identity = generateDeviceIdentity(options.deviceId)
  await runtime.approveDevice({
    deviceId: identity.deviceId,
    signPubKey: identity.sign.pubKey,
    boxPubKey: identity.box.pubKey,
    role: options.role,
    label: options.label,
  })
  const snapshot = runtime.store.getSnapshot()
  const blobsBase64: Record<string, string> = {}
  for (const entry of Object.values(snapshot.ns2)) {
    for (const ref of entry.data.blobRefs ?? []) {
      const buf = runtime.store.blobs.get(ref.sha256)
      if (buf !== undefined) blobsBase64[ref.sha256] = buf.toString('base64')
    }
  }
  const trustKeys = await readTrustKeys(options.brokerRoot)
  const bundle: WorkspaceMemberBundle = {
    version: MEMBER_BUNDLE_VERSION,
    workspaceId: runtime.workspaceId,
    deviceId: identity.deviceId,
    role: options.role,
    label: options.label,
    identity,
    snapshot,
    blobs: blobsBase64,
    trustKeys,
    createdAt: new Date(Math.floor((options.now ?? Date.now)())).toISOString(),
  }
  atomicWriteFile(options.outPath, `${JSON.stringify(bundle, null, 2)}\n`, 0o600)
  return {
    workspaceId: runtime.workspaceId,
    deviceId: identity.deviceId,
    role: options.role,
    outPath: options.outPath,
  }
}

/** 在目标设备导入成员迁移包（写入 Workspace 身份/快照/Blobs 与发布验签公钥，支持可选开启本地 Web）。 */
export async function applyMemberBundle(options: {
  brokerRoot: string
  bundlePath: string
  force?: boolean
  enableWeb?: boolean
  webBind?: WebBindMode
  webPort?: number
  dryRun?: boolean
}): Promise<{
  dryRun: boolean
  workspaceId: string
  deviceId: string
  role: 'trusted' | 'untrusted'
  blobCount: number
  trustKeysAdded: number
}> {
  const raw = readJsonSafe(options.bundlePath) as Partial<WorkspaceMemberBundle> | undefined
  if (
    raw === undefined ||
    raw.version !== MEMBER_BUNDLE_VERSION ||
    typeof raw.workspaceId !== 'string' ||
    typeof raw.deviceId !== 'string' ||
    (raw.role !== 'trusted' && raw.role !== 'untrusted') ||
    raw.identity === undefined ||
    raw.snapshot === undefined
  ) {
    throw new Error(`invalid workspace member bundle: ${options.bundlePath}`)
  }
  const snapshot = workspaceSnapshotSchema.parse(raw.snapshot)
  const blobEntries = Object.entries(raw.blobs ?? {})
  const trustKeys = Array.isArray(raw.trustKeys)
    ? raw.trustKeys.filter((k): k is string => typeof k === 'string' && k.trim() !== '')
    : []

  if (!options.dryRun && !options.force && WorkspaceRuntime.exists(options.brokerRoot)) {
    throw new Error(
      `workspace already exists at ${workspaceStateDir(options.brokerRoot)}; pass --force to overwrite`,
    )
  }

  if (options.dryRun === true) {
    return {
      dryRun: true,
      workspaceId: raw.workspaceId,
      deviceId: raw.deviceId,
      role: raw.role,
      blobCount: blobEntries.length,
      trustKeysAdded: trustKeys.length,
    }
  }

  const runtime = WorkspaceRuntime.importSnapshot({
    root: options.brokerRoot,
    identity: raw.identity,
    snapshot,
  })
  for (const [, b64] of blobEntries) {
    runtime.store.blobs.put(Buffer.from(b64, 'base64'))
  }
  let trustKeysAdded = 0
  for (const pem of trustKeys) {
    const res = await addTrustKey(options.brokerRoot, pem)
    if (res.added) trustKeysAdded += 1
  }
  if (options.enableWeb === true) {
    const nodeCfgPath = join(options.brokerRoot, 'state', 'node-config.json')
    atomicWriteFile(
      nodeCfgPath,
      `${JSON.stringify(
        {
          version: 1,
          web: {
            enabled: true,
            bind: options.webBind ?? 'tailnet',
            port: options.webPort ?? 8443,
          },
        },
        null,
        2,
      )}\n`,
      0o600,
    )
  }
  return {
    dryRun: false,
    workspaceId: runtime.workspaceId,
    deviceId: runtime.deviceId,
    role: raw.role,
    blobCount: blobEntries.length,
    trustKeysAdded,
  }
}
