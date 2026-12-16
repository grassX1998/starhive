declare module 'electron' {
  export interface SafeStorage {
    isEncryptionAvailable(): boolean
    encryptString(plainText: string): Buffer
    decryptString(encrypted: Buffer): string
  }

  export interface WebFrameMain {
    readonly url?: string
  }

  export interface WebContents {
    readonly id: number
    readonly mainFrame?: WebFrameMain | null
    getURL(): string
    send(channel: string, ...args: unknown[]): void
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void
    on(event: string, listener: (...args: unknown[]) => void): void
  }

  export interface BrowserWindow {
    readonly webContents: WebContents
    loadURL(url: string): Promise<void>
    loadFile(filePath: string, options?: { hash?: string; query?: Record<string, string> }): Promise<void>
    show(): void
    hide(): void
    focus(): void
    isFocused(): boolean
    isMinimized(): boolean
    isMaximized(): boolean
    maximize(): void
    getBounds(): { x: number; y: number; width: number; height: number }
    restore(): void
    isDestroyed(): boolean
    on(event: string, listener: (...args: unknown[]) => void): void
  }

  export const BrowserWindow: {
    new (options: Record<string, unknown>): BrowserWindow
    getAllWindows(): BrowserWindow[]
  }

  export interface Cookie {
    name: string
    domain?: string
    path?: string
    secure?: boolean
  }

  export interface SessionProxyConfig {
    mode?: 'direct' | 'auto_detect' | 'pac_script' | 'fixed_servers' | 'system'
    pacScript?: string
    proxyRules?: string
    proxyBypassRules?: string
  }

  export interface Session {
    cookies: {
      get(filter: { name?: string }): Promise<Cookie[]>
      remove(url: string, name: string): Promise<void>
    }
    webRequest: {
      onBeforeSendHeaders(
        filter: { urls: string[]; types?: string[] },
        listener: (
          details: { url: string; webContentsId?: number; requestHeaders: Record<string, string> },
          callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
        ) => void,
      ): void
    }
    setPermissionRequestHandler(
      handler:
        | ((
            webContents: WebContents,
            permission: string,
            callback: (granted: boolean) => void,
            details?: { requestingUrl?: string },
          ) => void)
        | null,
    ): void
    setPermissionCheckHandler(
      handler:
        | ((
            webContents: WebContents | null,
            permission: string,
            requestingOrigin: string,
            details?: { requestingUrl?: string },
          ) => boolean)
        | null,
    ): void
    setProxy(config: SessionProxyConfig): Promise<void>
    resolveProxy(url: string): Promise<string>
    fetch?: (input: string | Request, init?: RequestInit) => Promise<Response>
    clearCache(): Promise<void>
  }

  export const session: {
    defaultSession: Session
    fromPartition(partition: string, options?: { cache?: boolean }): Session
  }

  export const net: {
    fetch: typeof fetch
  }

  export const protocol: {
    registerSchemesAsPrivileged(
      schemes: ReadonlyArray<{
        scheme: string
        privileges: Record<string, boolean>
      }>,
    ): void
    handle(scheme: string, handler: (request: Request) => Promise<Response> | Response): void
  }

  export const app: {
    readonly isPackaged: boolean
    readonly dock?: { setBadge(text: string): void }
    getVersion(): string
    getPath(name: 'userData' | 'logs' | 'home'): string
    requestSingleInstanceLock(): boolean
    whenReady(): Promise<void>
    setBadgeCount(count: number): boolean
    quit(): void
    exit(exitCode?: number): void
    on(event: string, listener: (...args: unknown[]) => void): void
  }

  export interface Notification {
    show(): void
    on(event: 'click' | 'close', listener: () => void): void
  }

  export const Notification: {
    new (options: { title: string; body?: string }): Notification
    isSupported(): boolean
  }

  export interface IpcMainInvokeEvent {
    sender: WebContents
    senderFrame?: WebFrameMain | null
  }

  export const ipcMain: {
    handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void
  }

  export const ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>
    on(channel: string, listener: (_event: unknown, ...args: unknown[]) => void): void
    removeListener(channel: string, listener: (...args: unknown[]) => void): void
  }

  export const contextBridge: {
    exposeInMainWorld(apiKey: string, api: unknown): void
  }

  export const safeStorage: SafeStorage

  export const shell: {
    openExternal(url: string): Promise<void>
  }

  export interface MenuItemConstructorOptions {
    label?: string
    role?: string
    type?: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'radio'
    accelerator?: string
    submenu?: MenuItemConstructorOptions[]
    click?: () => void
  }

  export const Menu: {
    buildFromTemplate(template: MenuItemConstructorOptions[]): unknown
    setApplicationMenu(menu: unknown): void
  }

  export interface NativeImage {
    setTemplateImage?(option: boolean): void
  }

  export interface Tray {
    setImage(image: unknown): void
    setToolTip(tip: string): void
    setContextMenu(menu: unknown): void
    on(event: string, listener: () => void): void
    destroy(): void
  }

  export const Tray: {
    new (image: unknown): Tray
  }

  export const nativeImage: {
    createEmpty(): NativeImage
    createFromPath(path: string): NativeImage
    createFromBuffer(
      buffer: Buffer,
      options?: { width?: number; height?: number; scaleFactor?: number },
    ): NativeImage
  }

  export const screen: {
    getAllDisplays(): Array<{
      workArea: { x: number; y: number; width: number; height: number }
    }>
  }
}

declare module 'electron-updater' {
  export interface AutoUpdater {
    autoDownload: boolean
    autoInstallOnAppQuit: boolean
    checkForUpdates(): Promise<{ updateInfo?: { version?: string } } | null>
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
    on(event: string, listener: (...args: unknown[]) => void): void
  }
  export const autoUpdater: AutoUpdater
  const defaultExport: { autoUpdater?: AutoUpdater }
  export default defaultExport
}
