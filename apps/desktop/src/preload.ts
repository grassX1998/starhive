import { contextBridge, ipcRenderer } from 'electron'

import type { DesktopBridgePublicInfo, DesktopUpdateState } from './types.js'

/**
 * 极窄白名单 Preload 桥接（`contextIsolation: true`, `sandbox: true`）：
 * - 严禁暴露任何 `desktopSecret`、`DeviceIdentity` 私钥、或通用 `fs`/`child_process`/`ipcRenderer`；
 * - 仅暴露桌面壳最小只读信息、安全外链打开、主机重启与更新状态订阅。
 */
const desktopBridge = {
  platform: process.platform,
  arch: process.arch,
  getBackendInfo(): Promise<DesktopBridgePublicInfo> {
    return ipcRenderer.invoke('starhive:getBackendInfo') as Promise<DesktopBridgePublicInfo>
  },
  openExternal(url: string): Promise<boolean> {
    return ipcRenderer.invoke('starhive:openExternal', url) as Promise<boolean>
  },
  probeLocalBroker(): Promise<{ available: boolean; brokerRoot: string; version?: string; deviceId?: string }> {
    return ipcRenderer.invoke('starhive:probeLocalBroker') as Promise<{
      available: boolean
      brokerRoot: string
      version?: string
      deviceId?: string
    }>
  },
  attachLocalBroker(brokerRoot?: string): Promise<{ ok: boolean; error?: string }> {
    return ipcRenderer.invoke('starhive:attachLocalBroker', brokerRoot) as Promise<{
      ok: boolean
      error?: string
    }>
  },
  restartHost(): Promise<{ ok: boolean; error?: string }> {
    return ipcRenderer.invoke('starhive:restartHost') as Promise<{ ok: boolean; error?: string }>
  },
  getUpdateState(): Promise<DesktopUpdateState> {
    return ipcRenderer.invoke('starhive:getUpdateState') as Promise<DesktopUpdateState>
  },
  checkForUpdates(): Promise<DesktopUpdateState> {
    return ipcRenderer.invoke('starhive:checkForUpdates') as Promise<DesktopUpdateState>
  },
  installUpdate(): Promise<void> {
    return ipcRenderer.invoke('starhive:installUpdate') as Promise<void>
  },
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void {
    const handler = (_event: unknown, payload: unknown): void => {
      listener(payload as DesktopUpdateState)
    }
    ipcRenderer.on('starhive:updateState', handler)
    return () => ipcRenderer.removeListener('starhive:updateState', handler)
  },
  onHostRevoked(listener: (reason: string) => void): () => void {
    const handler = (_event: unknown, reason: unknown): void => {
      listener(typeof reason === 'string' ? reason : 'device_revoked')
    }
    ipcRenderer.on('starhive:hostRevoked', handler)
    return () => ipcRenderer.removeListener('starhive:hostRevoked', handler)
  },
}

contextBridge.exposeInMainWorld('__STARHIVE_DESKTOP__', desktopBridge)
