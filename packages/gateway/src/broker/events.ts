import type {
  BrokerEvtBody,
  BrokerReqBody,
  BrokerResBody,
  DeviceSummary,
  TermClosedReason,
  UpdateAvailable,
  UpdateReceipt,
} from '@starhive/protocol'

import type { BrokerHubDeps } from './protocol.js'

export interface BrokerEventMap {
  deviceChanged: [device: DeviceSummary]
  execOutput: [deviceId: string, body: BrokerEvtBody<'exec.output'>]
  execExit: [deviceId: string, body: BrokerEvtBody<'exec.exit'>]
  fsChanged: [deviceId: string, body: BrokerEvtBody<'fs.changed'>]
  chatEvent: [deviceId: string, body: BrokerEvtBody<'chat.event'>]
  taskSetupProgress: [deviceId: string, body: BrokerEvtBody<'task.setupProgress'>]
  taskRemoteStatus: [deviceId: string, body: BrokerEvtBody<'task.remoteStatus'>]
  terminalData: [deviceId: string, channel: number, payload: Uint8Array, gen: number]
  termClosed: [deviceId: string, channel: number, reason: TermClosedReason, gen: number]
  brokerDisconnected: [deviceId: string, gen: number]
  brokerHello: [deviceId: string, update: UpdateReceipt | undefined]
  enginesUpdated: [deviceId: string, gen: number]
  agentConfigApplied: [deviceId: string, body: BrokerEvtBody<'agentConfig.applied'>, gen: number]
  updateProgress: [deviceId: string, body: BrokerEvtBody<'update.progress'>]
  updateFailed: [deviceId: string, body: BrokerEvtBody<'update.failed'>]
}

type BrokerEventKey = keyof BrokerEventMap
type BrokerEventListener<K extends BrokerEventKey> = (...args: BrokerEventMap[K]) => void

type BrokerHubCallbackFields = Pick<
  BrokerHubDeps,
  | 'onDeviceChanged'
  | 'onExecOutput'
  | 'onExecExit'
  | 'onFsChanged'
  | 'onChatEvent'
  | 'onTaskSetupProgress'
  | 'onTaskRemoteStatus'
  | 'onTerminalData'
  | 'onTermClosed'
  | 'onBrokerDisconnected'
  | 'onBrokerHello'
  | 'onEnginesUpdated'
  | 'onAgentConfigApplied'
  | 'onUsageReport'
  | 'onAgentConfigBlobGet'
  | 'onClusterProjects'
  | 'onClusterNodeCall'
  | 'onUpdateProgress'
  | 'onUpdateFailed'
  | 'getUpdateAvailable'
  | 'isMaintenance'
>

/**
 * 类型化 Broker 事件总线：解耦 BrokerHub 与 UiHub / AgentConfigService / EngineService / ReleasesHub，
 * 消除 gateway/src/index.ts 中的可变闭包互绑。
 */
export class BrokerEventBus {
  private readonly listeners = new Map<BrokerEventKey, Set<BrokerEventListener<never>>>()
  private usageReportHandler?: BrokerHubDeps['onUsageReport']
  private blobGetHandler?: BrokerHubDeps['onAgentConfigBlobGet']
  private clusterProjectsHandler?: BrokerHubDeps['onClusterProjects']
  private clusterNodeCallHandler?: BrokerHubDeps['onClusterNodeCall']
  private updateAvailableProvider?: BrokerHubDeps['getUpdateAvailable']
  private maintenanceProvider?: BrokerHubDeps['isMaintenance']

  on<K extends BrokerEventKey>(event: K, listener: BrokerEventListener<K>): () => void {
    let set = this.listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener as BrokerEventListener<never>)
    return () => {
      set?.delete(listener as BrokerEventListener<never>)
    }
  }

  emit<K extends BrokerEventKey>(event: K, ...args: BrokerEventMap[K]): void {
    const set = this.listeners.get(event)
    if (set === undefined) return
    for (const listener of set) {
      ;(listener as BrokerEventListener<K>)(...args)
    }
  }

  setUsageReportHandler(handler: NonNullable<BrokerHubDeps['onUsageReport']>): void {
    this.usageReportHandler = handler
  }

  setBlobGetHandler(handler: NonNullable<BrokerHubDeps['onAgentConfigBlobGet']>): void {
    this.blobGetHandler = handler
  }

  setClusterProjectsHandler(handler: NonNullable<BrokerHubDeps['onClusterProjects']>): void {
    this.clusterProjectsHandler = handler
  }

  setClusterNodeCallHandler(handler: NonNullable<BrokerHubDeps['onClusterNodeCall']>): void {
    this.clusterNodeCallHandler = handler
  }

  setUpdateAvailableProvider(provider: BrokerHubDeps['getUpdateAvailable']): void {
    this.updateAvailableProvider = provider
  }

  setMaintenanceProvider(provider: NonNullable<BrokerHubDeps['isMaintenance']>): void {
    this.maintenanceProvider = provider
  }

  /** 生成传入 `new BrokerHub(...)` 的回调字段集合。 */
  toBrokerHubCallbacks(): BrokerHubCallbackFields {
    return {
      onDeviceChanged: device => this.emit('deviceChanged', device),
      onExecOutput: (deviceId, body) => this.emit('execOutput', deviceId, body),
      onExecExit: (deviceId, body) => this.emit('execExit', deviceId, body),
      onFsChanged: (deviceId, body) => this.emit('fsChanged', deviceId, body),
      onChatEvent: (deviceId, body) => this.emit('chatEvent', deviceId, body),
      onTaskSetupProgress: (deviceId, body) => this.emit('taskSetupProgress', deviceId, body),
      onTaskRemoteStatus: (deviceId, body) => this.emit('taskRemoteStatus', deviceId, body),
      onTerminalData: (deviceId, channel, payload, gen) =>
        this.emit('terminalData', deviceId, channel, payload, gen),
      onTermClosed: (deviceId, channel, reason, gen) =>
        this.emit('termClosed', deviceId, channel, reason, gen),
      onBrokerDisconnected: (deviceId, gen) => this.emit('brokerDisconnected', deviceId, gen),
      onBrokerHello: (deviceId, update) => this.emit('brokerHello', deviceId, update),
      onEnginesUpdated: (deviceId, gen) => this.emit('enginesUpdated', deviceId, gen),
      onAgentConfigApplied: (deviceId, body, gen) =>
        this.emit('agentConfigApplied', deviceId, body, gen),
      onUsageReport: async (
        deviceId: string,
        body: BrokerReqBody<'usage.report'>,
      ): Promise<BrokerResBody<'usage.report'>> => {
        if (this.usageReportHandler === undefined) {
          throw new Error('usage service is not ready')
        }
        return this.usageReportHandler(deviceId, body)
      },
      onAgentConfigBlobGet: async (
        deviceId: string,
        gen: number,
        body: BrokerReqBody<'agentConfig.blobGet'>,
      ): Promise<BrokerResBody<'agentConfig.blobGet'>> => {
        if (this.blobGetHandler === undefined) {
          throw new Error('agent config service is not ready')
        }
        return this.blobGetHandler(deviceId, gen, body)
      },
      onClusterProjects: async (deviceId: string): Promise<BrokerResBody<'cluster.projects'>> => {
        if (this.clusterProjectsHandler === undefined) {
          throw new Error('cluster projects handler is not ready')
        }
        return this.clusterProjectsHandler(deviceId)
      },
      onClusterNodeCall: async (
        deviceId: string,
        body: BrokerReqBody<'cluster.nodeCall'>,
      ): Promise<BrokerResBody<'cluster.nodeCall'>> => {
        if (this.clusterNodeCallHandler === undefined) {
          throw new Error('cluster node call handler is not ready')
        }
        return this.clusterNodeCallHandler(deviceId, body)
      },
      onUpdateProgress: (deviceId, body) => this.emit('updateProgress', deviceId, body),
      onUpdateFailed: (deviceId, body) => this.emit('updateFailed', deviceId, body),
      getUpdateAvailable: (version: string, platform: string | undefined): UpdateAvailable | undefined =>
        this.updateAvailableProvider?.(version, platform),
      isMaintenance: () => this.maintenanceProvider?.() ?? false,
    }
  }
}
