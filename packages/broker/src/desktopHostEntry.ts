/**
 * Electron 桌面壳专用 `ELECTRON_RUN_AS_NODE=1` 纯 JS 入口（零 `node-pty`/`tmux` 依赖）。
 * 独立构建为单文件 `resources/host/desktop-host.mjs`。
 */
import { randomBytes } from 'node:crypto'

import type { ClientMode } from '@starhive/protocol'

import { createDesktopHost, type DesktopHostHandle } from './mesh/desktopHost.js'
import type { DeviceIdentity } from './workspace/crypto.js'

const PERSIST_ACK_TIMEOUT_MS = 10_000

export type DesktopHostIpcInbound =
  | {
      type: 'desktop-init'
      root: string
      webDir: string
      version: string
      secret: string
      identity?: DeviceIdentity
      localBrokerAvailable?: boolean
      requirePersistAck?: boolean
    }
  | { type: 'persist-identity-ack'; requestId: string; ok: boolean; error?: string }
  | { type: 'shutdown' }

export type DesktopHostIpcOutbound =
  | { type: 'starting' }
  | {
      type: 'ready'
      port: number
      origin: string
      mode: ClientMode
      workspaceId?: string
      deviceId?: string
    }
  | { type: 'persist-identity'; requestId: string; identity: DeviceIdentity }
  | { type: 'device-revoked'; reason: string }
  | { type: 'shutdown-complete' }
  | { type: 'fatal'; message: string }

/** Electron `ELECTRON_RUN_AS_NODE=1` 子进程标准入口：严格执行单次 IPC 握手并管理生命周期。 */
export function runDesktopHostIpcProcess(): void {
  if (typeof process.send !== 'function') {
    process.stderr.write('desktop-host requires a Node IPC channel\n')
    process.exit(1)
  }

  let initialized = false
  let host: DesktopHostHandle | null = null
  const pendingPersist = new Map<
    string,
    { resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >()

  const send = (msg: DesktopHostIpcOutbound): void => {
    process.send?.(msg)
  }

  const clearPendingPersist = (reason: string): void => {
    for (const entry of pendingPersist.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pendingPersist.clear()
  }

  const shutdown = async (): Promise<void> => {
    clearPendingPersist('desktop-host shutting down')
    try {
      await host?.close()
    } finally {
      host = null
      send({ type: 'shutdown-complete' })
      process.exit(0)
    }
  }

  process.on('disconnect', () => {
    clearPendingPersist('IPC channel disconnected')
    void host?.close().finally(() => process.exit(0))
  })

  process.on('message', (raw: unknown) => {
    const msg = raw as Partial<DesktopHostIpcInbound> | null
    if (msg === null || typeof msg !== 'object') return

    if (msg.type === 'shutdown') {
      void shutdown()
      return
    }

    if (msg.type === 'persist-identity-ack' && typeof msg.requestId === 'string') {
      const pending = pendingPersist.get(msg.requestId)
      if (pending === undefined) return
      pendingPersist.delete(msg.requestId)
      clearTimeout(pending.timer)
      if (msg.ok === true) {
        pending.resolve()
      } else {
        pending.reject(new Error(msg.error ?? 'failed to persist identity in OS keychain'))
      }
      return
    }

    if (msg.type === 'desktop-init') {
      if (initialized) {
        send({ type: 'fatal', message: 'duplicate desktop-init rejected' })
        process.exit(1)
      }
      initialized = true
      if (
        typeof msg.root !== 'string' ||
        typeof msg.webDir !== 'string' ||
        typeof msg.version !== 'string' ||
        typeof msg.secret !== 'string'
      ) {
        send({ type: 'fatal', message: 'invalid desktop-init payload' })
        process.exit(1)
      }
      const requireAck = msg.requirePersistAck === true
      void createDesktopHost({
        root: msg.root,
        webDir: msg.webDir,
        version: msg.version,
        desktopSecret: msg.secret,
        ...(msg.identity !== undefined ? { initialIdentity: msg.identity } : {}),
        isLocalBrokerAvailable: () => msg.localBrokerAvailable === true,
        onPersistIdentity: async identity => {
          const requestId = randomBytes(12).toString('hex')
          if (!requireAck) {
            send({ type: 'persist-identity', requestId, identity })
            return
          }
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              pendingPersist.delete(requestId)
              reject(new Error('persist-identity-ack timed out'))
            }, PERSIST_ACK_TIMEOUT_MS)
            timer.unref()
            pendingPersist.set(requestId, { resolve, reject, timer })
            send({ type: 'persist-identity', requestId, identity })
          })
        },
        onSelfRevoked: reason => send({ type: 'device-revoked', reason }),
      })
        .then(created => {
          host = created
          const rt = created.getWorkspaceRuntime()
          send({
            type: 'ready',
            port: created.port,
            origin: created.origin,
            mode: created.getMode(),
            ...(rt !== null ? { workspaceId: rt.workspaceId, deviceId: rt.deviceId } : {}),
          })
        })
        .catch((error: unknown) => {
          send({
            type: 'fatal',
            message: error instanceof Error ? error.message : String(error),
          })
          process.exit(1)
        })
    }
  })

  send({ type: 'starting' })
}

const isEntryRun =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('desktop-host.mjs') ||
    process.argv[1].endsWith('desktopHostEntry.js') ||
    process.argv[1].endsWith('desktopHostEntry.ts'))

if (isEntryRun && typeof process.send === 'function') {
  runDesktopHostIpcProcess()
}
