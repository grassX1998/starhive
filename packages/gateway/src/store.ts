import { DatabaseSync } from 'node:sqlite'

import type {
  EngineInstallPolicy,
  EngineName,
  EngineStatusMap,
  UsageAuthMode,
  UsageLedgerRecord,
} from '@starhive/protocol'

import { AuthAndNetRepo } from './storeRepos/authAndNetRepo.js'
import { DevicesAndProjectsRepo } from './storeRepos/devicesRepo.js'
import { runStoreMigrations } from './storeRepos/migrations.js'
import type {
  DeviceCertUpdate,
  DeviceHelloUpdate,
  DeviceInsert,
  DeviceRow,
  JoinTokenRow,
  NetIssuanceRow,
  ProjectRow,
  RevokedDeviceRow,
  UpdateInsert,
  UpdatePatch,
  UpdateQuery,
  UpdateRow,
} from './storeRepos/types.js'
import {
  TailnetPolicyRepo,
  type TailnetPolicyRevisionRow,
} from './storeRepos/tailnetPolicyRepo.js'
import { UpdatesRepo } from './storeRepos/updatesRepo.js'
import { UsageRepo, type UsageLedgerFilter, type UsageLedgerRow } from './storeRepos/usageRepo.js'

export { effectiveDeviceHostname } from './storeRepos/types.js'
export type {
  DeviceCertUpdate,
  DeviceHelloUpdate,
  DeviceInsert,
  DeviceRow,
  JoinTokenRow,
  NetIssuanceRow,
  ProjectRow,
  RevokedDeviceRow,
  UpdateInsert,
  UpdatePatch,
  UpdateQuery,
  UpdateRow,
} from './storeRepos/types.js'
export type { TailnetPolicyRevisionRow } from './storeRepos/tailnetPolicyRepo.js'
export type { UsageLedgerFilter, UsageLedgerRow } from './storeRepos/usageRepo.js'

/** node:sqlite 状态库。所有方法同步；gateway 单进程内无需额外锁。 */
export class Store {
  private readonly db: DatabaseSync
  private readonly devicesRepo: DevicesAndProjectsRepo
  private readonly authAndNetRepo: AuthAndNetRepo
  private readonly updatesRepo: UpdatesRepo
  private readonly usageRepo: UsageRepo
  private readonly tailnetPolicyRepo: TailnetPolicyRepo

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath)
    this.devicesRepo = new DevicesAndProjectsRepo(this.db)
    this.authAndNetRepo = new AuthAndNetRepo(this.db, this.devicesRepo)
    this.updatesRepo = new UpdatesRepo(this.db)
    this.usageRepo = new UsageRepo(this.db)
    this.tailnetPolicyRepo = new TailnetPolicyRepo(this.db)
  }

  migrate(): void {
    runStoreMigrations(this.db)
  }

  close(): void {
    if (this.db.isOpen) this.db.close()
  }

  insertDevice(device: DeviceInsert): void {
    this.devicesRepo.insertDevice(device)
  }

  getDevice(id: string): DeviceRow | undefined {
    return this.devicesRepo.getDevice(id)
  }

  listDevices(): DeviceRow[] {
    return this.devicesRepo.listDevices()
  }

  updateDeviceHello(id: string, hello: DeviceHelloUpdate): void {
    this.devicesRepo.updateDeviceHello(id, hello)
  }

  updateDeviceCert(id: string, cert: DeviceCertUpdate): void {
    this.devicesRepo.updateDeviceCert(id, cert)
  }

  revokeDevice(id: string, revokedAt: string, reason?: string): void {
    this.devicesRepo.revokeDevice(id, revokedAt, reason)
  }

  isDeviceRevoked(id: string): boolean {
    return this.devicesRepo.isDeviceRevoked(id)
  }

  listRevokedDevices(): RevokedDeviceRow[] {
    return this.devicesRepo.listRevokedDevices()
  }

  setDeviceEngines(id: string, engines: EngineStatusMap | null): void {
    this.devicesRepo.setDeviceEngines(id, engines)
  }

  getEnginePolicy(id: string): EngineInstallPolicy {
    return this.devicesRepo.getEnginePolicy(id)
  }

  setEnginePolicy(id: string, policy: EngineInstallPolicy): void {
    this.devicesRepo.setEnginePolicy(id, policy)
  }

  getDeviceAutoUpdate(id: string): boolean {
    return this.devicesRepo.getDeviceAutoUpdate(id)
  }

  setDeviceAutoUpdate(id: string, enabled: boolean): boolean {
    return this.devicesRepo.setDeviceAutoUpdate(id, enabled)
  }

  setDeviceDisplayName(id: string, displayName: string | null): boolean {
    return this.devicesRepo.setDeviceDisplayName(id, displayName)
  }

  getGatewaySetting(key: string): string | undefined {
    return this.devicesRepo.getGatewaySetting(key)
  }

  setGatewaySetting(key: string, value: string): void {
    this.devicesRepo.setGatewaySetting(key, value)
  }

  deleteDevice(id: string): boolean {
    return this.devicesRepo.deleteDevice(id)
  }

  addProject(deviceId: string, path: string, addedAt: number): ProjectRow {
    return this.devicesRepo.addProject(deviceId, path, addedAt)
  }

  listProjects(): ProjectRow[] {
    return this.devicesRepo.listProjects()
  }

  deleteProject(deviceId: string, path: string): boolean {
    return this.devicesRepo.deleteProject(deviceId, path)
  }

  createNetIssuance(issuance: {
    id: string
    keyId: string
    joinTokenHash: string | null
    tag: string
    createdAt: string
  }): void {
    this.authAndNetRepo.createNetIssuance(issuance)
  }

  getNetIssuance(id: string): NetIssuanceRow | undefined {
    return this.authAndNetRepo.getNetIssuance(id)
  }

  getNetIssuanceByJoinTokenHash(hash: string): NetIssuanceRow | undefined {
    return this.authAndNetRepo.getNetIssuanceByJoinTokenHash(hash)
  }

  listNetIssuances(): NetIssuanceRow[] {
    return this.authAndNetRepo.listNetIssuances()
  }

  setNetIssuanceNodeId(id: string, nodeId: string): void {
    this.authAndNetRepo.setNetIssuanceNodeId(id, nodeId)
  }

  getJoinToken(hash: string): JoinTokenRow | undefined {
    return this.authAndNetRepo.getJoinToken(hash)
  }

  findJoinTokenByDevice(deviceId: string): JoinTokenRow | undefined {
    return this.authAndNetRepo.findJoinTokenByDevice(deviceId)
  }

  touchDevice(id: string, lastSeenAt: string): void {
    this.devicesRepo.touchDevice(id, lastSeenAt)
  }

  setConfigRevApplied(id: string, rev: number): void {
    this.devicesRepo.setConfigRevApplied(id, rev)
  }

  getCounter(name: string): number | undefined {
    return this.authAndNetRepo.getCounter(name)
  }

  setCounter(name: string, value: number): void {
    this.authAndNetRepo.setCounter(name, value)
  }

  createJoinToken(token: { hash: string; createdAt: string; expiresAt: string }): void {
    this.authAndNetRepo.createJoinToken(token)
  }

  isJoinTokenUsable(hash: string, now: string): boolean {
    return this.authAndNetRepo.isJoinTokenUsable(hash, now)
  }

  enrollDevice(args: { tokenHash: string; now: string; device: DeviceInsert }): boolean {
    return this.authAndNetRepo.enrollDevice(args)
  }

  createAdminSession(session: { idHash: string; createdAt: string; expiresAt: string }): void {
    this.authAndNetRepo.createAdminSession(session)
  }

  getAdminSession(idHash: string, now: string): { expiresAt: string } | undefined {
    return this.authAndNetRepo.getAdminSession(idHash, now)
  }

  deleteAdminSession(idHash: string): void {
    this.authAndNetRepo.deleteAdminSession(idHash)
  }

  createUpdate(update: UpdateInsert): void {
    this.updatesRepo.createUpdate(update)
  }

  getUpdate(updateId: string): UpdateRow | undefined {
    return this.updatesRepo.getUpdate(updateId)
  }

  listUpdates(query: UpdateQuery = {}): UpdateRow[] {
    return this.updatesRepo.listUpdates(query)
  }

  findActiveUpdate(target: string): UpdateRow | undefined {
    return this.updatesRepo.findActiveUpdate(target)
  }

  findActiveBrokerUpdate(): UpdateRow | undefined {
    return this.updatesRepo.findActiveBrokerUpdate()
  }

  findActiveGatewayUpdate(): UpdateRow | undefined {
    return this.updatesRepo.findActiveGatewayUpdate()
  }

  findLatestUpdateForVersion(target: string, toVersion: string): UpdateRow | undefined {
    return this.updatesRepo.findLatestUpdateForVersion(target, toVersion)
  }

  updateUpdate(updateId: string, patch: UpdatePatch): void {
    this.updatesRepo.updateUpdate(updateId, patch)
  }

  insertUsageBatch(deviceId: string, records: readonly UsageLedgerRecord[]): number {
    return this.usageRepo.insertBatch(deviceId, records)
  }

  queryUsage(filter: UsageLedgerFilter = {}): UsageLedgerRow[] {
    return this.usageRepo.query(filter)
  }

  queryUsageByRange(args: {
    sinceMs?: number
    deviceId?: string
    engine?: EngineName
    authMode?: UsageAuthMode
  }): UsageLedgerRow[] {
    return this.usageRepo.query(args)
  }

  getLatestTailnetPolicyRevision(): TailnetPolicyRevisionRow | undefined {
    return this.tailnetPolicyRepo.getLatestRevision()
  }

  getTailnetPolicyRevision(revision: number): TailnetPolicyRevisionRow | undefined {
    return this.tailnetPolicyRepo.getRevision(revision)
  }

  listTailnetPolicyRevisions(limit = 50): TailnetPolicyRevisionRow[] {
    return this.tailnetPolicyRepo.listRevisions(limit)
  }

  insertTailnetPolicyRevision(input: {
    modelJson: string
    compiledJson: string
    compiledSha256: string
    message: string
    changesJson: string
    createdAt: string
  }): TailnetPolicyRevisionRow {
    return this.tailnetPolicyRepo.insertRevision(input)
  }

  /**
   * VACUUM INTO 一致性快照（包含 WAL 内容）。目标文件必须不存在；
   * node:sqlite 不允许参数化 VACUUM，路径按 SQL 字符串转义。
   */
  vacuumInto(filePath: string): void {
    this.db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`)
  }
}
