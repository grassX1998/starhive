import type { DatabaseSync } from 'node:sqlite'

import type { EngineInstallPolicy, EngineStatusMap } from '@starhive/protocol'

import {
  asEnginePolicy,
  serializeCaps,
  serializeEngines,
  toDeviceRow,
  toProjectRow,
  toRevokedDeviceRow,
  type DeviceCertUpdate,
  type DeviceHelloUpdate,
  type DeviceInsert,
  type DeviceRow,
  type ProjectRow,
  type RevokedDeviceRow,
} from './types.js'

export class DevicesAndProjectsRepo {
  constructor(private readonly db: DatabaseSync) {}

  insertDevice(device: DeviceInsert): void {
    this.db
      .prepare(
        `INSERT INTO devices
          (id, hostname, secret_hash, created_at, last_seen_at, version, os, arch, config_rev_applied, home, tools, caps)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        device.id,
        device.hostname,
        device.secretHash,
        device.createdAt,
        device.lastSeenAt,
        device.version,
        device.os,
        device.arch,
        device.configRevApplied,
        device.home ?? null,
        device.tools === undefined || device.tools === null ? null : JSON.stringify(device.tools),
        serializeCaps(device.caps),
      )
  }

  getDevice(id: string): DeviceRow | undefined {
    const row = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id)
    return row === undefined ? undefined : toDeviceRow(row)
  }

  listDevices(): DeviceRow[] {
    return this.db.prepare('SELECT * FROM devices ORDER BY created_at ASC').all().map(toDeviceRow)
  }

  updateDeviceHello(id: string, hello: DeviceHelloUpdate): void {
    this.db
      .prepare(
        `UPDATE devices
            SET hostname = ?, version = ?, os = ?, arch = ?, last_seen_at = ?,
                home = COALESCE(?, home),
                tools = COALESCE(?, tools),
                caps = ?,
                engines = ?,
                tailnet_ip = COALESCE(?, tailnet_ip),
                tailnet_name = COALESCE(?, tailnet_name),
                peer_port = COALESCE(?, peer_port),
                web_enabled = COALESCE(?, web_enabled),
                web_bind = COALESCE(?, web_bind),
                web_port = COALESCE(?, web_port)
          WHERE id = ?`,
      )
      .run(
        hello.hostname,
        hello.version,
        hello.os,
        hello.arch,
        hello.lastSeenAt,
        hello.home ?? null,
        hello.tools === undefined || hello.tools === null ? null : JSON.stringify(hello.tools),
        serializeCaps(hello.caps),
        serializeEngines(hello.engines),
        hello.tailnetIp ?? null,
        hello.tailnetName ?? null,
        hello.peerPort ?? null,
        hello.webEnabled === undefined ? null : hello.webEnabled ? 1 : 0,
        hello.webBind ?? null,
        hello.webPort ?? null,
        id,
      )
  }

  updateDeviceCert(id: string, cert: DeviceCertUpdate): void {
    this.db
      .prepare(
        `UPDATE devices
            SET cert_serial = ?,
                cert_expires_at = ?,
                tailnet_ip = COALESCE(?, tailnet_ip),
                tailnet_name = COALESCE(?, tailnet_name),
                peer_port = COALESCE(?, peer_port),
                web_enabled = COALESCE(?, web_enabled),
                web_bind = COALESCE(?, web_bind),
                web_port = COALESCE(?, web_port)
          WHERE id = ?`,
      )
      .run(
        cert.serial,
        cert.expiresAt,
        cert.tailnetIp ?? null,
        cert.tailnetName ?? null,
        cert.peerPort ?? null,
        cert.webEnabled === undefined ? null : cert.webEnabled ? 1 : 0,
        cert.webBind ?? null,
        cert.webPort ?? null,
        id,
      )
  }

  revokeDevice(id: string, revokedAt: string, reason?: string): void {
    this.db
      .prepare(
        `INSERT INTO revoked_devices (device_id, revoked_at, reason) VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET revoked_at = excluded.revoked_at, reason = excluded.reason`,
      )
      .run(id, revokedAt, reason ?? null)
  }

  isDeviceRevoked(id: string): boolean {
    const row = this.db.prepare('SELECT device_id FROM revoked_devices WHERE device_id = ?').get(id)
    return row !== undefined
  }

  listRevokedDevices(): RevokedDeviceRow[] {
    return this.db
      .prepare('SELECT device_id, revoked_at, reason FROM revoked_devices ORDER BY revoked_at ASC')
      .all()
      .map(toRevokedDeviceRow)
  }

  setDeviceEngines(id: string, engines: EngineStatusMap | null): void {
    this.db
      .prepare('UPDATE devices SET engines = ? WHERE id = ?')
      .run(serializeEngines(engines), id)
  }

  getEnginePolicy(id: string): EngineInstallPolicy {
    const row = this.db.prepare('SELECT engine_policy FROM devices WHERE id = ?').get(id)
    return asEnginePolicy(row?.engine_policy) ?? 'auto'
  }

  setEnginePolicy(id: string, policy: EngineInstallPolicy): void {
    this.db.prepare('UPDATE devices SET engine_policy = ? WHERE id = ?').run(policy, id)
  }

  getDeviceAutoUpdate(id: string): boolean {
    const row = this.db.prepare('SELECT auto_update FROM devices WHERE id = ?').get(id)
    return Number(row?.auto_update ?? 0) === 1
  }

  setDeviceAutoUpdate(id: string, enabled: boolean): boolean {
    const result = this.db
      .prepare('UPDATE devices SET auto_update = ? WHERE id = ?')
      .run(enabled ? 1 : 0, id)
    return Number(result.changes) > 0
  }

  setDeviceDisplayName(id: string, displayName: string | null): boolean {
    const result = this.db
      .prepare('UPDATE devices SET display_name = ? WHERE id = ?')
      .run(displayName, id)
    return Number(result.changes) > 0
  }

  getGatewaySetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM gateway_settings WHERE key = ?').get(key)
    return typeof row?.value === 'string' ? row.value : undefined
  }

  setGatewaySetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO gateway_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value)
  }

  deleteDevice(id: string): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM projects WHERE device_id = ?').run(id)
      const result = this.db.prepare('DELETE FROM devices WHERE id = ?').run(id)
      this.db.exec('COMMIT')
      return Number(result.changes) > 0
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 保留原始错误。
      }
      throw error
    }
  }

  touchDevice(id: string, lastSeenAt: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(lastSeenAt, id)
  }

  setConfigRevApplied(id: string, rev: number): void {
    this.db.prepare('UPDATE devices SET config_rev_applied = ? WHERE id = ?').run(rev, id)
  }

  addProject(deviceId: string, path: string, addedAt: number): ProjectRow {
    this.db
      .prepare(
        `INSERT INTO projects (device_id, path, added_at) VALUES (?, ?, ?)
         ON CONFLICT(device_id, path) DO NOTHING`,
      )
      .run(deviceId, path, addedAt)
    const row = this.db
      .prepare('SELECT * FROM projects WHERE device_id = ? AND path = ?')
      .get(deviceId, path)
    if (row === undefined) {
      throw new Error(`project insert did not persist: ${deviceId}:${path}`)
    }
    return toProjectRow(row)
  }

  listProjects(): ProjectRow[] {
    return this.db
      .prepare('SELECT * FROM projects ORDER BY added_at ASC, device_id ASC, path ASC')
      .all()
      .map(toProjectRow)
  }

  deleteProject(deviceId: string, path: string): boolean {
    const result = this.db
      .prepare('DELETE FROM projects WHERE device_id = ? AND path = ?')
      .run(deviceId, path)
    return Number(result.changes) > 0
  }
}
