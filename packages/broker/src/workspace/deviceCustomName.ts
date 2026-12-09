import type { WorkspaceDelta } from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceStore } from './store.js'

/** Zero-Hub Workspace NS2 中按设备持久化自定义展示名的配置键前缀。 */
export const DEVICE_CUSTOM_NAME_CONFIG_PREFIX = 'device.customName.'

export function deviceCustomNameConfigKey(deviceId: string): string {
  return `${DEVICE_CUSTOM_NAME_CONFIG_PREFIX}${deviceId}`
}

export function isDeviceCustomNameDelta(delta: WorkspaceDelta): boolean {
  return (
    delta.ns2?.some(entry => entry.data.key.startsWith(DEVICE_CUSTOM_NAME_CONFIG_PREFIX)) ?? false
  )
}

export function readDeviceCustomName(store: WorkspaceStore, deviceId: string): string | undefined {
  const raw = store.getConfigValue<unknown>(deviceCustomNameConfigKey(deviceId))
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function resolveDeviceSystemHostname(
  store: WorkspaceStore,
  deviceId: string,
): string | undefined {
  const snap = store.getSnapshot()
  const member = snap.ns1.members[deviceId]
  if (member === undefined || store.isRevoked(deviceId)) return undefined
  const presenceHostname = snap.ns4[deviceId]?.data.hostname
  return presenceHostname !== undefined && presenceHostname.trim().length > 0
    ? presenceHostname
    : member.data.label
}

export function applyDeviceCustomNameChange(
  store: WorkspaceStore,
  deviceId: string,
  name: string | null,
): { systemHostname: string; customName: string | null; delta: WorkspaceDelta } {
  const systemHostname = resolveDeviceSystemHostname(store, deviceId)
  if (systemHostname === undefined) {
    throw new BrokerRequestError('NOT_FOUND', `未找到目标设备：${deviceId}`)
  }
  const trimmed = name === null ? '' : name.trim()
  const customName = trimmed.length === 0 || trimmed === systemHostname ? null : trimmed
  const key = deviceCustomNameConfigKey(deviceId)
  const { delta } = customName === null ? store.deleteConfig(key) : store.putConfig(key, customName)
  return { systemHostname, customName, delta }
}
