import type { ChatSubscribeResponse } from './chat.js'
import { projectDeviceToolsWithoutSystemEngines, type DeviceSummary } from './common.js'
import {
  isSystemEngine,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
  type EngineStatusMap,
} from './engines.js'
import type { ResumeResponse } from './uiBodies.js'

export type LegacyDeviceSummary = Omit<DeviceSummary, 'engines'>

export interface LegacyResumedChat {
  deviceId: string
  chatId: string
}

export type LegacyResumeResponse = Omit<ResumeResponse, 'devices' | 'chats'> & {
  devices: LegacyDeviceSummary[]
  chats?: LegacyResumedChat[]
}

export interface LegacyDeviceStatusBody {
  device: LegacyDeviceSummary
}

/** 去掉 DeviceSummary 上 Phase C 新增的 engines 字段，并剥离 engines.v2 的 tools.agy 与 mesh.v1 字段。 */
export function projectLegacyDeviceSummary(device: DeviceSummary): LegacyDeviceSummary {
  const {
    engines: _engines,
    peerPort: _peerPort,
    webEnabled: _webEnabled,
    webBind: _webBind,
    webPort: _webPort,
    linkMode: _linkMode,
    ...legacy
  } = device
  if (legacy.tools?.agy !== undefined) {
    return { ...legacy, tools: projectDeviceToolsWithoutSystemEngines(legacy.tools) }
  }
  return legacy
}

/** 把 resume 响应投影成旧 Web 认识的形状：devices 去 engines，chats 只剩 deviceId/chatId。 */
export function projectLegacyResumeResponse(response: ResumeResponse): LegacyResumeResponse {
  const { devices, chats, ...rest } = response
  return {
    ...rest,
    devices: devices.map(projectLegacyDeviceSummary),
    ...(chats === undefined
      ? {}
      : { chats: chats.map(chat => ({ deviceId: chat.deviceId, chatId: chat.chatId })) }),
  }
}

/** 未协商的 UI 连接收到的 chat.subscribe 回执仍是旧的空对象。 */
export function projectLegacyChatSubscribeResponse(
  _response?: ChatSubscribeResponse,
): Record<string, never> {
  return {}
}

export function projectLegacyDeviceStatusBody(body: {
  device: DeviceSummary
}): LegacyDeviceStatusBody {
  return { device: projectLegacyDeviceSummary(body.device) }
}

/**
 * 未协商（未带 `?features=` 或未含 chat.v2）的 /ws/ui 连接统一走此投影：
 * 新事件直接丢弃（返回 null/undefined），已知新字段剥离。
 * 调用方遇到 null/undefined 不得发送该帧。
 */
export function projectLegacyUiEventBody(op: string, body: unknown): unknown | null | undefined {
  // 未协商 chat.v2 的连接不建立 v2 聊天订阅，也不接收 chat.event（含定向回放帧）。
  if (op === 'chat.event') return null
  if (op === 'chats.changed' || op === 'engines.status') return undefined
  if (op === 'agentConfig.changed' || op === 'agentConfig.deviceStatus') return undefined
  if (op === 'task.setupProgress' || op === 'task.remoteStatus') return undefined
  if (op === 'hostAgent.event') return undefined
  if (op === 'device.status') {
    return projectLegacyDeviceStatusBody(body as { device: DeviceSummary })
  }
  return body
}

// ---------------------------------------------------------------------------
// 系统引擎投影（A4，engines.v2 轴；独立于上面的 chat.v2/engines.v1 旧形状投影）
// ---------------------------------------------------------------------------

/** 未协商 engines.v2 的 Web：设备摘要的 engines 与 tools 去掉系统引擎键。 */
export function projectDeviceSummaryWithoutSystemEngines(device: DeviceSummary): DeviceSummary {
  const engines =
    device.engines === undefined
      ? undefined
      : projectEngineStatusMapWithoutSystemEngines(device.engines)
  const tools =
    device.tools === undefined
      ? undefined
      : projectDeviceToolsWithoutSystemEngines(device.tools)
  if (engines === device.engines && tools === device.tools) return device
  return {
    ...device,
    ...(engines === undefined ? {} : { engines }),
    ...(tools === undefined ? {} : { tools }),
  }
}

/** 未协商 engines.v2 的 Web：`engines.status` 事件去掉系统引擎键。 */
export function projectUiEnginesStatusBodyWithoutSystemEngines(body: {
  deviceId: string
  engines: EngineStatusMap
}): { deviceId: string; engines: EngineStatusMap } {
  return { ...body, engines: projectEngineStatusMapWithoutSystemEngines(body.engines) }
}

/**
 * 未协商 engines.v2 的 Web：resume 回执的设备去掉系统引擎键；系统引擎对话不静默丢弃，
 * 改列入 `failedChats{code:'PROTOCOL_UNSUPPORTED'}`（gateway 另需向 broker 退订）。
 */
export function projectResumeResponseWithoutSystemEngines(response: ResumeResponse): ResumeResponse {
  const devices = response.devices.map(projectDeviceSummaryWithoutSystemEngines)
  if (response.chats === undefined) return { ...response, devices }
  const chats: NonNullable<ResumeResponse['chats']> = []
  const failedChats: NonNullable<ResumeResponse['failedChats']> = [...(response.failedChats ?? [])]
  for (const chat of response.chats) {
    if (isSystemEngine(chat.summary.engine)) {
      failedChats.push({
        deviceId: chat.deviceId,
        chatId: chat.chatId,
        error: {
          code: 'PROTOCOL_UNSUPPORTED',
          message: `UI did not negotiate engines.v2 (chat engine ${chat.summary.engine})`,
        },
      })
    } else {
      chats.push(chat)
    }
  }
  return { ...response, devices, chats, ...(failedChats.length > 0 ? { failedChats } : {}) }
}

/** 未协商 agentConfig.v3 的 Web：设备摘要去掉 engines[*].auth。 */
export function projectDeviceSummaryWithoutEngineAuth(device: DeviceSummary): DeviceSummary {
  if (device.engines === undefined) return device
  const engines = projectEngineStatusMapWithoutAuth(device.engines)
  return engines === device.engines ? device : { ...device, engines }
}

/** 未协商 agentConfig.v3 的 Web：`engines.status` 事件去掉 auth。 */
export function projectUiEnginesStatusBodyWithoutAuth(body: {
  deviceId: string
  engines: EngineStatusMap
}): { deviceId: string; engines: EngineStatusMap } {
  const engines = projectEngineStatusMapWithoutAuth(body.engines)
  return engines === body.engines ? body : { ...body, engines }
}

/** 未协商 agentConfig.v3 的 Web：resume 回执去掉 engines[*].auth。 */
export function projectResumeResponseWithoutEngineAuth(response: ResumeResponse): ResumeResponse {
  const devices = response.devices.map(projectDeviceSummaryWithoutEngineAuth)
  return { ...response, devices }
}

/** 未协商 mesh.v1 的 Web：设备摘要去掉 mesh.v1 字段。 */
export function projectDeviceSummaryWithoutMesh(device: DeviceSummary): DeviceSummary {
  if (
    device.peerPort === undefined &&
    device.webEnabled === undefined &&
    device.webBind === undefined &&
    device.webPort === undefined &&
    device.linkMode === undefined
  ) {
    return device
  }
  const {
    peerPort: _peerPort,
    webEnabled: _webEnabled,
    webBind: _webBind,
    webPort: _webPort,
    linkMode: _linkMode,
    ...rest
  } = device
  return rest
}
