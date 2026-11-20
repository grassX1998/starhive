import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  atomicWriteFile,
  currentLink,
  getCurrentRef,
  prepareSwitch,
  readLastResult,
  releasePath,
  releasesDir,
  stateDir,
  switchCurrent,
  writeTxn,
  type UpdateTxn,
} from '@starhive/launcher/txn'
import {
  extractTarGzStrict,
  fingerprintPublicKey,
  ReleaseError,
  verifyArtifact,
  verifyManifest,
} from '@starhive/release'
import {
  ANY_PLATFORM,
  artifactKindOfName,
  artifactManifestSchema,
  DEFAULT_ARTIFACT_PLATFORM,
  isArtifactPlatform,
  normalizePlatform,
  platformMatches,
  PROTOCOL_VERSION,
  type ArtifactInfo,
  type ArtifactKind,
  type ArtifactManifest,
  type ArtifactPlatform,
  type DevicePlatform,
  type ErrorCode,
  type UpdateAvailable,
  type UpdateReceipt,
  type UpdateRecord,
  type UpdateStatus,
} from '@starhive/protocol'

import type { BrokerHub } from './brokerHub.js'
import type { Store, UpdateRow } from './store.js'
import { nowIso, type Clock, type Logger } from './types.js'

export const DEFAULT_UPDATE_TIMEOUTS = {
  /** broker 离线超过该时长仍未对账 → unknown。 */
  offlineUnknownMs: 10 * 60 * 1000,
  /** `--selfcheck` 子进程超时。 */
  selfCheckTimeoutMs: 30_000,
  /** 自升级后轮询事务结果（等待 launcher 写 committed）。 */
  gatewayConfirmPollMs: 100,
  gatewayConfirmTimeoutMs: 60_000,
  /** 自升级快照保留份数。 */
  snapshotKeep: 3,
} as const

export interface UpdateTimeouts {
  offlineUnknownMs: number
  selfCheckTimeoutMs: number
  gatewayConfirmPollMs: number
  gatewayConfirmTimeoutMs: number
  snapshotKeep: number
}

export interface TrustedKey {
  publicKeyPem: string
  fingerprint: string
  addedAt: string
}

/** 安装脚本代验数据：生成脚本时现场验签 manifest 得到的版本与 tgz 摘要。 */
export interface VerifiedInstallPin {
  version: string
  sha256: string
}

interface TrustFile {
  keys: TrustedKey[]
}

/** 制品仓库接受 gateway/broker/runtime/launcher 四类安装制品。 */
export const HUB_ARTIFACT_KINDS = ['gateway', 'broker', 'runtime', 'launcher'] as const

export type HubArtifactKind = (typeof HUB_ARTIFACT_KINDS)[number]

export interface StoredArtifact extends ArtifactManifest {
  kind: HubArtifactKind
  signerFingerprint: string
  uploadedAt: string
  sizeBytes: number
  /** 旧布局：`<root>/state/artifacts/<name>-<version>`；非 linux-x64：`<root>/state/artifacts/platforms/<platform>/<name>-<version>`。 */
  dir: string
  tgzPath: string
  manifestPath: string
  signaturePath: string
}

export class ReleasesError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ReleasesError'
    this.code = code
  }
}

/** 对外 DTO（不含本地路径）。 */
export function artifactInfo(artifact: StoredArtifact): ArtifactInfo {
  const kind: ArtifactKind = artifact.kind
  return {
    name: artifact.name,
    kind,
    version: artifact.version,
    protocol: artifact.protocol,
    sha256: artifact.sha256,
    signerFingerprint: artifact.signerFingerprint,
    uploadedAt: artifact.uploadedAt,
    sizeBytes: artifact.sizeBytes,
    platform: artifact.platform,
  }
}

function trustPath(root: string): string {
  return join(stateDir(root), 'trust.json')
}

function artifactsDir(root: string): string {
  return join(stateDir(root), 'artifacts')
}

/**
 * 非 linux-x64 制品的存储根。旧版 gateway 只扫描 `state/artifacts` 的直接子目录并读取
 * 其中的 meta.json，因此回退到 N-1 时看不到这个目录下的制品。
 */
function platformArtifactsDir(root: string): string {
  return join(artifactsDir(root), 'platforms')
}

function platformDirName(platform: string): string {
  return platform
}

/** manifest.name 归一化为制品 kind；runtime/launcher 也作为签名制品管理。 */
export function artifactKindOf(name: string): HubArtifactKind | undefined {
  return artifactKindOfName(name)
}

/** 新制品按 manifest.platform 落盘：linux-x64 保持旧布局，其余进旧 gateway 扫描不到的子目录。 */
function artifactDirFor(root: string, manifest: ArtifactManifest): string {
  const name = `${safeDirectoryName(manifest.name)}-${manifest.version}`
  if (manifest.platform === DEFAULT_ARTIFACT_PLATFORM) return join(artifactsDir(root), name)
  return join(platformArtifactsDir(root), platformDirName(manifest.platform), name)
}

/** 平台标识会拼进目录名，只接受受控取值。 */
export function assertSafePlatform(platform: string): asserts platform is ArtifactPlatform {
  if (!isArtifactPlatform(platform)) {
    throw new ReleasesError(
      'BAD_REQUEST',
      `unsupported artifact platform: ${JSON.stringify(platform)}`,
    )
  }
}

/** gateway 自升级只看 hub 自身平台。 */
export function hostArtifactPlatform(): DevicePlatform {
  return normalizePlatform(process.platform, process.arch) ?? DEFAULT_ARTIFACT_PLATFORM
}

/** launcher 是纯 JS，制品可为 any；其他制品种类不允许 any。 */
function artifactMatches(
  kind: HubArtifactKind,
  artifactPlatform: string,
  devicePlatform: string | undefined,
): boolean {
  return platformMatches(artifactPlatform, devicePlatform, { allowAny: kind === 'launcher' })
}

function safeDirectoryName(name: string): string {
  return name.replace(/^@/, '').replace(/[/\\]/g, '-')
}

/** 版本号会拼进目录名，必须是单个安全路径段。 */
export function assertSafeVersion(version: string): void {
  if (
    version === '' ||
    version === '.' ||
    version === '..' ||
    /[/\\\0]/.test(version) ||
    version.length > 128
  ) {
    throw new ReleasesError('BAD_REQUEST', `unsafe artifact version: ${JSON.stringify(version)}`)
  }
}

export function readTrustedKeys(root: string): TrustedKey[] {
  let raw: string
  try {
    raw = readFileSync(trustPath(root), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const keys = (parsed as Partial<TrustFile>).keys
  if (!Array.isArray(keys)) return []
  return keys.filter(
    (key): key is TrustedKey =>
      typeof key === 'object' &&
      key !== null &&
      typeof (key as TrustedKey).publicKeyPem === 'string' &&
      typeof (key as TrustedKey).fingerprint === 'string',
  )
}

/** 安装受信公钥（幂等）。仅接受 ed25519 公钥 PEM。 */
export function addTrustedKey(root: string, publicKeyPem: string): TrustedKey {
  const fingerprint = fingerprintPublicKey(publicKeyPem)
  const existing = readTrustedKeys(root)
  const found = existing.find(key => key.fingerprint === fingerprint)
  if (found !== undefined) return found
  const key: TrustedKey = {
    publicKeyPem,
    fingerprint,
    addedAt: new Date().toISOString(),
  }
  const next: TrustFile = { keys: [...existing, key] }
  mkdirSync(stateDir(root), { recursive: true, mode: 0o700 })
  atomicWriteFile(trustPath(root), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return key
}

/** 当前 gateway 版本：优先构建注入，否则读 `<root>/current/manifest.json`，最后退到包版本。 */
export function readCurrentVersion(root: string): string {
  const injected = process.env.STARHIVE_GATEWAY_VERSION
  if (injected !== undefined && injected.length > 0) return injected
  try {
    const manifest = artifactManifestSchema.safeParse(
      JSON.parse(readFileSync(join(currentLink(root), 'manifest.json'), 'utf8')) as unknown,
    )
    if (manifest.success) return manifest.data.version
  } catch {
    // 没有 current/manifest.json 时退回包版本。
  }
  try {
    // src 与 lib 都位于 packages/gateway/ 下一层；发布制品内找不到时退回占位版本。
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.length > 0) return parsed.version
  } catch {
    // 裸进程以外（发布制品）由 current/manifest.json 提供版本。
  }
  return '0.0.0'
}

function readArtifactMeta(dir: string): StoredArtifact | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as unknown
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const meta = parsed as Record<string, unknown>
  const manifest = artifactManifestSchema.safeParse(meta.manifest)
  if (!manifest.success) return undefined
  const kind = artifactKindOf(manifest.data.name)
  if (kind === undefined) return undefined
  return {
    ...manifest.data,
    kind,
    signerFingerprint: String(meta.signerFingerprint ?? ''),
    uploadedAt: String(meta.uploadedAt ?? ''),
    sizeBytes: Number(meta.sizeBytes ?? 0),
    dir,
    tgzPath: join(dir, 'artifact.tgz'),
    manifestPath: join(dir, 'manifest.json'),
    signaturePath: join(dir, 'manifest.sig'),
  }
}

/**
 * 安装脚本代验用只读查询：读取磁盘上的原始 manifest.json + manifest.sig 现场验签，
 * 不信任可变的 meta.json。只有当验签通过的 manifest 与制品元数据完全一致时才返回
 * 钉扎值，避免 meta 被改后把设备引到另一份制品。
 */
export function verifiedArtifactPin(
  artifact: StoredArtifact,
  trustedKeys: readonly string[],
): VerifiedInstallPin | undefined {
  let manifestBytes: Buffer
  let signature: string
  try {
    manifestBytes = readFileSync(artifact.manifestPath)
    signature = readFileSync(artifact.signaturePath, 'utf8')
  } catch {
    return undefined
  }
  const verified = verifyManifest(manifestBytes, signature, trustedKeys)
  if (!verified.ok) return undefined
  const manifest = verified.manifest
  if (
    manifest.name !== artifact.name ||
    manifest.version !== artifact.version ||
    manifest.platform !== artifact.platform ||
    manifest.sha256 !== artifact.sha256
  ) {
    return undefined
  }
  return { version: manifest.version, sha256: manifest.sha256 }
}

function toUpdateRecord(row: UpdateRow): UpdateRecord {  const record: UpdateRecord = {
    updateId: row.updateId,
    target: row.target,
    from: row.from,
    to: row.to,
    status: row.status,
    createdAt: row.createdAt,
  }
  if (row.finishedAt !== null) record.finishedAt = row.finishedAt
  if (row.detail !== null) record.detail = row.detail
  return record
}

function terminalStatusForPhase(phase: string): UpdateStatus {
  switch (phase) {
    case 'committed':
      return 'succeeded'
    case 'rolled_back':
      return 'rolled_back'
    case 'halted':
      return 'halted'
    default:
      return 'failed'
  }
}

function statusForReceipt(receipt: UpdateReceipt): UpdateStatus {
  switch (receipt.result) {
    case 'succeeded':
      return 'succeeded'
    case 'rolled_back':
      return 'rolled_back'
    case 'halted':
      return 'halted'
    case 'unknown':
      return 'unknown'
  }
}

/** broker 升级扣动后离线的未知态定时器。 */
interface UnknownTimer {
  timer: NodeJS.Timeout
  deviceId: string
}

export interface ReleasesDeps {
  root: string
  store: Store
  brokerHub: BrokerHub
  clock: Clock
  logger: Logger
  getGatewayVersion: () => string
  onUpdateStatus: (update: UpdateRecord) => void
  timeouts?: Partial<UpdateTimeouts>
}

/**
 * 制品仓库 + 升级编排（architecture.md §3）。
 *
 * - 制品：`state/artifacts/<name>-<version>/{artifact.tgz,manifest.json,manifest.sig,meta.json}`。
 * - 更新记录：updates 表；同一 target 至多一个进行中，gateway 自升级与任一 broker 升级互斥。
 * - gateway 自升级在本进程内完成验签/解压/prepare/快照/selfcheck/切链，然后 exit(75)。
 * - broker 升级只发 `broker.update`，靠 update.progress/failed 与 hello.update 对账。
 */
export class ReleasesHub {
  private readonly deps: ReleasesDeps
  private readonly timeouts: UpdateTimeouts
  private maintenance = false
  private closing = false
  private ready = false
  private pendingTxnUpdateId: string | undefined
  private confirmPollTimer: NodeJS.Timeout | undefined
  private confirmDeadline = 0
  private readonly unknownTimers = new Map<string, UnknownTimer>()

  constructor(deps: ReleasesDeps) {
    this.deps = deps
    this.timeouts = { ...DEFAULT_UPDATE_TIMEOUTS, ...(deps.timeouts ?? {}) }
  }

  /** 读上一次自升级事务结果，回填 updates 行（新版本启动时调用）。 */
  reconcileStartup(): void {
    let txn: UpdateTxn | null
    try {
      txn = readLastResult(this.deps.root)
    } catch (error) {
      this.deps.logger.warn(`cannot read update transaction: ${String(error)}`)
      return
    }
    this.reconcileTxn(txn, 'startup')
  }

  /** 监听完成且 ready 已上报后调用；launcher 会在 ready 后写 committed。 */
  markReady(): void {
    this.ready = true
    if (this.pendingTxnUpdateId !== undefined) this.scheduleConfirmPoll()
  }

  isMaintenance(): boolean {
    return this.maintenance
  }

  close(): void {
    this.closing = true
    if (this.confirmPollTimer !== undefined) clearTimeout(this.confirmPollTimer)
    this.confirmPollTimer = undefined
    for (const entry of this.unknownTimers.values()) clearTimeout(entry.timer)
    this.unknownTimers.clear()
  }

  // -------------------------------------------------------------------------
  // artifacts
  // -------------------------------------------------------------------------

  private readArtifactsFrom(dir: string): StoredArtifact[] {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const artifacts: StoredArtifact[] = []
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const meta = readArtifactMeta(join(dir, entry))
      if (meta !== undefined) artifacts.push(meta)
    }
    return artifacts
  }

  /** 旧布局 + 平台子目录两处合并；按 kind+version+platform 区分。 */
  listArtifacts(): StoredArtifact[] {
    const artifacts = this.readArtifactsFrom(artifactsDir(this.deps.root))
    let platforms: string[]
    try {
      platforms = readdirSync(platformArtifactsDir(this.deps.root))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') platforms = []
      else throw error
    }
    for (const platform of platforms) {
      if (platform.startsWith('.')) continue
      artifacts.push(
        ...this.readArtifactsFrom(join(platformArtifactsDir(this.deps.root), platform)),
      )
    }
    return artifacts.sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt))
  }

  getArtifact(
    kind: HubArtifactKind,
    version: string,
    platform: string | undefined,
  ): StoredArtifact | undefined {
    return this.listArtifacts().find(
      artifact =>
        artifact.kind === kind &&
        artifact.version === version &&
        artifactMatches(kind, artifact.platform, platform),
    )
  }

  /** 某类制品中最近上传的一个（安装脚本下载最新 runtime/launcher/broker 用）。 */
  latestArtifact(kind: HubArtifactKind, platform: string | undefined): StoredArtifact | undefined {
    const artifacts = this.listArtifacts().filter(
      artifact => artifact.kind === kind && artifactMatches(kind, artifact.platform, platform),
    )
    return artifacts.at(-1)
  }

  /**
   * install.sh 的代验数据：取该平台的最新制品，现场验签其原始 manifest。
   * 验签失败或 manifest 与 meta 不一致时返回 undefined（脚本不会给该平台写钉扎值）。
   */
  installPin(kind: HubArtifactKind, platform: DevicePlatform): VerifiedInstallPin | undefined {
    const artifact = this.latestArtifact(kind, platform)
    if (artifact === undefined) return undefined
    const trusted = readTrustedKeys(this.deps.root).map(key => key.publicKeyPem)
    if (trusted.length === 0) return undefined
    return verifiedArtifactPin(artifact, trusted)
  }

  /**
   * 服务端判定的可用更新（architecture.md §6 / README）：
   * - 制品平台适用于该设备（launcher 可匹配 any）；
   * - 协议区间包含当前 `PROTOCOL_VERSION`；
   * - 版本号不同于当前运行版本；
   * - 上传时间严格晚于当前版本对应制品（当前版本不在仓库中视为最早）；
   * - 满足条件的制品中取最近上传的一个；没有则 undefined。
   */
  getUpdateAvailable(
    kind: ArtifactKind,
    currentVersion: string,
    platform: string | undefined,
  ): UpdateAvailable | undefined {
    const artifacts = this.listArtifacts().filter(
      artifact => artifact.kind === kind && artifactMatches(kind, artifact.platform, platform),
    )
    const current = artifacts.find(artifact => artifact.version === currentVersion)
    const baselineUploadedAt = current?.uploadedAt
    let candidate: StoredArtifact | undefined
    for (const artifact of artifacts) {
      if (artifact.version === currentVersion) continue
      if (PROTOCOL_VERSION < artifact.protocol.min || PROTOCOL_VERSION > artifact.protocol.max) {
        continue
      }
      // 当前版本不在仓库中：没有上传时间下界，任何兼容版本都算候选。
      if (baselineUploadedAt !== undefined && artifact.uploadedAt <= baselineUploadedAt) continue
      if (candidate === undefined || artifact.uploadedAt > candidate.uploadedAt) {
        candidate = artifact
      }
    }
    return candidate === undefined ? undefined : { version: candidate.version }
  }

  async uploadArtifact(input: {
    tgz: Uint8Array
    manifestBytes: Uint8Array
    signature: string
  }): Promise<StoredArtifact> {
    const trustedKeys = readTrustedKeys(this.deps.root)
    const staging = join(artifactsDir(this.deps.root), `.upload-${randomUUID()}`)
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    const tgzPath = join(staging, 'artifact.tgz')
    try {
      await writeFile(tgzPath, input.tgz, { mode: 0o600 })
      const verified = await verifyArtifact({
        tgzPath,
        manifestBytes: input.manifestBytes,
        sig: input.signature,
        trustedKeys: trustedKeys.map(key => key.publicKeyPem),
      })
      if (!verified.ok) {
        throw new ReleasesError(
          'BAD_REQUEST',
          `${verified.error.code}: ${verified.error.message}`,
        )
      }
      const manifest = verified.manifest
      const kind = artifactKindOf(manifest.name)
      if (kind === undefined) {
        throw new ReleasesError(
          'BAD_REQUEST',
          `artifact name ${manifest.name} is not gateway, broker, runtime or launcher`,
        )
      }
      assertSafeVersion(manifest.version)
      assertSafePlatform(manifest.platform)
      if (manifest.platform === ANY_PLATFORM && kind !== 'launcher') {
        throw new ReleasesError(
          'BAD_REQUEST',
          `only launcher artifacts may use platform ${ANY_PLATFORM}; ${kind} must name a device platform`,
        )
      }

      // 严格解包验证：拒绝 symlink/绝对路径/`..`/设备文件；不留半成品。
      const verifyDir = join(staging, 'extract')
      try {
        await extractTarGzStrict({ archive: tgzPath, destDir: verifyDir })
      } catch (error) {
        if (error instanceof ReleaseError) {
          throw new ReleasesError('BAD_REQUEST', `${error.code}: ${error.message}`)
        }
        throw error
      }
      await rm(verifyDir, { recursive: true, force: true })

      const dir = artifactDirFor(this.deps.root, manifest)
      const existing = readArtifactMeta(dir)
      if (existing !== undefined) {
        if (existing.sha256 !== manifest.sha256) {
          throw new ReleasesError(
            'CONFLICT',
            `artifact ${manifest.name}@${manifest.version} (${manifest.platform}) already exists with a different sha256`,
          )
        }
        await rm(staging, { recursive: true, force: true })
        return existing
      }
      if (existsSync(dir)) {
        throw new ReleasesError('CONFLICT', `artifact directory already exists: ${dir}`)
      }

      const sizeBytes = input.tgz.byteLength
      await writeFile(join(staging, 'manifest.json'), input.manifestBytes, { mode: 0o600 })
      await writeFile(join(staging, 'manifest.sig'), `${input.signature.trim()}\n`, { mode: 0o600 })
      const meta = {
        manifest,
        signerFingerprint: verified.signer.fingerprint,
        uploadedAt: nowIso(this.deps.clock),
        sizeBytes,
      }
      await writeFile(join(staging, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 })
      const targetDir = dirname(dir)
      await mkdir(targetDir, { recursive: true })
      try {
        await rename(staging, dir)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new ReleasesError('CONFLICT', `artifact directory already exists: ${dir}`)
        }
        throw error
      }
      const stored = readArtifactMeta(dir)
      if (stored === undefined) {
        throw new ReleasesError('INTERNAL', `stored artifact metadata is unreadable: ${dir}`)
      }
      return stored
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  // -------------------------------------------------------------------------
  // updates
  // -------------------------------------------------------------------------

  getUpdate(updateId: string): UpdateRecord | undefined {
    const row = this.deps.store.getUpdate(updateId)
    return row === undefined ? undefined : toUpdateRecord(row)
  }

  listUpdates(query: { target?: string; status?: UpdateStatus; limit?: number } = {}): UpdateRecord[] {
    return this.deps.store.listUpdates(query).map(toUpdateRecord)
  }

  /**
   * POST /api/updates：同 target 重复点击返回已有 updateId；gateway 自升级与任一
   * broker 升级互斥（409）。gateway 目标在后台执行，本方法立即返回记录。
   */
  async requestUpdate(target: string, version: string): Promise<UpdateRecord> {
    if (this.maintenance) {
      throw new ReleasesError('SERVICE_UNAVAILABLE', 'gateway is updating')
    }
    if (target === 'gateway') return this.requestGatewayUpdate(version)
    return this.requestBrokerUpdate(target, version)
  }

  private requestGatewayUpdate(version: string): UpdateRecord {
    const existing = this.deps.store.findActiveUpdate('gateway')
    if (existing !== undefined) {
      if (existing.to === version) return toUpdateRecord(existing)
      throw new ReleasesError(
        'CONFLICT',
        `gateway update ${existing.updateId} to ${existing.to} is still in progress`,
      )
    }
    const brokerUpdate = this.deps.store.findActiveBrokerUpdate()
    if (brokerUpdate !== undefined) {
      throw new ReleasesError(
        'CONFLICT',
        `broker update ${brokerUpdate.updateId} on ${brokerUpdate.target} is in progress`,
      )
    }
    const artifact = this.requireUpgradeArtifact('gateway', version, hostArtifactPlatform())
    const from = this.deps.getGatewayVersion()
    const updateId = randomUUID()
    this.deps.store.createUpdate({
      updateId,
      target: 'gateway',
      from,
      to: version,
      status: 'pending',
      createdAt: nowIso(this.deps.clock),
      phase: 'prepared',
    })
    const record = this.emit(updateId)
    void this.runGatewayUpgrade(updateId, artifact).catch(error => {
      this.deps.logger.error(`gateway update ${updateId} failed: ${String(error)}`)
      this.failUpdate(updateId, 'failed', error instanceof Error ? error.message : String(error))
      this.maintenance = false
    })
    return record
  }

  private async requestBrokerUpdate(deviceId: string, version: string): Promise<UpdateRecord> {
    const device = this.deps.store.getDevice(deviceId)
    if (device === undefined) {
      throw new ReleasesError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    const existing = this.deps.store.findActiveUpdate(deviceId)
    if (existing !== undefined) {
      if (existing.to === version) return toUpdateRecord(existing)
      throw new ReleasesError(
        'CONFLICT',
        `device ${deviceId} already has update ${existing.updateId} to ${existing.to}`,
      )
    }
    const gatewayUpdate = this.deps.store.findActiveGatewayUpdate()
    if (gatewayUpdate !== undefined) {
      throw new ReleasesError(
        'CONFLICT',
        `gateway update ${gatewayUpdate.updateId} is in progress`,
      )
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw new ReleasesError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    const platform = normalizePlatform(device.os, device.arch)
    const artifact = this.requireUpgradeArtifact('broker', version, platform)
    const updateId = randomUUID()
    this.deps.store.createUpdate({
      updateId,
      target: deviceId,
      from: device.version,
      to: version,
      status: 'pending',
      createdAt: nowIso(this.deps.clock),
      phase: 'prepared',
    })
    this.emit(updateId)
    try {
      await this.deps.brokerHub.request(deviceId, 'broker.update', { updateId, version })
    } catch (error) {
      this.failUpdate(updateId, 'failed', `broker.update failed: ${String(error)}`)
      throw error
    }
    if (this.deps.store.getUpdate(updateId)?.status === 'pending') {
      this.deps.store.updateUpdate(updateId, { status: 'running', phase: 'prepared' })
    }
    this.clearUnknownTimer(updateId)
    this.emit(updateId)
    this.deps.logger.info(
      `broker update ${updateId} started on ${deviceId}: ${device.version} -> ${artifact.version}`,
    )
    return this.getUpdate(updateId) as UpdateRecord
  }

  private requireUpgradeArtifact(
    kind: ArtifactKind,
    version: string,
    platform: string | undefined,
  ): StoredArtifact {
    const all = this.listArtifacts().filter(
      artifact => artifact.kind === kind && artifact.version === version,
    )
    if (all.length === 0) {
      throw new ReleasesError('NOT_FOUND', `artifact ${kind}@${version} is not available`)
    }
    const artifact = all.find(item => artifactMatches(kind, item.platform, platform))
    if (artifact === undefined) {
      const platforms = [...new Set(all.map(item => item.platform))].sort().join(', ')
      throw new ReleasesError(
        'CONFLICT',
        `artifact ${kind}@${version} is not available for platform ${platform ?? 'unknown'}; available: ${platforms}`,
      )
    }
    if (PROTOCOL_VERSION < artifact.protocol.min || PROTOCOL_VERSION > artifact.protocol.max) {
      throw new ReleasesError(
        'CONFLICT',
        `artifact ${kind}@${version} supports protocol [${artifact.protocol.min}, ${artifact.protocol.max}], gateway protocol is ${PROTOCOL_VERSION}`,
      )
    }
    return artifact
  }

  /** broker 事件：update.progress */
  onUpdateProgress(deviceId: string, body: { updateId: string; phase: string; detail?: string }): void {
    if (this.maintenance) return
    const row = this.deps.store.getUpdate(body.updateId)
    if (row === undefined || row.target !== deviceId) return
    if (row.status === 'succeeded' || row.status === 'rolled_back' || row.status === 'halted') return
    this.clearUnknownTimer(body.updateId)
    this.deps.store.updateUpdate(body.updateId, {
      status: 'running',
      phase: body.phase,
      detail: body.detail ?? body.phase,
    })
    this.emit(body.updateId)
  }

  /** broker 事件：update.failed（phase 可能已是 rolled_back/halted）。 */
  onUpdateFailed(deviceId: string, body: { updateId: string; phase: string; detail?: string }): void {
    if (this.maintenance) return
    const row = this.deps.store.getUpdate(body.updateId)
    if (row === undefined || row.target !== deviceId) return
    this.failUpdate(body.updateId, terminalStatusForPhase(body.phase), body.detail ?? body.phase)
  }

  /** broker 重连（hello 已接受）：即使没有 update 回执，也取消该设备的 unknown 超时。 */
  onBrokerConnected(deviceId: string): void {
    for (const [updateId, entry] of [...this.unknownTimers]) {
      if (entry.deviceId !== deviceId) continue
      this.clearUnknownTimer(updateId)
    }
  }

  /** broker 重连 hello 携带 update 回执：对账（含 unknown 的补记）。 */
  reconcileBrokerReceipt(deviceId: string, receipt: UpdateReceipt | undefined): void {
    if (receipt === undefined || this.maintenance) return
    const row = this.deps.store.getUpdate(receipt.updateId)
    if (row === undefined || row.target !== deviceId) return
    this.clearUnknownTimer(receipt.updateId)
    const status = statusForReceipt(receipt)
    if (row.status === status) return
    // 同 updateId 以最后一次 hello 回执为准：新版本可能先报 succeeded（launcher 尚未确认），
    // 候选在 ready 前崩溃回滚后，旧版本会用同一 updateId 再报 rolled_back/halted。
    const detail =
      row.detail === null
        ? `hello.update ${receipt.result} (was ${row.status})`
        : `${row.detail}; hello.update ${receipt.result} (was ${row.status})`
    this.deps.store.updateUpdate(receipt.updateId, {
      status,
      phase: receipt.phase,
      detail,
      finishedAt: nowIso(this.deps.clock),
    })
    this.emit(receipt.updateId)
  }

  /** broker 断线：进行中的升级超过 offlineUnknownMs 仍未对账则记 unknown。 */
  onBrokerDisconnected(deviceId: string): void {
    if (this.maintenance) return
    for (const row of this.deps.store.listUpdates({ target: deviceId, limit: 500 })) {
      if (row.status !== 'pending' && row.status !== 'running') continue
      this.scheduleUnknown(deviceId, row.updateId)
    }
  }

  // -------------------------------------------------------------------------
  // gateway self-upgrade
  // -------------------------------------------------------------------------

  private async runGatewayUpgrade(updateId: string, artifact: StoredArtifact): Promise<void> {
    const root = this.deps.root
    const version = artifact.version
    assertSafeVersion(version)
    const toRef = `releases/${version}`
    const targetDir = releasePath(root, toRef)
    const fromRef = getCurrentRef(root)
    if (fromRef === null) {
      throw new ReleasesError('CONFLICT', 'gateway is not running under the launcher (current missing)')
    }

    this.deps.store.updateUpdate(updateId, { status: 'running', phase: 'prepared' })
    this.emit(updateId)

    await mkdir(releasesDir(root), { recursive: true })
    await this.materializeRelease(targetDir, toRef, artifact)

    prepareSwitch({
      root,
      from: fromRef,
      to: toRef,
      txnId: updateId,
      meta: { updateId, version, kind: 'gateway' },
    })

    // 维护态：写类 API 503，broker 帧不再落库，直到本进程退出。
    this.maintenance = true
    this.deps.store.updateUpdate(updateId, { phase: 'preparing' })
    this.emit(updateId)

    const prepared = readLastResult(root)
    try {
      const snapshot = join(stateDir(root), `db.pre-${updateId}.sqlite`)
      rmSync(snapshot, { force: true })
      this.deps.store.vacuumInto(snapshot)
      this.pruneSnapshots(snapshot)

      const selfCheckDb = join(stateDir(root), `db.selfcheck-${updateId}.sqlite`)
      copyFileSync(snapshot, selfCheckDb)
      this.deps.store.updateUpdate(updateId, { phase: 'confirming' })
      this.emit(updateId)
      try {
        await this.runSelfCheck(join(targetDir, 'main.mjs'), selfCheckDb)
      } finally {
        rmSync(selfCheckDb, { force: true })
        rmSync(`${selfCheckDb}-wal`, { force: true })
        rmSync(`${selfCheckDb}-shm`, { force: true })
      }
    } catch (error) {
      // 未切链：把 prepared 事务收尾为 rolled_back，避免 launcher 下次启动时误做回滚。
      if (prepared !== null) {
        writeTxn(root, {
          ...prepared,
          phase: 'rolled_back',
          reason: `selfcheck_failed: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
      throw error
    }

    this.deps.store.updateUpdate(updateId, { phase: 'switching' })
    this.emit(updateId)
    switchCurrent({
      root,
      from: fromRef,
      to: toRef,
      txnId: updateId,
      meta: { updateId, version, kind: 'gateway' },
    })
    this.deps.logger.info(`gateway switched to ${toRef}; exiting 75 for launcher`)
    process.exit(75)
  }

  /**
   * 把 gateway 制品解压到 `<root>/releases/<version>`。
   *
   * install-hub 会先把同版本制品解压到 releases/<version>，再交给 launcher；
   * 因此目录已存在时若内容与制品一致（manifest.json 与已验签制品的原始 manifest
   * 逐字节相同，且 main.mjs 存在），视为已安装并继续，避免一键更新因目录已存在
   * 而失败。内容不一致时仍然拒绝。解压顺序保持「先解压、最后写 manifest.json」，
   * 所以缺 manifest 的目录一定是未完成的解压，不会被误当成已安装。
   */
  private async materializeRelease(
    targetDir: string,
    toRef: string,
    artifact: StoredArtifact,
  ): Promise<void> {
    const manifestBytes = await readFile(artifact.manifestPath)
    if (existsSync(targetDir)) {
      let existingManifest: Buffer
      try {
        existingManifest = await readFile(join(targetDir, 'manifest.json'))
      } catch {
        throw new ReleasesError(
          'CONFLICT',
          `release directory already exists without a readable manifest.json: ${toRef}`,
        )
      }
      if (!existingManifest.equals(manifestBytes) || !existsSync(join(targetDir, 'main.mjs'))) {
        throw new ReleasesError(
          'CONFLICT',
          `release directory already exists with different contents: ${toRef}`,
        )
      }
      this.deps.logger.info(
        `release ${toRef} already matches ${artifact.name}@${artifact.version}; reusing it`,
      )
      return
    }
    await extractTarGzStrict({ archive: artifact.tgzPath, destDir: targetDir })
    await writeFile(join(targetDir, 'manifest.json'), manifestBytes, { mode: 0o600 })
  }

  private runSelfCheck(entry: string, dbPath: string): Promise<void> {
    return new Promise((resolveCheck, rejectCheck) => {
      const child = spawn(process.execPath, [entry, '--selfcheck', '--db', dbPath], {
        cwd: this.deps.root,
        env: { ...process.env, STARHIVE_ROOT: this.deps.root },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr?.on('data', chunk => {
        stderr += String(chunk)
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        rejectCheck(
          new ReleasesError(
            'TIMEOUT',
            `selfcheck timed out after ${this.timeouts.selfCheckTimeoutMs}ms`,
          ),
        )
      }, this.timeouts.selfCheckTimeoutMs)
      timer.unref()
      child.on('error', error => {
        clearTimeout(timer)
        rejectCheck(new ReleasesError('INTERNAL', `selfcheck failed to start: ${String(error)}`))
      })
      child.on('exit', code => {
        clearTimeout(timer)
        if (code === 0) {
          resolveCheck()
          return
        }
        rejectCheck(
          new ReleasesError(
            'BAD_REQUEST',
            `selfcheck exited with ${String(code)}${stderr === '' ? '' : `: ${stderr.trim()}`}`,
          ),
        )
      })
    })
  }

  private pruneSnapshots(keepPath: string): void {
    const dir = stateDir(this.deps.root)
    let names: string[]
    try {
      names = readdirSync(dir).filter(
        name => name.startsWith('db.pre-') && name.endsWith('.sqlite'),
      )
    } catch {
      return
    }
    const files = names
      .map(name => join(dir, name))
      .map(path => ({ path, mtime: statSync(path).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    const keep = new Set(files.slice(0, Math.max(1, this.timeouts.snapshotKeep)).map(file => file.path))
    keep.add(keepPath)
    for (const file of files) {
      if (keep.has(file.path)) continue
      rmSync(file.path, { force: true })
    }
  }

  // -------------------------------------------------------------------------
  // transaction reconciliation
  // -------------------------------------------------------------------------

  private reconcileTxn(txn: UpdateTxn | null, reason: string): void {
    if (txn === null) return
    const updateId = typeof txn.meta?.updateId === 'string' ? txn.meta.updateId : undefined
    if (updateId === undefined) return
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) return

    if (txn.phase === 'committed') {
      this.applyTxnResult(updateId, 'succeeded', `gateway ${reason}: committed`)
      return
    }
    if (txn.phase === 'rolled_back') {
      this.applyTxnResult(updateId, 'rolled_back', `gateway ${reason}: rolled_back`)
      return
    }
    if (txn.phase === 'halted') {
      this.applyTxnResult(updateId, 'halted', `gateway ${reason}: halted`)
      return
    }
    // prepared/switched/confirming：候选版本已交给 launcher，等待 committed。
    this.pendingTxnUpdateId = updateId
    this.confirmDeadline = this.deps.clock() + this.timeouts.gatewayConfirmTimeoutMs
    if (this.ready) this.scheduleConfirmPoll()
  }

  private applyTxnResult(updateId: string, status: UpdateStatus, detail: string): void {
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) return
    if (
      row.status === 'succeeded' ||
      row.status === 'failed' ||
      row.status === 'rolled_back' ||
      row.status === 'halted'
    ) {
      return
    }
    this.deps.store.updateUpdate(updateId, {
      status,
      detail,
      finishedAt: nowIso(this.deps.clock),
    })
    this.emit(updateId)
  }

  private scheduleConfirmPoll(): void {
    if (this.closing || this.pendingTxnUpdateId === undefined) return
    if (this.confirmPollTimer !== undefined) return
    this.confirmPollTimer = setTimeout(() => {
      this.confirmPollTimer = undefined
      if (this.closing || this.pendingTxnUpdateId === undefined) return
      let txn: UpdateTxn | null
      try {
        txn = readLastResult(this.deps.root)
      } catch (error) {
        this.deps.logger.warn(`cannot read update transaction while confirming: ${String(error)}`)
        return
      }
      this.pendingTxnUpdateId = undefined
      this.reconcileTxn(txn, 'confirm')
      if (
        this.pendingTxnUpdateId !== undefined &&
        this.deps.clock() < this.confirmDeadline
      ) {
        this.scheduleConfirmPoll()
      }
    }, Math.max(10, this.timeouts.gatewayConfirmPollMs))
    this.confirmPollTimer.unref()
  }

  private scheduleUnknown(deviceId: string, updateId: string): void {
    if (this.closing || this.unknownTimers.has(updateId)) return
    const timer = setTimeout(() => {
      this.unknownTimers.delete(updateId)
      const row = this.deps.store.getUpdate(updateId)
      if (row === undefined || (row.status !== 'pending' && row.status !== 'running')) return
      this.deps.store.updateUpdate(updateId, {
        status: 'unknown',
        detail: 'broker offline; awaiting hello.update reconciliation',
        finishedAt: nowIso(this.deps.clock),
      })
      this.emit(updateId)
    }, Math.max(10, this.timeouts.offlineUnknownMs))
    timer.unref()
    this.unknownTimers.set(updateId, { timer, deviceId })
  }

  private clearUnknownTimer(updateId: string): void {
    const entry = this.unknownTimers.get(updateId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    this.unknownTimers.delete(updateId)
  }

  private failUpdate(updateId: string, status: UpdateStatus, detail: string): void {
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) return
    this.deps.store.updateUpdate(updateId, {
      status,
      detail,
      finishedAt: nowIso(this.deps.clock),
    })
    this.emit(updateId)
  }

  private emit(updateId: string): UpdateRecord {
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) throw new Error(`unknown update ${updateId}`)
    const record = toUpdateRecord(row)
    this.deps.onUpdateStatus(record)
    return record
  }
}
