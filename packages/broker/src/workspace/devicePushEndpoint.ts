import {
  devicePushEndpointSchema,
  type DevicePushEndpoint,
  type WorkspaceDelta,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceStore } from './store.js'

/** Zero-Hub Workspace NS2 中按设备持久化推送唤醒端点的配置键前缀（仅域内 mTLS 节点间同步，绝不向前端或日志暴露 token）。 */
export const DEVICE_PUSH_ENDPOINT_CONFIG_PREFIX = 'device.pushEndpoint.'

export function devicePushEndpointConfigKey(deviceId: string): string {
  return `${DEVICE_PUSH_ENDPOINT_CONFIG_PREFIX}${deviceId}`
}

export function isDevicePushEndpointDelta(delta: WorkspaceDelta): boolean {
  return (
    delta.ns2?.some(entry => entry.data.key.startsWith(DEVICE_PUSH_ENDPOINT_CONFIG_PREFIX)) ?? false
  )
}

export function readDevicePushEndpoint(
  store: WorkspaceStore,
  deviceId: string,
): DevicePushEndpoint | undefined {
  if (store.isRevoked(deviceId)) return undefined
  const raw = store.getConfigValue<unknown>(devicePushEndpointConfigKey(deviceId))
  if (raw !== undefined) {
    const parsed = devicePushEndpointSchema.safeParse(raw)
    if (parsed.success) return parsed.data
  }
  const member = store.getSnapshot().ns1.members[deviceId]
  if (member?.data.pushEndpoint !== undefined) {
    const parsed = devicePushEndpointSchema.safeParse(member.data.pushEndpoint)
    if (parsed.success) return parsed.data
  }
  return undefined
}

export interface ActiveDevicePushEndpoint {
  deviceId: string
  endpoint: DevicePushEndpoint
}

/** 列出当前工作区所有活跃（未吊销）且已注册推送端点的设备。 */
export function listActiveDevicePushEndpoints(store: WorkspaceStore): ActiveDevicePushEndpoint[] {
  const snap = store.getSnapshot()
  const result: ActiveDevicePushEndpoint[] = []
  for (const deviceId of Object.keys(snap.ns1.members)) {
    if (store.isRevoked(deviceId)) continue
    const endpoint = readDevicePushEndpoint(store, deviceId)
    if (endpoint !== undefined) {
      result.push({ deviceId, endpoint })
    }
  }
  return result
}

export function applyDevicePushEndpointUpdate(
  store: WorkspaceStore,
  deviceId: string,
  input: { kind: 'fcm'; token: string },
  nowIso: string = new Date().toISOString(),
): { endpoint: DevicePushEndpoint; delta: WorkspaceDelta } {
  if (!store.isMember(deviceId) || store.isRevoked(deviceId)) {
    throw new BrokerRequestError('UNAUTHORIZED', `目标设备不是活跃入域成员：${deviceId}`)
  }
  const endpoint: DevicePushEndpoint = devicePushEndpointSchema.parse({
    kind: input.kind,
    token: input.token,
    updatedAt: nowIso,
  })
  const { delta } = store.putConfig(devicePushEndpointConfigKey(deviceId), endpoint)
  return { endpoint, delta }
}

export function applyDevicePushEndpointDelete(
  store: WorkspaceStore,
  deviceId: string,
): { delta: WorkspaceDelta } {
  const { delta } = store.deleteConfig(devicePushEndpointConfigKey(deviceId))
  return { delta }
}
