import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import {
  DEFAULT_WEB_PORT,
  nodeWebConfigSchema,
  type DeviceSummary,
  type NodeWebConfig,
  type PeerDirectoryDocument,
  type PeerDirectoryEntry,
} from '@starhive/protocol'
import {
  LocalWebAuth,
  MeshUiHub,
  createMeshWebServer,
  type MeshWebServer,
} from '@starhive/web-server'

import { silentLogger, type Logger } from '../log.js'
import type { BrokerDirectReleaseService } from '../releases/directReleaseService.js'
import { WORKSPACE_TAILNET_POLICY_KEY, type WorkspaceTailnetPolicyRecord } from '../tailnet/index.js'
import type { WorkspaceAgentConfigService } from '../workspace/agentConfigService.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { MtlsAuthorityBridge } from './authorityBridge.js'
import type { DeviceTlsMaterial, MeshCertManager } from './certManager.js'
import { MtlsPeerPool } from './peerPool.js'
import { MeshPeerRouter } from './peerRouter.js'
import type { DeviceRuntime, WebConfigController } from './peerSession.js'
import { createZeroHubWebController } from './zeroHubWebController.js'

const NODE_CONFIG_VERSION = 1

interface StoredNodeConfig {
  version: number
  web: NodeWebConfig
}

export interface LocalWebServiceOptions {
  root: string
  selfDeviceId: string
  version: string
  webDir: string
  /** 可选：过渡期 Authority 地址；Zero-Hub 模式下省略。 */
  authorityUrl?: string
  gatewayCa?: string | null
  runtime: DeviceRuntime
  /** 可选：传统 CA 证书与目录管理器；Zero-Hub 模式下可为 null。 */
  certManager?: MeshCertManager | null
  /** 可选：Zero-Hub Workspace 运行时。 */
  workspace?: WorkspaceRuntime | null
  /** 可选：Zero-Hub AgentConfig NS2 同步服务。 */
  workspaceAgentConfig?: WorkspaceAgentConfigService | null
  /** 可选：Zero-Hub 直连 GitHub Releases 检查与自更新服务。 */
  directReleases?: BrokerDirectReleaseService | null
  getSelfSummary: () => DeviceSummary
  getTailnetIp?: () => string | undefined
  resolvePeerEndpoint?: (entry: PeerDirectoryEntry) => { host: string; port: number } | null
  initialConfig?: Partial<NodeWebConfig>
  onConfigChanged?: (config: NodeWebConfig) => void
  logger?: Logger
}

function defaultWebConfig(overrides?: Partial<NodeWebConfig>): NodeWebConfig {
  return {
    enabled: overrides?.enabled ?? false,
    bind: overrides?.bind ?? 'loopback',
    port: overrides?.port ?? DEFAULT_WEB_PORT,
  }
}

function tlsPublicInfoOf(material: DeviceTlsMaterial): {
  caFingerprint: string
  serverPin: string
  caUrl: string
} {
  const caCert = new X509Certificate(material.caPem)
  const serverCert = new X509Certificate(material.certPem)
  const spki = serverCert.publicKey.export({ type: 'spki', format: 'der' })
  return {
    caFingerprint: createHash('sha256').update(caCert.raw).digest('hex'),
    serverPin: `sha256//${createHash('sha256').update(spki).digest('base64')}`,
    caUrl: '/ca.crt',
  }
}

function extractCertSanIps(certPem: string): string[] {
  try {
    const san = new X509Certificate(certPem).subjectAltName ?? ''
    const ips: string[] = []
    for (const part of san.split(',')) {
      const trimmed = part.trim()
      if (trimmed.startsWith('IP Address:')) {
        const ip = trimmed.slice('IP Address:'.length).trim()
        if (ip !== '' && ip !== '0:0:0:0:0:0:0:1' && ip !== '::1') ips.push(ip)
      }
    }
    return ips
  } catch {
    return []
  }
}

/**
 * 若 `<root>/state/tls/{device.key,device.crt,ca.crt}` 存在且未过期（例如受系统钥匙串信任的私有 CA 签发证书），
 * 本地 Web 服务优先复用该证书，使浏览器在 Zero-Hub 切换后依然零告警直接访问。
 */
function loadTrustedWebTlsFromDisk(root: string): DeviceTlsMaterial | null {
  const tlsDir = join(root, 'state', 'tls')
  const keyPath = join(tlsDir, 'device.key')
  const certPath = join(tlsDir, 'device.crt')
  const caPath = join(tlsDir, 'ca.crt')
  if (!existsSync(keyPath) || !existsSync(certPath) || !existsSync(caPath)) return null
  try {
    const keyPem = readFileSync(keyPath, 'utf8')
    const certPem = readFileSync(certPath, 'utf8')
    const caPem = readFileSync(caPath, 'utf8')
    const cert = new X509Certificate(certPem)
    const validToMs = Date.parse(cert.validTo)
    if (!Number.isFinite(validToMs) || validToMs <= Date.now() + 60_000) return null
    return {
      keyPem,
      certPem,
      caPem,
      expiresAt: new Date(validToMs).toISOString(),
    }
  } catch {
    return null
  }
}

/**
 * 节点可开关本地 Web 服务管理器：
 * - 持久化 `<root>/state/node-config.json`；
 * - 支持运行时热启停（`setConfig({ enabled: true/false })`），不重启守护进程、不断 tmux / PeerServer；
 * - 内置 `MeshPeerRouter`（本机 0 跳零拷贝 + 远端 mTLS 1 跳直连）与 `LocalWebAuth`（scrypt 域口令 + 60s 一次性 open ticket）。
 */
export class LocalWebService implements WebConfigController {
  private readonly configPath: string
  private readonly options: LocalWebServiceOptions
  private readonly logger: Logger
  private readonly startedAt: string
  private readonly bridge: MtlsAuthorityBridge | null
  private readonly auth: LocalWebAuth
  private readonly pool: MtlsPeerPool
  private readonly router: MeshPeerRouter
  private readonly uiHub: MeshUiHub
  private config: NodeWebConfig
  private server: MeshWebServer | null = null
  private boundPort = 0
  private boundHosts: string[] = []
  private closing = false

  constructor(options: LocalWebServiceOptions) {
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.startedAt = new Date().toISOString()
    this.configPath = join(options.root, 'state', 'node-config.json')
    this.config = this.loadConfig(options.initialConfig)

    let authRef: LocalWebAuth | null = null
    let uiHubRef: MeshUiHub | null = null
    let routerRef: MeshPeerRouter | null = null
    this.bridge =
      options.authorityUrl !== undefined && options.authorityUrl.trim() !== ''
        ? new MtlsAuthorityBridge({
            authorityUrl: options.authorityUrl,
            getCaPem: () => options.certManager?.tlsMaterial?.caPem ?? options.gatewayCa ?? null,
            getAuthorityCookie: localCookie => authRef?.getAuthorityCookie(localCookie),
            onDeviceUpdatesChanged: () => {
              if (routerRef === null || uiHubRef === null) return
              for (const summary of routerRef.listSummaries()) {
                uiHubRef.deviceStatus(summary)
              }
            },
            onUpdateStatus: update => uiHubRef?.updateStatus(update),
          })
        : null

    this.auth = new LocalWebAuth({
      getVerifier: () =>
        options.workspace?.store.getSnapshot().ns1.webAuth.data.verifier ??
        options.certManager?.currentDirectory?.adminAuth,
      ...(this.bridge !== null
        ? { exchangeAuthoritySession: (token: string) => this.bridge!.exchangeAdminSession(token) }
        : {}),
    })
    authRef = this.auth

    const callbacks = {
      onDeviceChanged: (summary: DeviceSummary) => {
        if (summary.status === 'online' && options.directReleases != null) {
          const settled = options.directReleases.reconcileDeviceVersion(
            summary.deviceId,
            summary.version,
          )
          for (const rec of settled) uiHubRef?.updateStatus(rec)
        }
        uiHubRef?.deviceStatus(routerRef?.enrichSummary(summary) ?? summary)
      },
      onPeerDisconnected: (deviceId: string, gen: number) => uiHubRef?.peerDisconnected(deviceId, gen),
      onExecOutput: (deviceId: string, body: Parameters<MeshUiHub['execOutput']>[1]) =>
        uiHubRef?.execOutput(deviceId, body),
      onExecExit: (deviceId: string, body: Parameters<MeshUiHub['execExit']>[1]) => {
        routerRef?.markExecExited(deviceId, body.execId)
        uiHubRef?.execExit(deviceId, body)
      },
      onFsChanged: (deviceId: string, body: Parameters<MeshUiHub['fsChanged']>[1]) =>
        uiHubRef?.fsChanged(deviceId, body),
      onChatEvent: (deviceId: string, body: Parameters<MeshUiHub['chatEvent']>[1]) =>
        uiHubRef?.chatEvent(deviceId, body),
      onTaskSetupProgress: (deviceId: string, body: Parameters<MeshUiHub['taskSetupProgress']>[1]) =>
        uiHubRef?.taskSetupProgress(deviceId, body),
      onTaskRemoteStatus: (deviceId: string, body: Parameters<MeshUiHub['taskRemoteStatus']>[1]) =>
        uiHubRef?.taskRemoteStatus(deviceId, body),
      onEnginesStatus: (deviceId: string, body: { engines: Parameters<MeshUiHub['enginesStatus']>[1] }) =>
        uiHubRef?.enginesStatus(deviceId, body.engines),
      onProjectsChanged: (
        deviceId: string,
        body: { projects: readonly { path: string; addedAt: string }[] },
      ) => {
        routerRef?.updateCachedPeerProjects(deviceId, body.projects)
        void routerRef?.listProjects().then(all => uiHubRef?.projectsChanged(all)).catch(() => undefined)
      },
      onUpdateProgress: (
        deviceId: string,
        body: import('@starhive/protocol').BrokerEvtBody<'update.progress'>,
      ) => {
        const updated = options.directReleases?.handleUpdateProgress(deviceId, body)
        if (updated !== undefined) uiHubRef?.updateStatus(updated)
      },
      onUpdateFailed: (
        deviceId: string,
        body: import('@starhive/protocol').BrokerEvtBody<'update.failed'>,
      ) => {
        const failed = options.directReleases?.handleUpdateFailed(deviceId, body)
        if (failed !== undefined) uiHubRef?.updateStatus(failed)
      },
      onTerminalData: (deviceId: string, channel: number, payload: Uint8Array, gen: number) =>
        uiHubRef?.terminalData(deviceId, channel, payload, gen),
      onTermClosed: (
        deviceId: string,
        channel: number,
        reason: Parameters<MeshUiHub['termClosed']>[2],
        gen: number,
      ) => uiHubRef?.termClosed(deviceId, channel, reason, gen),
      ...(options.workspace !== null && options.workspace !== undefined
        ? {
            onPeerConnected: (deviceId: string) => {
              void options.workspace!.onPeerConnected(deviceId).catch(() => undefined)
            },
            onWorkspaceSync: (
              deviceId: string,
              message: Parameters<WorkspaceRuntime['handleSyncMessage']>[1],
            ) => {
              void options.workspace!.handleSyncMessage(deviceId, message).catch(() => undefined)
            },
          }
        : {}),
    }

    this.pool = new MtlsPeerPool({
      selfDeviceId: options.selfDeviceId,
      getTls: () => options.workspace?.tlsMaterial ?? options.certManager?.tlsMaterial ?? null,
      isRevoked: id =>
        (options.workspace?.isRevoked(id) ?? false) || (options.certManager?.isRevoked(id) ?? false),
      ...(options.workspace !== null && options.workspace !== undefined
        ? {
            verifyServerCert: (expectedDeviceId, cert) =>
              options.workspace!.verifyPeerCert(cert, expectedDeviceId) !== undefined,
          }
        : {}),
      callbacks,
      ...(options.resolvePeerEndpoint !== undefined
        ? { resolveEndpoint: options.resolvePeerEndpoint }
        : {}),
      logger: this.logger,
    })

    this.router = new MeshPeerRouter({
      selfDeviceId: options.selfDeviceId,
      runtime: options.runtime,
      getSelfSummary: options.getSelfSummary,
      pool: this.pool,
      callbacks,
      ...(this.bridge !== null
        ? {
            getUpdateAvailable: (deviceId: string, currentVersion: string) =>
              this.bridge!.getDeviceUpdateAvailable(deviceId, currentVersion),
          }
        : options.directReleases != null
          ? {
              getUpdateAvailable: (_deviceId: string, currentVersion: string, summary?: DeviceSummary) =>
                summary !== undefined
                  ? options.directReleases!.getUpdateAvailable(
                      summary.os,
                      summary.arch,
                      currentVersion,
                    )
                  : undefined,
            }
          : {}),
    })
    routerRef = this.router

    this.uiHub = new MeshUiHub({
      router: this.router,
      listUpdates: ids => {
        if (this.bridge !== null) return this.bridge.listUpdates(ids)
        const list = options.directReleases?.listUpdates() ?? []
        return ids === undefined ? list : list.filter(u => ids.includes(u.updateId))
      },
      logger: this.logger,
    })
    uiHubRef = this.uiHub

    const initialDir =
      options.workspace !== null && options.workspace !== undefined
        ? options.workspace.toPeerDirectoryDocument()
        : (options.certManager?.currentDirectory ?? null)
    if (initialDir !== null) {
      this.pool.syncDirectory(initialDir)
    }
  }

  get peerPool(): MtlsPeerPool {
    return this.pool
  }

  get peerRouter(): MeshPeerRouter {
    return this.router
  }

  get activePort(): number {
    return this.boundPort
  }

  get isRunning(): boolean {
    return this.server !== null
  }

  getConfig(): { config: NodeWebConfig; urls: string[] } {
    const effectivePort =
      this.config.port > 0
        ? this.config.port
        : this.boundPort > 0
          ? this.boundPort
          : DEFAULT_WEB_PORT
    return {
      config: { ...this.config, port: effectivePort },
      urls: this.currentUrls(),
    }
  }

  onDirectoryUpdated(doc: PeerDirectoryDocument): void {
    this.pool.syncDirectory(doc)
    for (const summary of this.router.listSummaries()) {
      this.uiHub.deviceStatus(summary)
    }
  }

  reloadTls(material: DeviceTlsMaterial): void {
    this.server?.reloadTls(material)
  }

  notifyLocalChatsChanged(): void {
    this.uiHub.chatsChanged(this.options.selfDeviceId)
  }

  /** 启动时按持久化配置决定是否开启本地 Web。 */
  async startIfEnabled(): Promise<void> {
    if (this.config.enabled) {
      await this.startServer()
    }
  }

  /** 运行时热修改并切换本地 Web 开关/绑定模式/端口。 */
  async setConfig(
    patch: Partial<NodeWebConfig>,
  ): Promise<{ config: NodeWebConfig; urls: string[] }> {
    const next: NodeWebConfig = {
      enabled: patch.enabled ?? this.config.enabled,
      bind: patch.bind ?? this.config.bind,
      port: patch.port ?? this.config.port,
    }
    const needRestart =
      this.server !== null &&
      (next.bind !== this.config.bind || next.port !== this.config.port)
    this.config = next

    if (!next.enabled) {
      await this.stopServer()
    } else if (needRestart) {
      await this.stopServer()
      await this.startServer()
    } else if (this.server === null) {
      await this.startServer()
    }
    this.persistConfig(this.getConfig().config)
    this.options.onConfigChanged?.(this.getConfig().config)
    return this.getConfig()
  }

  /** 签发 60 秒一次性 `starhive web open` 快捷登录链接。 */
  issueOpenUrl(): { url: string; expiresAt: string } {
    if (this.server === null) {
      throw new Error('local web service is not enabled; run `web enable` first')
    }
    const { ticket, expiresAt } = this.auth.issueTicket()
    const base = this.currentUrls()[0] ?? `https://127.0.0.1:${this.boundPort}`
    return { url: `${base}/#login_ticket=${ticket}`, expiresAt }
  }

  async close(): Promise<void> {
    this.closing = true
    this.bridge?.close()
    await this.stopServer()
    this.uiHub.close()
    this.pool.close()
    await this.router.close()
  }

  private resolveWebTls(): DeviceTlsMaterial | null {
    return (
      loadTrustedWebTlsFromDisk(this.options.root) ??
      this.options.certManager?.tlsMaterial ??
      this.options.workspace?.tlsMaterial ??
      null
    )
  }

  private async startServer(): Promise<void> {
    if (this.closing || this.server !== null) return
    const tls = this.resolveWebTls()
    if (tls === null) {
      throw new Error('cannot start local web service before device TLS certificate is ready')
    }
    const hosts = ['127.0.0.1']
    if (this.config.bind === 'tailnet') {
      const tip = this.options.getTailnetIp?.()
      if (tip !== undefined && tip !== '127.0.0.1' && !hosts.includes(tip)) hosts.push(tip)
      for (const sanIp of extractCertSanIps(tls.certPem)) {
        if (!hosts.includes(sanIp)) hosts.push(sanIp)
      }
    }

    const ws = this.options.workspace ?? null
    const server = createMeshWebServer({
      webDir: this.options.webDir,
      version: this.options.version,
      startedAt: this.startedAt,
      auth: this.auth,
      router: this.router,
      uiHub: this.uiHub,
      ...(this.bridge !== null ? { authorityBridge: this.bridge } : {}),
      tls,
      getTlsInfo: () => {
        const mat = this.resolveWebTls()
        return mat === null ? undefined : tlsPublicInfoOf(mat)
      },
      ...(ws !== null
        ? {
            getWorkspaceInfo: () => {
              const role = ws.role
              if (role !== 'root' && role !== 'trusted' && role !== 'untrusted') return undefined
              return {
                workspaceId: ws.workspaceId,
                deviceId: ws.deviceId,
                role,
                canWrite: ws.isTrusted,
              }
            },
            zeroHubControl: createZeroHubWebController({
              workspace: ws,
              agentConfig: this.options.workspaceAgentConfig ?? null,
              directReleases: this.options.directReleases ?? null,
              router: this.router,
              uiHub: this.uiHub,
            }),
            onTailnetPolicyPublished: async res => {
              if (!ws.isTrusted) return
              try {
                await ws.putConfig(WORKSPACE_TAILNET_POLICY_KEY, {
                  model: res.state.model,
                  revision: res.revision,
                  updatedAt: res.updatedAt,
                  message: res.changes[0] ?? `网络策略 v${res.revision}`,
                  ...(res.state.livePolicySha256 !== undefined
                    ? { compiledSha256: res.state.livePolicySha256 }
                    : {}),
                } satisfies WorkspaceTailnetPolicyRecord)
              } catch (error) {
                this.logger.warn(`failed to persist tailnet policy into workspace NS2: ${String(error)}`)
              }
            },
          }
        : {}),
      logger: this.logger,
    })
    const listenRes = await server.listen(hosts, this.config.port)
    this.server = server
    this.boundPort = listenRes.port
    this.boundHosts = listenRes.bound
    this.pool.setActive(true)
    this.logger.info(`local web service listening on ${this.currentUrls().join(', ')}`)
  }

  private async stopServer(): Promise<void> {
    this.pool.setActive(false)
    const srv = this.server
    this.server = null
    this.boundPort = 0
    this.boundHosts = []
    if (srv !== null) await srv.close()
  }

  private currentUrls(): string[] {
    if (this.server === null || this.boundPort === 0) return []
    return this.boundHosts.map(h => {
      const host = h.includes(':') ? `[${h}]` : h
      return `https://${host}:${this.boundPort}`
    })
  }

  private loadConfig(overrides?: Partial<NodeWebConfig>): NodeWebConfig {
    if (existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<StoredNodeConfig>
        const parsed = nodeWebConfigSchema.safeParse(raw.web)
        if (parsed.success) {
          return {
            enabled: overrides?.enabled ?? parsed.data.enabled,
            bind: overrides?.bind ?? parsed.data.bind,
            port: overrides?.port ?? parsed.data.port,
          }
        }
      } catch {
        // ignore corrupted config
      }
    }
    return defaultWebConfig(overrides)
  }

  private persistConfig(web: NodeWebConfig): void {
    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 })
    const payload: StoredNodeConfig = { version: NODE_CONFIG_VERSION, web }
    const tmp = `${this.configPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.configPath)
  }
}
