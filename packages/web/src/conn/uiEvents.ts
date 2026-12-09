import type {
  DeviceSummary,
  EngineStatusMap,
  Project,
  TermClosedReason,
  UiEvtBody,
  UiEvtOp,
  UpdateRecord,
} from '@starhive/protocol'

import type { ConnectionEvent, FileChangeKind, TaskRemoteStatus } from './types'

export interface UiEventDispatchDeps {
  emit: (event: ConnectionEvent) => void
  setDeviceOnline: (deviceId: string, online: boolean) => void
  deleteDeviceOnline: (deviceId: string) => void
  retryDeviceTerminals: (deviceId: string) => void
  handleTermClosed: (body: { channel: number; reason: TermClosedReason }) => void
  handleChatEvent: (body: unknown) => void
}

/** 将 WS 下行的 `evt` 帧按 op 分发到内部事件总线与子通道状态机。 */
export function dispatchUiEvent(op: UiEvtOp, body: unknown, deps: UiEventDispatchDeps): void {
  switch (op) {
    case 'device.status': {
      const { device } = body as { device: DeviceSummary }
      deps.setDeviceOnline(device.deviceId, device.status === 'online')
      deps.emit({ type: 'device', device })
      if (device.status === 'online') deps.retryDeviceTerminals(device.deviceId)
      break
    }
    case 'update.status': {
      const { update } = body as { update: UpdateRecord }
      deps.emit({ type: 'update', update })
      break
    }
    case 'projects': {
      const { projects } = body as { projects: Project[] }
      deps.emit({ type: 'projects', projects })
      break
    }
    case 'exec.output': {
      deps.emit({
        type: 'exec-output',
        ...(body as Omit<Extract<ConnectionEvent, { type: 'exec-output' }>, 'type'>),
      })
      break
    }
    case 'exec.exit': {
      deps.emit({
        type: 'exec-exit',
        ...(body as Omit<Extract<ConnectionEvent, { type: 'exec-exit' }>, 'type'>),
      })
      break
    }
    case 'term.closed': {
      deps.handleTermClosed(body as { channel: number; reason: TermClosedReason })
      break
    }
    case 'fs.changed': {
      const changed = body as {
        deviceId: string
        watchId: string
        path: string
        kind: FileChangeKind
      }
      deps.emit({
        type: 'fs-changed',
        deviceId: changed.deviceId,
        watchId: changed.watchId,
        path: changed.path,
        kind: changed.kind,
      })
      break
    }
    case 'device.removed': {
      const { deviceId } = body as { deviceId: string }
      deps.deleteDeviceOnline(deviceId)
      deps.emit({ type: 'device-removed', deviceId })
      break
    }
    case 'chat.event': {
      deps.handleChatEvent(body)
      break
    }
    case 'chats.changed': {
      const { deviceId } = body as { deviceId: string }
      deps.emit({ type: 'chats-changed', deviceId })
      break
    }
    case 'agentConfig.changed': {
      const { rev } = body as UiEvtBody<'agentConfig.changed'>
      deps.emit({ type: 'agent-config-changed', rev })
      break
    }
    case 'agentConfig.deviceStatus': {
      const status = body as UiEvtBody<'agentConfig.deviceStatus'>
      deps.emit({
        type: 'agent-config-device-status',
        deviceId: status.deviceId,
        ...(status.appliedRev === undefined ? {} : { appliedRev: status.appliedRev }),
        ...(status.pendingRev === undefined ? {} : { pendingRev: status.pendingRev }),
        ...(status.error === undefined ? {} : { error: status.error }),
      })
      break
    }
    case 'engines.status': {
      const status = body as { deviceId: string; engines: EngineStatusMap }
      deps.emit({
        type: 'engines-status',
        deviceId: status.deviceId,
        engines: status.engines,
      })
      break
    }
    case 'task.setupProgress': {
      const progress = body as UiEvtBody<'task.setupProgress'>
      deps.emit({
        type: 'task-setup-progress',
        ...progress,
      })
      break
    }
    case 'task.remoteStatus': {
      const remote = body as { deviceId: string; chatId: string; status: TaskRemoteStatus }
      deps.emit({
        type: 'task-remote-status',
        deviceId: remote.deviceId,
        chatId: remote.chatId,
        status: remote.status,
      })
      break
    }
    case 'hostAgent.event': {
      const ev = body as UiEvtBody<'hostAgent.event'>
      deps.emit({
        type: 'host-agent-event',
        ...ev,
      })
      break
    }
    case 'bot.event': {
      const ev = body as UiEvtBody<'bot.event'>
      deps.emit({
        type: 'bot-event',
        ...ev,
      })
      break
    }
    case 'bots.changed': {
      const ev = body as UiEvtBody<'bots.changed'>
      deps.emit({
        type: 'bots-changed',
        ...ev,
      })
      break
    }
    default:
      break
  }
}
