import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'

import type { DesktopIdentityVault } from './identityVault.js'
import { connectPinnedLoopbackTls } from './localBrokerProbe.js'
import { startPinnedWsTunnel, type LocalBrokerUpstream } from './localBrokerTunnel.js'
import { DESKTOP_SESSION_COOKIE } from './protocolHandler.js'
import type {
  DesktopBackendTarget,
  DesktopHostInbound,
  DesktopHostOutbound,
} from './types.js'

const STARTUP_TIMEOUT_MS = 15_000
const SHUTDOWN_TIMEOUT_MS = 4_000
const STDERR_RING_LIMIT = 4096

export interface DesktopHostManagerOptions {
  /** Electron 可执行文件路径（通过 `ELECTRON_RUN_AS_NODE=1` 运行纯 JS host），测试可注入 `process.execPath`。 */
  execPath: string
  /** 打包后的纯 JS `desktop-host.mjs` 绝对路径。 */
  hostScriptPath: string
  /** 桌面客户端数据目录（仅存公开 snapshot.json / trust keys）。 */
  dataRoot: string
  /** 静态 Web SPA 目录。 */
  webDir: string
  /** 当前应用版本号。 */
  version: string
  /** OS 钥匙串加密保险库。 */
  vault: DesktopIdentityVault
  /** 是否检测到本机运行着常驻 starhive-broker。 */
  localBrokerAvailable?: () => boolean
  /** 子进程异常崩溃回调（通知主窗口展示原生恢复页）。 */
  onCrash?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void
  /** 设备被工作区吊销时回调（主进程已完成钥匙串清理）。 */
  onRevoked?: (reason: string) => void
  /** 设备通过内置 host 完成配对并落盘钥匙串后回调。 */
  onIdentityPersisted?: (deviceId: string) => void
  /** 测试可注入自定义 spawn 函数。 */
  spawnImpl?: typeof spawn
  /** 启动超时覆盖（默认 15s，供单测注入短超时）。 */
  startupTimeoutMs?: number
}

/**
 * Electron 主进程内嵌 `desktop-host` 生命周期管理器：
 * - 以 `ELECTRON_RUN_AS_NODE=1` 启动纯 JS 单文件 `desktop-host.mjs`（零原生 ABI 依赖）；
 * - `stdio` 将 stdout 置为 `ignore` 避免缓冲区满造成死锁，仅采集有限 stderr 尾部用于诊断；
 * - 全部 `start`/`stop`/`restart` 串行互斥，杜绝并发重启产生孤儿进程；
 * - 拦截 `persist-identity` 请求通过 `DesktopIdentityVault`（Keychain/DPAPI）加密写盘、回执 ACK 并同步 `mode = 'paired'`。
 */
export class DesktopHostManager {
  private readonly options: DesktopHostManagerOptions
  private hostScriptPath: string
  private webDir: string
  private version: string
  private child: ChildProcess | null = null
  private target: DesktopBackendTarget | null = null
  private proxyTunnel: { port: number; close: () => Promise<void> } | null = null
  private stopping = false
  private stderrTail = ''
  private lifecycleChain: Promise<void> = Promise.resolve()

  constructor(options: DesktopHostManagerOptions) {
    this.options = options
    this.hostScriptPath = options.hostScriptPath
    this.webDir = options.webDir
    this.version = options.version
  }

  /** 热更新切换运行时路径（下一次 `start` / `restart` 生效）。 */
  updateRuntime(next: { hostScriptPath: string; webDir: string; version: string }): void {
    this.hostScriptPath = next.hostScriptPath
    this.webDir = next.webDir
    this.version = next.version
  }

  getTarget(): DesktopBackendTarget | null {
    return this.target
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(fn, fn)
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 启动内置 `desktop-host` 子进程并完成 `starting` → `desktop-init` → `ready` 握手。 */
  start(): Promise<DesktopBackendTarget> {
    return this.enqueue(() => this.startUnlocked())
  }

  /** 优雅停止内置 `desktop-host`（先发送 `shutdown` IPC，超时后强杀）。 */
  stop(): Promise<void> {
    return this.enqueue(() => this.stopUnlocked())
  }

  /** 重启内置 `desktop-host`（串行互斥，先停后启）。 */
  restart(): Promise<DesktopBackendTarget> {
    return this.enqueue(async () => {
      await this.stopUnlocked()
      return this.startUnlocked()
    })
  }

  private async startUnlocked(): Promise<DesktopBackendTarget> {
    if (this.child !== null) {
      await this.stopUnlocked()
    }
    this.stopping = false
    this.stderrTail = ''

    const secret = randomBytes(32).toString('base64url')
    const initialIdentity = this.options.vault.tryLoad().identity
    const spawnFn = this.options.spawnImpl ?? spawn
    const startupTimeoutMs = this.options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS

    const child = spawnFn(this.options.execPath, [this.hostScriptPath], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
      },
      // stdout 置为 ignore，彻底避免未读取 stdout 管道导致子进程写满 OS 缓冲区死锁。
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    })
    this.child = child

    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_RING_LIMIT)
    })

    const sendIpc = (msg: DesktopHostInbound): void => {
      if (child.connected) child.send(msg)
    }

    return new Promise<DesktopBackendTarget>((resolveReady, rejectReady) => {
      let settled = false
      let initSent = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        rejectReady(new Error(`desktop-host startup timed out after ${startupTimeoutMs}ms`))
      }, startupTimeoutMs)
      timer.unref()

      const settleResolve = (val: DesktopBackendTarget): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveReady(val)
      }
      const settleReject = (err: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectReady(err)
      }

      child.on('message', (raw: unknown) => {
        const msg = raw as Partial<DesktopHostOutbound> | null
        if (msg === null || typeof msg !== 'object') return

        if (msg.type === 'starting' && !initSent) {
          initSent = true
          sendIpc({
            type: 'desktop-init',
            root: this.options.dataRoot,
            webDir: this.webDir,
            version: this.version,
            secret,
            ...(initialIdentity !== undefined ? { identity: initialIdentity } : {}),
            localBrokerAvailable: this.options.localBrokerAvailable?.() ?? false,
            requirePersistAck: true,
          })
          return
        }

        if (msg.type === 'ready' && typeof msg.port === 'number' && typeof msg.origin === 'string') {
          const readyPort = msg.port
          const readyOrigin = msg.origin
          const readyMode = msg.mode ?? 'unpaired'
          const readyWorkspaceId = msg.workspaceId
          const readyDeviceId = msg.deviceId
          const cookieHeader = `${DESKTOP_SESSION_COOKIE}=${secret}`
          const upstream: LocalBrokerUpstream = {
            port: readyPort,
            origin: readyOrigin,
            backendProtocol: 'http:',
            cookieHeader,
          }
          void startPinnedWsTunnel({
            getUpstream: () => upstream,
            refreshUpstream: async () => upstream,
            connectPinnedTls: connectPinnedLoopbackTls,
            wsSecret: secret,
          })
            .then(tunnel => {
              if (this.child !== child || this.stopping) {
                void tunnel.close().catch(() => undefined)
                return
              }
              this.proxyTunnel = tunnel
              const backend: DesktopBackendTarget = {
                port: readyPort,
                origin: readyOrigin,
                wsOrigin: `ws://127.0.0.1:${readyPort}`,
                wsPort: readyPort,
                proxyOrigin: `http://127.0.0.1:${tunnel.port}`,
                mode: readyMode,
                cookieHeader,
                wsCookieHeader: cookieHeader,
                backendProtocol: 'http:',
                ...(readyWorkspaceId !== undefined ? { workspaceId: readyWorkspaceId } : {}),
                ...(readyDeviceId !== undefined ? { deviceId: readyDeviceId } : {}),
              }
              this.target = backend
              settleResolve(backend)
            })
            .catch(err => {
              settleReject(err instanceof Error ? err : new Error(String(err)))
            })
          return
        }

        if (
          msg.type === 'persist-identity' &&
          typeof msg.requestId === 'string' &&
          msg.identity !== undefined
        ) {
          try {
            this.options.vault.save(msg.identity)
            if (this.target !== null) {
              this.target = {
                ...this.target,
                mode: 'paired',
                deviceId: msg.identity.deviceId,
              }
            }
            this.options.onIdentityPersisted?.(msg.identity.deviceId)
            sendIpc({ type: 'persist-identity-ack', requestId: msg.requestId, ok: true })
          } catch (error) {
            sendIpc({
              type: 'persist-identity-ack',
              requestId: msg.requestId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
          return
        }

        if (msg.type === 'device-revoked') {
          this.options.vault.clear()
          if (this.target !== null) {
            const { workspaceId: _w, deviceId: _d, ...rest } = this.target
            this.target = { ...rest, mode: 'unpaired' }
          }
          this.options.onRevoked?.(msg.reason ?? 'device_revoked')
          return
        }

        if (msg.type === 'fatal') {
          settleReject(new Error(msg.message ?? 'desktop-host reported fatal error'))
        }
      })

      child.on('error', err => {
        settleReject(err)
      })

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null
          this.target = null
          const tunnel = this.proxyTunnel
          this.proxyTunnel = null
          if (tunnel !== null) void tunnel.close().catch(() => undefined)
        }
        if (!settled) {
          settleReject(
            new Error(
              `desktop-host exited prematurely (code=${String(code)}, signal=${String(signal)}): ${this.stderrTail.trim()}`,
            ),
          )
          return
        }
        if (!this.stopping) {
          this.options.onCrash?.({ code, signal, stderrTail: this.stderrTail })
        }
      })
    })
  }

  private async stopUnlocked(): Promise<void> {
    const tunnel = this.proxyTunnel
    this.proxyTunnel = null
    if (tunnel !== null) {
      await tunnel.close().catch(() => undefined)
    }
    const child = this.child
    if (child === null) return
    this.stopping = true
    this.target = null
    this.child = null

    await new Promise<void>(resolveStop => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolveStop()
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        finish()
      }, SHUTDOWN_TIMEOUT_MS)
      timer.unref()

      child.once('exit', () => {
        clearTimeout(timer)
        finish()
      })
      try {
        if (child.connected) child.send({ type: 'shutdown' } satisfies DesktopHostInbound)
        else child.kill('SIGTERM')
      } catch {
        clearTimeout(timer)
        finish()
      }
    })
  }
}
