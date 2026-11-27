import { createHash, randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import {
  buildAgentConfigApplyFrame,
  collectSecretRefs,
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  ENGINE_NAMES,
  MAX_AGENT_BLOB_CHUNK_BYTES,
  MAX_AGENT_SKILL_FILE_BYTES,
  protocolError,
  MANAGED_ENGINES,
  projectEffectiveAgentConfigWithoutModels,
  projectEffectiveAgentConfigWithoutSystemEngines,
  projectEffectiveAgentConfigWithoutV3,
  projectEffectiveAgentConfigWithoutV4,
  resolveAgentConfig,
  syncLegacyModelFromProviders,
  validateAgentConfig,
  type AgentConfig,
  type AgentConfigApplyBody,
  type AgentConfigDeviceStatus,
  type AgentConfigGetResponse,
  type AgentConfigImportApplyRequest,
  type AgentConfigImportScanResponse,
  type AgentConfigImportScope,
  type AgentConfigImportSelection,
  type AgentConfigModelTestResponse,
  type AgentConfigPutRequest,
  type AgentConfigPutResponse,
  type AgentConfigSecretPutResponse,
  type AgentConfigSecretStatus,
  type AgentConfigSkillFileUploadRequest,
  type AgentConfigSkillFileUploadResponse,
  type AgentConfigSyncProviderModelsRequest,
  type AgentConfigSyncProviderModelsResponse,
  type AgentConfigValue,
  type ChatErrorKind,
  type EffectiveAgentConfig,
  type EngineName,
  type EngineUseMap,
  type EngineVersionsCheckResponse,
  type EngineVersionsPutRequest,
  type EngineVersionsPutResponse,
  type EngineVersionTargetMap,
  type ImportKeyValue,
  type ImportMcpServer,
  type ImportScan,
  type ImportSkill,
  type ImportSubagent,
  type ManagedEngine,
  type McpServer,
  type McpTransport,
  type ModelService,
  type Skill,
  type Subagent,
} from '@starhive/protocol'

import type { BrokerHub } from './brokerHub.js'
import type { AgentConfigStore, ImportScanRecord } from './agentConfigStore.js'
import { createEngineRegistry, type EngineRegistryService } from './engineRegistry.js'
import type { Store } from './store.js'
import {
  applySyncedModelsToConfig,
  providerCatalogEmpty,
  syncTargetsFromConfig,
  type ProviderModelsFetcher,
} from './providerModels.js'
import type { UiHub } from './uiHub.js'
import { asProtocolError, type Clock, type Logger } from './types.js'

const SCAN_TTL_MS = 10 * 60 * 1000
const DEFAULT_MODEL_TEST_TIMEOUT_MS = 10_000

export interface AgentConfigServiceDeps {
  store: AgentConfigStore
  deviceStore: Store
  brokerHub: BrokerHub
  /** uiHub 与 brokerHub 互连，用访问器避开构造顺序。 */
  uiHub: () => UiHub | undefined
  clock: Clock
  logger: Logger
  requestTimeoutMs: number
  modelTestTimeoutMs?: number
  engineRegistry?: EngineRegistryService
  fetchProviderModels?: ProviderModelsFetcher
  autoSyncProviderModels?: boolean
  onEngineVersionsUpdated?: (
    engines: readonly EngineName[],
  ) => Array<{ deviceId: string; engine: EngineName; version: string }>
  onConfigChanged?: () => void
}

interface DeliveryRecord {
  deliveryId: string
  rev: number
  gen: number
  /** 本代次投递引用、允许 broker 经 agentConfig.blobGet 拉取的 blob。 */
  blobs: Set<string>
}

export interface DeviceConfigStatus {
  appliedRev?: number
  pendingRev?: number
  error?: { kind: ChatErrorKind; message: string }
}

export type PutResult =
  | { ok: true; rev: number; updatedAt: string }
  | { ok: false; conflict: true; rev: number }

export type ImportApplyResult =
  | { ok: true }
  | { ok: false; conflict: true; rev: number }

/**
 * Agent 配置中心：GET/PUT、密钥、附件、模型连通测试、导入，以及向 broker 下发。
 *
 * 下发语义（README M5）：
 * - 每次配置或密钥变化都生成新的 deliveryId；只有当前 connGen 收到匹配 deliveryId 的
 *   `agentConfig.applied` 才推进 appliedRev。
 * - 有效配置先经 `buildAgentConfigApplyFrame` 量帧；超限记设备错误、不发送。
 * - 密钥只进入 apply 帧的 `secrets`，绝不出现在日志/错误/响应体里。
 */
export class AgentConfigService {
  private readonly deps: AgentConfigServiceDeps
  private readonly deliveries = new Map<string, DeliveryRecord>()
  private readonly status = new Map<string, DeviceConfigStatus>()
  private readonly engineRegistry: EngineRegistryService
  private autoSyncInFlight = false

  constructor(deps: AgentConfigServiceDeps) {
    this.deps = deps
    this.engineRegistry = deps.engineRegistry ?? createEngineRegistry({ clock: deps.clock })
  }

  getConfig(): AgentConfig {
    return this.deps.store.getConfig()
  }

  getSecrets(): Record<string, AgentConfigSecretStatus> {
    const config = this.deps.store.getConfig()
    const ids = new Set<string>(Object.keys(this.deps.store.listSecrets()))
    for (const ref of collectSecretRefs(resolveAgentConfig(config, '__global__'))) ids.add(ref)
    for (const deviceId of Object.keys(config.deviceOverrides)) {
      for (const ref of collectSecretRefs(resolveAgentConfig(config, deviceId))) ids.add(ref)
    }
    const result: Record<string, AgentConfigSecretStatus> = {}
    for (const secretId of [...ids].sort()) {
      result[secretId] = this.deps.store.getSecretStatus(secretId)
    }
    return result
  }

  getDeviceStatuses(): Record<string, AgentConfigDeviceStatus> {
    const result: Record<string, AgentConfigDeviceStatus> = {}
    for (const row of this.deps.deviceStore.listDevices()) {
      const live = this.status.get(row.id)
      const persistedRev =
        row.configRevApplied !== null && row.configRevApplied > 0
          ? row.configRevApplied
          : undefined
      result[row.id] = {
        ...(persistedRev !== undefined ? { appliedRev: persistedRev } : {}),
        ...(live ?? {}),
      }
    }
    return result
  }

  getResponse(): AgentConfigGetResponse {
    return {
      config: this.deps.store.getConfig(),
      secrets: this.getSecrets(),
      devices: this.getDeviceStatuses(),
    }
  }

  put(request: AgentConfigPutRequest): PutResult {
    const current = this.deps.store.getConfig()
    if (request.rev !== current.rev) {
      return { ok: false, conflict: true, rev: current.rev }
    }
    const validation = validateAgentConfig(request.config)
    if (!validation.ok) {
      throw protocolError('BAD_REQUEST', `invalid agent config: ${formatValidation(validation.errors)}`)
    }
    const rev = current.rev + 1
    const updatedAt = new Date(this.deps.clock()).toISOString()
    const normalized =
      request.config.providers !== undefined && request.config.providers.length > 0
        ? syncLegacyModelFromProviders(request.config)
        : request.config
    const config: AgentConfig = { ...normalized, rev, updatedAt }
    this.deps.store.saveConfig(config)
    this.deps.uiHub()?.agentConfigChanged(rev)
    this.deps.onConfigChanged?.()
    this.scheduleDeliverAll()
    this.scheduleAutoSyncMissingModels()
    const response: AgentConfigPutResponse = { rev, updatedAt }
    return { ok: true, ...response }
  }

  async syncProviderModels(
    request: AgentConfigSyncProviderModelsRequest = {},
  ): Promise<AgentConfigSyncProviderModelsResponse> {
    const persist = request.persist !== false
    const config = this.deps.store.getConfig()
    const syncOutcome = await syncTargetsFromConfig({
      config,
      request,
      getSecret: secretId => this.deps.store.getSecret(secretId)?.value,
      timeoutMs: this.modelTestTimeout(),
      ...(this.deps.fetchProviderModels !== undefined
        ? { fetchImpl: this.deps.fetchProviderModels }
        : {}),
    })
    if (syncOutcome.missingProviderError !== undefined) {
      return {
        ...(persist ? { rev: config.rev, updatedAt: config.updatedAt } : {}),
        changed: false,
        results: [syncOutcome.missingProviderError],
      }
    }
    if (!persist) {
      return { changed: false, results: syncOutcome.results }
    }

    const latest = this.deps.store.getConfig()
    const { changed, nextConfig } = applySyncedModelsToConfig(latest, syncOutcome.fetchedById)
    if (!changed) {
      return { rev: latest.rev, updatedAt: latest.updatedAt, changed: false, results: syncOutcome.results }
    }
    const validation = validateAgentConfig(nextConfig)
    if (!validation.ok) {
      throw protocolError('BAD_REQUEST', `invalid agent config: ${formatValidation(validation.errors)}`)
    }
    const rev = latest.rev + 1
    const updatedAt = new Date(this.deps.clock()).toISOString()
    this.deps.store.saveConfig({ ...nextConfig, rev, updatedAt })
    this.deps.uiHub()?.agentConfigChanged(rev)
    this.scheduleDeliverAll()
    return { rev, updatedAt, changed: true, results: syncOutcome.results }
  }

  private scheduleAutoSyncMissingModels(secretIdFilter?: string): void {
    if (
      this.deps.autoSyncProviderModels !== true ||
      this.autoSyncInFlight ||
      !this.deps.store.hasConfig()
    ) {
      return
    }
    const candidates = effectiveProvidersOf(this.deps.store.getConfig()).filter(provider => {
      if (secretIdFilter !== undefined && provider.keySecret.secretId !== secretIdFilter) {
        return false
      }
      if (!/^https?:\/\//i.test(provider.baseUrl)) return false
      if (!providerCatalogEmpty(provider.models)) return false
      return this.deps.store.getSecret(provider.keySecret.secretId) !== undefined
    })
    if (candidates.length === 0) return

    this.autoSyncInFlight = true
    void (async () => {
      for (const provider of candidates) {
        try {
          await this.syncProviderModels({ providerId: provider.id, persist: true })
        } catch (error) {
          this.deps.logger.warn(
            `auto sync models for ${provider.id} failed: ${asProtocolError(error).message}`,
          )
        }
      }
    })().finally(() => {
      this.autoSyncInFlight = false
    })
  }

  checkEngineUpdates(): Promise<EngineVersionsCheckResponse> {
    const config = this.deps.store.getConfig()
    return this.engineRegistry.checkLatestVersions(config.engineVersions)
  }

  async updateEngineVersions(
    request: EngineVersionsPutRequest,
  ): Promise<EngineVersionsPutResponse> {
    const current = this.deps.store.getConfig()
    const nextVersions: EngineVersionTargetMap = { ...(current.engineVersions ?? {}) }
    const changedEngines: EngineName[] = []

    for (const engine of ENGINE_NAMES) {
      const target = request.targets[engine]
      if (target === undefined) continue
      changedEngines.push(engine)
      if (target === null) {
        delete nextVersions[engine]
        continue
      }
      try {
        nextVersions[engine] = await this.engineRegistry.resolveEngineVersionTarget(engine, target)
      } catch (error) {
        throw protocolError('BAD_REQUEST', asProtocolError(error).message)
      }
    }

    const rev = current.rev + 1
    const updatedAt = new Date(this.deps.clock()).toISOString()
    const hasCustom = Object.keys(nextVersions).length > 0
    const nextConfig: AgentConfig = {
      ...current,
      rev,
      updatedAt,
      ...(hasCustom ? { engineVersions: nextVersions } : {}),
    }
    if (!hasCustom) delete nextConfig.engineVersions

    this.deps.store.saveConfig(nextConfig)
    this.deps.uiHub()?.agentConfigChanged(rev)

    const dispatched =
      request.applyOnline !== false && changedEngines.length > 0
        ? (this.deps.onEngineVersionsUpdated?.(changedEngines) ?? [])
        : []
    return {
      rev,
      updatedAt,
      ...(hasCustom ? { engineVersions: nextVersions } : {}),
      dispatched,
    }
  }

  setSecret(secretId: string, value: string): AgentConfigSecretPutResponse {
    const updatedAt = new Date(this.deps.clock()).toISOString()
    this.deps.store.setSecret(secretId, value, updatedAt)
    this.scheduleDeliverAll()
    this.scheduleAutoSyncMissingModels(secretId)
    return { set: true, updatedAt }
  }

  deleteSecret(secretId: string): { set: false } {
    this.deps.store.deleteSecret(secretId)
    this.scheduleDeliverAll()
    return { set: false }
  }

  uploadSkillFile(
    skillId: string,
    request: AgentConfigSkillFileUploadRequest,
  ): AgentConfigSkillFileUploadResponse {
    void skillId
    const data = Buffer.from(request.dataBase64, 'base64')
    if (data.byteLength === 0) {
      throw protocolError('BAD_REQUEST', 'file must not be empty')
    }
    if (data.byteLength > MAX_AGENT_SKILL_FILE_BYTES) {
      throw protocolError('BAD_REQUEST', 'file must not exceed 5 MiB')
    }
    const sha256 = this.deps.store.writeBlob(data)
    return {
      file: {
        path: request.relativePath,
        size: data.byteLength,
        sha256,
        executable: request.executable ?? false,
      },
    }
  }

  async modelTest(request: { deviceId?: string; providerId?: string }): Promise<AgentConfigModelTestResponse> {
    if (request.deviceId !== undefined) {
      const deviceId = request.deviceId
      if (this.deps.deviceStore.getDevice(deviceId) === undefined) {
        throw protocolError('NOT_FOUND', `unknown device ${deviceId}`)
      }
      if (!this.deps.brokerHub.isOnline(deviceId)) {
        throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
      }
      if (!this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v1')) {
        throw protocolError('UNSUPPORTED_BY_DEVICE', `device ${deviceId} did not negotiate agentConfig.v1`)
      }
      const sendProviderId =
        request.providerId !== undefined && this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v3')
          ? request.providerId
          : undefined
      return this.deps.brokerHub.request(
        deviceId,
        'agentConfig.modelTest',
        sendProviderId !== undefined ? { providerId: sendProviderId } : {},
        this.modelTestTimeout(),
      )
    }
    return this.modelTestFromGateway(request.providerId)
  }

  /**
   * 扫描来源设备的只读配置。正文/附件按 blob 引用经 agentConfig.scanBlobGet 分块拉取，
   * 校验 sha256 后存进 `state/agent-blobs/`；scanId 绑定来源设备、10 分钟有效、一次性。
   */
  async importScan(deviceId: string): Promise<AgentConfigImportScanResponse> {
    if (this.deps.deviceStore.getDevice(deviceId) === undefined) {
      throw protocolError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    if (!this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v1')) {
      throw protocolError('UNSUPPORTED_BY_DEVICE', `device ${deviceId} did not negotiate agentConfig.v1`)
    }
    const scan = await this.deps.brokerHub.request(
      deviceId,
      'agentConfig.scan',
      {},
      this.modelTestTimeout(),
    )
    const blobs = new Set<string>()
    for (const sha256 of collectImportScanBlobs(scan)) {
      if (this.deps.store.blobSize(sha256) === undefined) {
        const bytes = await this.fetchScanBlob(deviceId, scan.scanId, sha256)
        this.deps.store.writeBlob(bytes)
      }
      blobs.add(sha256)
    }
    const now = this.deps.clock()
    const record: ImportScanRecord = {
      scanId: scan.scanId,
      deviceId,
      createdAt: now,
      expiresAt: now + SCAN_TTL_MS,
      applied: false,
      blobs,
      scan,
    }
    this.deps.store.putScan(record)
    return scan
  }

  /** 按 M6 规则合并导入选择；validate + 同一套 rev（expectedRev 不匹配返回 409）。 */
  importApply(request: AgentConfigImportApplyRequest): ImportApplyResult {
    const record = this.deps.store.getScan(request.scanId)
    if (record === undefined) {
      throw protocolError('BAD_REQUEST', 'scanId is unknown or expired')
    }
    if (this.deps.clock() > record.expiresAt) {
      this.deps.store.deleteScan(request.scanId)
      throw protocolError('BAD_REQUEST', 'scanId has expired')
    }
    if (record.applied) {
      throw protocolError('BAD_REQUEST', 'scanId has already been applied')
    }
    const deviceId = typeof request.scope === 'string' ? undefined : request.scope.deviceId
    if (deviceId !== undefined && this.deps.deviceStore.getDevice(deviceId) === undefined) {
      throw protocolError('NOT_FOUND', `unknown device ${deviceId}`)
    }

    const current = this.deps.store.getConfig()
    if (request.expectedRev !== current.rev) {
      return { ok: false, conflict: true, rev: current.rev }
    }
    const next = applyImport(current, record.scan, request.selection, request.scope)
    const validation = validateAgentConfig(next)
    if (!validation.ok) {
      throw protocolError('BAD_REQUEST', `invalid agent config: ${formatValidation(validation.errors)}`)
    }
    const rev = current.rev + 1
    const updatedAt = new Date(this.deps.clock()).toISOString()
    this.deps.store.saveConfig({ ...next, rev, updatedAt })
    record.applied = true
    this.deps.uiHub()?.agentConfigChanged(rev)
    this.scheduleDeliverAll()
    return { ok: true }
  }

  /** broker 协商 agentConfig.v1 上线：重发当前配置（无配置文件时不下发）。 */
  onBrokerHello(deviceId: string): void {
    this.deliverDevice(deviceId)
  }

  onBrokerDisconnected(deviceId: string, gen: number): void {
    const delivery = this.deliveries.get(deviceId)
    if (delivery === undefined || delivery.gen !== gen) return
    this.deliveries.delete(deviceId)
    this.setStatus(deviceId, { pendingRev: undefined })
  }

  /** broker 的 agentConfig.applied：只有当前代次、匹配 deliveryId 的成功响应才推进 appliedRev。 */
  onApplied(
    deviceId: string,
    body: { deliveryId: string; rev: number; ok: boolean; error?: { kind: ChatErrorKind; message: string } },
    gen: number,
  ): void {
    const delivery = this.deliveries.get(deviceId)
    if (delivery === undefined || delivery.deliveryId !== body.deliveryId) return
    if (delivery.gen !== gen) return
    this.deliveries.delete(deviceId)
    if (body.ok) {
      this.deps.deviceStore.setConfigRevApplied(deviceId, body.rev)
      this.setStatus(deviceId, { appliedRev: body.rev, pendingRev: undefined, error: undefined })
    } else {
      this.setStatus(deviceId, {
        pendingRev: undefined,
        error: body.error ?? { kind: 'internal', message: '配置应用失败' },
      })
    }
  }

  /** broker 拉取配置引用的 blob；sha256 必须属于该设备当前投递，否则拒绝。 */
  blobGet(
    deviceId: string,
    gen: number,
    body: { sha256: string; offset: number; length: number },
  ): { data: string; eof: boolean; totalSize: number } {
    const delivery = this.deliveries.get(deviceId)
    if (delivery === undefined || delivery.gen !== gen || !delivery.blobs.has(body.sha256)) {
      throw protocolError('NOT_FOUND', 'blob is not referenced by the current delivery')
    }
    const buffer = this.deps.store.readBlob(body.sha256)
    if (buffer === undefined) {
      throw protocolError('NOT_FOUND', `blob ${body.sha256} is missing`)
    }
    const totalSize = buffer.byteLength
    const start = Math.min(body.offset, totalSize)
    const end = Math.min(totalSize, start + body.length)
    const data = start >= totalSize ? '' : buffer.subarray(start, end).toString('base64')
    return { data, eof: end >= totalSize, totalSize }
  }

  private scheduleDeliverAll(): void {
    void this.deliverAll().catch(error => {
      this.deps.logger.warn(`agent config delivery failed: ${asProtocolError(error).message}`)
    })
  }

  private async deliverAll(): Promise<void> {
    if (!this.deps.store.hasConfig()) return
    for (const row of this.deps.deviceStore.listDevices()) {
      await this.deliverDevice(row.id)
    }
  }

  /** 对单台设备解析有效配置并下发；未协商/离线/无配置文件时跳过。 */
  private async deliverDevice(deviceId: string): Promise<void> {
    if (!this.deps.store.hasConfig()) return
    if (!this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v1')) return
    const gen = this.deps.brokerHub.currentGen(deviceId)
    if (gen === undefined) return

    const config = this.deps.store.getConfig()
    const resolved = resolveAgentConfig(config, deviceId)
    // agentConfig.v2：未协商的 broker 投影掉模型目录（不改磁盘，不影响已协商的设备）。
    const withModels = this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v2')
      ? resolved
      : projectEffectiveAgentConfigWithoutModels(resolved)
    // engines.v2（A3/A4）：未协商的 broker 投影掉 systemEngines。
    const withSystem = this.deps.brokerHub.hasEnginesV2(deviceId)
      ? withModels
      : projectEffectiveAgentConfigWithoutSystemEngines(withModels)
    // agentConfig.v3：未协商的 broker 投影掉多 Provider 与 engineAuth（同时避免派发未引用的密钥）。
    const withV3 = this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v3')
      ? withSystem
      : projectEffectiveAgentConfigWithoutV3(withSystem)
    // agentConfig.v4：未协商的 broker 投影掉 builtinSkills 与 instructions.byEngine.agy。
    const effective = this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v4')
      ? withV3
      : projectEffectiveAgentConfigWithoutV4(withV3)
    const secrets: Record<string, string> = {}
    for (const secretId of collectSecretRefs(effective)) {
      const record = this.deps.store.getSecret(secretId)
      if (record !== undefined) secrets[secretId] = record.value
    }
    const deliveryId = randomUUID()
    const body: AgentConfigApplyBody = { deliveryId, config: effective, secrets }
    const built = buildAgentConfigApplyFrame({
      id: deliveryId,
      body,
      blobify: text => {
        const size = Buffer.byteLength(text, 'utf8')
        return { blob: this.deps.store.writeBlob(text), size }
      },
    })
    if (!built.ok) {
      this.setStatus(deviceId, {
        error: { kind: 'internal', message: '配置超过单帧预算，未下发' },
      })
      this.deps.logger.warn(`agent config for ${deviceId} exceeds frame budget; not delivered`)
      return
    }

    const blobs = collectBlobRefs(built.frame.body.config)
    this.deliveries.set(deviceId, { deliveryId, rev: config.rev, gen, blobs })
    this.setStatus(deviceId, { pendingRev: config.rev, error: undefined })
    try {
      await this.deps.brokerHub.request(deviceId, 'agentConfig.apply', built.frame.body)
    } catch (error) {
      const current = this.deliveries.get(deviceId)
      if (current?.deliveryId === deliveryId) this.deliveries.delete(deviceId)
      const protocolErrorValue = asProtocolError(error)
      this.setStatus(deviceId, {
        pendingRev: undefined,
        error: { kind: 'internal', message: `下发失败：${protocolErrorValue.message}` },
      })
      this.deps.logger.warn(`agent config apply failed for ${deviceId}: ${protocolErrorValue.message}`)
    }
  }

  private setStatus(deviceId: string, patch: DeviceConfigStatus): void {
    const next = { ...(this.status.get(deviceId) ?? {}), ...patch }
    // 显式给出的 undefined 表示清除对应字段；未出现的字段保持不变。
    for (const key of ['appliedRev', 'pendingRev', 'error'] as const) {
      if (key in patch && patch[key] === undefined) delete next[key]
    }
    this.status.set(deviceId, next)
    this.deps.uiHub()?.agentConfigDeviceStatus({ deviceId, ...next })
  }

  private async fetchScanBlob(deviceId: string, scanId: string, sha256: string): Promise<Buffer> {
    const chunks: Buffer[] = []
    let offset = 0
    for (;;) {
      const response = await this.deps.brokerHub.request(
        deviceId,
        'agentConfig.scanBlobGet',
        { scanId, sha256, offset, length: MAX_AGENT_BLOB_CHUNK_BYTES },
        this.modelTestTimeout(),
      )
      const chunk = Buffer.from(response.data, 'base64')
      chunks.push(chunk)
      offset += chunk.byteLength
      if (response.eof) break
      if (chunk.byteLength === 0) {
        throw protocolError('INTERNAL', `scan blob ${sha256} returned an empty chunk before eof`)
      }
    }
    const bytes = Buffer.concat(chunks)
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== sha256) {
      throw protocolError('INTERNAL', `scan blob ${sha256} failed sha256 verification`)
    }
    return bytes
  }

  private modelTestTimeout(): number {
    return this.deps.modelTestTimeoutMs ?? DEFAULT_MODEL_TEST_TIMEOUT_MS
  }

  /** 无 deviceId：gateway 自己用配置的 baseUrl + 密钥发一个最小 Anthropic Messages 请求。 */
  private async modelTestFromGateway(providerId?: string): Promise<AgentConfigModelTestResponse> {
    const config = this.deps.store.getConfig()
    const providers = effectiveProvidersOf(config)
    const targetProvider =
      providerId !== undefined
        ? providers.find(item => item.id === providerId)
        : providers[0]
    if (providerId !== undefined && targetProvider === undefined) {
      return { ok: false, kind: 'internal', message: `Provider ${providerId} 未配置` }
    }
    const baseUrl = targetProvider?.baseUrl ?? config.model.baseUrl
    const secretId = targetProvider?.keySecret.secretId ?? config.model.keySecret.secretId
    const secret = this.deps.store.getSecret(secretId)
    if (secret === undefined) {
      return { ok: false, kind: 'auth', message: '模型服务密钥未设置' }
    }
    const authMap = effectiveEngineAuthOf(config)
    const authDefault = MANAGED_ENGINES.map(engine => authMap[engine]).find(
      item =>
        item.mode === 'provider' &&
        (targetProvider === undefined || item.providerId === targetProvider.id) &&
        item.defaultModel !== undefined,
    )?.defaultModel
    const catalogDefault =
      targetProvider?.models?.claude?.[0]?.id ??
      targetProvider?.models?.codex?.[0]?.id ??
      targetProvider?.models?.opencode?.[0]?.id
    const model =
      authDefault ??
      catalogDefault ??
      config.model.defaultModels.claude ??
      config.model.defaultModels.codex ??
      config.model.defaultModels.opencode
    if (model === undefined) {
      return { ok: false, kind: 'internal', message: '模型服务未配置默认模型' }
    }
    const url = `${baseUrl.replace(/\/+$/, '')}/v1/messages`
    const payload = JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }],
    })
    const started = this.deps.clock()
    try {
      const status = await postJsonDirect(
        url,
        {
          'content-type': 'application/json',
          'x-api-key': secret.value,
          authorization: `Bearer ${secret.value}`,
        },
        payload,
        this.modelTestTimeout(),
      )
      const latencyMs = Math.max(0, this.deps.clock() - started)
      if (status >= 200 && status < 300) return { ok: true, latencyMs }
      return {
        ok: false,
        kind: status === 401 || status === 403 ? 'auth' : 'network',
        message: `模型服务返回 HTTP ${status}`,
        latencyMs,
      }
    } catch {
      return { ok: false, kind: 'network', message: '模型服务不可达' }
    }
  }
}

function formatValidation(errors: readonly { path: string; message: string }[]): string {
  return errors.map(error => `${error.path}: ${error.message}`).join('; ')
}

function collectBlobRefs(config: EffectiveAgentConfig): Set<string> {
  const refs = new Set<string>()
  const addText = (value: unknown): void => {
    if (typeof value === 'object' && value !== null && 'blob' in value) {
      const blob = (value as { blob: unknown }).blob
      if (typeof blob === 'string') refs.add(blob)
    }
  }
  addText(config.instructions.text)
  addText(config.instructions.deviceAppend)
  for (const engine of MANAGED_ENGINES) {
    addText(config.instructions.byEngine?.[engine]?.append)
  }
  for (const skill of config.skills) {
    addText(skill.body)
    for (const file of skill.files) refs.add(file.sha256)
  }
  for (const agent of config.agents) addText(agent.prompt)
  addText(config.opencode?.omoSlim?.orchestratorAppend)
  return refs
}

function collectImportScanBlobs(scan: ImportScan): Set<string> {
  const refs = new Set<string>()
  const addText = (value: unknown): void => {
    if (typeof value === 'object' && value !== null && 'blob' in value) {
      const blob = (value as { blob: unknown }).blob
      if (typeof blob === 'string') refs.add(blob)
    }
  }
  if (scan.instructions !== undefined) {
    addText(scan.instructions.text)
    for (const engine of MANAGED_ENGINES) {
      addText(scan.instructions.byEngine?.[engine]?.append)
    }
  }
  for (const skill of scan.skills) {
    addText(skill.body)
    for (const file of skill.files) refs.add(file.sha256)
  }
  for (const agent of scan.agents) addText(agent.prompt)
  return refs
}

// ---------------------------------------------------------------------------
// 导入合并（M6）
// ---------------------------------------------------------------------------

function allEnginesEnabled(): EngineUseMap {
  return {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  }
}

function importSecretId(scopeKey: string, path: string): string {
  const digest = createHash('sha256').update(`${scopeKey}\u0000${path}`).digest('hex')
  return `imp-${digest.slice(0, 16)}`
}

function importValue(
  value: ImportKeyValue['value'],
  scopeKey: string,
  path: string,
): AgentConfigValue {
  if ('literal' in value) return { literal: value.literal }
  return { secret: { secretId: importSecretId(scopeKey, path) } }
}

function importKeyValues(
  values: ImportKeyValue[] | undefined,
  scopeKey: string,
  prefix: string,
): Record<string, AgentConfigValue> | undefined {
  if (values === undefined) return undefined
  const result: Record<string, AgentConfigValue> = {}
  for (const entry of values) {
    result[entry.key] = importValue(entry.value, scopeKey, `${prefix}:${entry.key}`)
  }
  return result
}

function importTransport(
  server: ImportMcpServer,
  scopeKey: string,
): McpTransport {
  const transport = server.transport
  if (transport.type === 'stdio') {
    const env = importKeyValues(transport.env, scopeKey, `${server.id}:env`)
    return {
      type: 'stdio',
      command: transport.command,
      ...(transport.args === undefined ? {} : { args: transport.args }),
      ...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
      ...(env === undefined ? {} : { env }),
    }
  }
  const headers = importKeyValues(transport.headers, scopeKey, `${server.id}:header`)
  return {
    type: transport.type,
    url: transport.url,
    ...(headers === undefined ? {} : { headers }),
  }
}

function toSkill(item: ImportSkill, onlyDevice?: string): Skill {
  return {
    id: item.id,
    name: item.name,
    description: item.description,
    body: item.body,
    files: item.files,
    engines: allEnginesEnabled(),
    ...(onlyDevice === undefined ? {} : { onlyDevice }),
  }
}

function toMcpServer(item: ImportMcpServer, scopeKey: string, onlyDevice?: string): McpServer {
  return {
    id: item.id,
    name: item.name,
    transport: importTransport(item, scopeKey),
    ...(item.startupTimeoutSec === undefined ? {} : { startupTimeoutSec: item.startupTimeoutSec }),
    ...(item.toolTimeoutSec === undefined ? {} : { toolTimeoutSec: item.toolTimeoutSec }),
    engines: allEnginesEnabled(),
    ...(onlyDevice === undefined ? {} : { onlyDevice }),
  }
}

function toSubagent(item: ImportSubagent, onlyDevice?: string): Subagent {
  return {
    id: item.id,
    name: item.name,
    description: item.description,
    prompt: item.prompt,
    ...(item.model === undefined ? {} : { model: item.model }),
    ...(item.modelByEngine === undefined ? {} : { modelByEngine: item.modelByEngine }),
    tools: item.tools,
    engines: allEnginesEnabled(),
    ...(onlyDevice === undefined ? {} : { onlyDevice }),
  }
}

function selectionMap(
  items: readonly { id: string; overwrite?: boolean }[] | undefined,
): Map<string, boolean> {
  const map = new Map<string, boolean>()
  for (const item of items ?? []) map.set(item.id, item.overwrite === true)
  return map
}

function upsertById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  overwrite: Map<string, boolean>,
): T[] {
  const result = [...existing]
  for (const item of incoming) {
    const index = result.findIndex(candidate => candidate.id === item.id)
    if (index === -1) {
      result.push(item)
      continue
    }
    if (overwrite.get(item.id) === true) result[index] = item
  }
  return result
}

function applyImport(
  config: AgentConfig,
  scan: ImportScan,
  selection: AgentConfigImportSelection,
  scope: AgentConfigImportScope,
): AgentConfig {
  const scopeKey = typeof scope === 'string' ? 'global' : scope.deviceId
  const onlyDevice = typeof scope === 'string' ? undefined : scope.deviceId
  const next: AgentConfig = structuredClone(config)
  const overrides =
    onlyDevice === undefined
      ? undefined
      : (next.deviceOverrides[onlyDevice] ??= {})

  if (selection.model === true && scan.model !== undefined) {
    const fields: Partial<ModelService> = {}
    if (scan.model.name !== undefined) fields.name = scan.model.name
    if (scan.model.baseUrl !== undefined) fields.baseUrl = scan.model.baseUrl
    if (scan.model.defaultModels !== undefined) fields.defaultModels = scan.model.defaultModels
    if (scan.model.needsSecret) {
      fields.keySecret = {
        secretId: onlyDevice === undefined ? 'model' : importSecretId(onlyDevice, 'model'),
      }
    }
    if (overrides === undefined) {
      next.model = { ...next.model, ...fields }
    } else {
      overrides.model = { mode: 'custom', fields: { ...(overrides.model?.fields ?? {}), ...fields } }
    }
  }

  if (selection.instructions === true && scan.instructions !== undefined) {
    if (overrides === undefined) {
      next.instructions = scan.instructions
    } else {
      overrides.instructions = {
        mode: 'custom',
        fields: { text: scan.instructions.text, operation: 'replace' },
      }
    }
  }

  if (selection.skills !== undefined) {
    const overwrite = selectionMap(selection.skills)
    const incoming = scan.skills
      .filter(item => overwrite.has(item.id))
      .map(item => toSkill(item, onlyDevice))
    next.skills = upsertById(next.skills, incoming, overwrite)
  }
  if (selection.mcp !== undefined) {
    const overwrite = selectionMap(selection.mcp)
    const incoming = scan.mcp
      .filter(item => overwrite.has(item.id))
      .map(item => toMcpServer(item, scopeKey, onlyDevice))
    next.mcp = upsertById(next.mcp, incoming, overwrite)
  }
  if (selection.agents !== undefined) {
    const overwrite = selectionMap(selection.agents)
    const incoming = scan.agents
      .filter(item => overwrite.has(item.id))
      .map(item => toSubagent(item, onlyDevice))
    next.agents = upsertById(next.agents, incoming, overwrite)
  }

  return next
}

// ---------------------------------------------------------------------------
// 直连 HTTP（不走 https_proxy）：node fetch 以外的显式实现，避免环境代理影响内网/ZT 地址。
// ---------------------------------------------------------------------------

function postJsonDirect(
  url: string,
  headers: Record<string, string>,
  payload: string,
  timeoutMs: number,
): Promise<number> {
  return new Promise<number>((resolveStatus, rejectStatus) => {
    const target = new URL(url)
    const transport = target.protocol === 'https:' ? httpsRequest : httpRequest
    const request = transport(
      target,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(payload) },
      },
      response => {
        // 只关心状态码；读空响应体以释放 socket。
        response.resume()
        resolveStatus(response.statusCode ?? 0)
      },
    )
    request.setTimeout(timeoutMs, () => request.destroy(new Error('model test timed out')))
    request.on('error', rejectStatus)
    request.end(payload)
  })
}
