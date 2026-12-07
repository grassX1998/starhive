import type { PeerDirectoryEntry } from '@starhive/protocol'

import type { Logger } from '../log.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { MtlsPeerPool, type PeerPoolCallbacks } from './peerPool.js'

export interface CreateWorkspacePeerPoolOptions {
  selfDeviceId: string
  workspace: WorkspaceRuntime | null
  callbacks: PeerPoolCallbacks
  resolveEndpoint?: (entry: PeerDirectoryEntry) => { host: string; port: number } | null
  logger: Logger
  syncInitialDirectory?: boolean
}

/**
 * 统一构造挂载 Workspace 零信任证书校验与同步回调的 `MtlsPeerPool`
 * （供 `LocalWebService` 与无本地 Web 的独立 Subtask/Sync 池共用）。
 */
export function createWorkspacePeerPool(options: CreateWorkspacePeerPoolOptions): MtlsPeerPool {
  const { workspace } = options
  const callbacks: PeerPoolCallbacks =
    workspace !== null
      ? {
          ...options.callbacks,
          onPeerConnected: peerId => {
            options.callbacks.onPeerConnected?.(peerId)
            void workspace.onPeerConnected(peerId).catch(() => undefined)
          },
          onWorkspaceSync: (peerId, msg) => {
            options.callbacks.onWorkspaceSync?.(peerId, msg)
            void workspace.handleSyncMessage(peerId, msg).catch(() => undefined)
          },
          onRevokeProof: (peerId, proofHeader) =>
            workspace.applySelfRevokeProofHeader(peerId, proofHeader),
        }
      : options.callbacks

  const pool = new MtlsPeerPool({
    selfDeviceId: options.selfDeviceId,
    getTls: () => workspace?.tlsMaterial ?? null,
    isRevoked: id => workspace?.isRevoked(id) ?? false,
    ...(workspace !== null
      ? {
          verifyServerCert: (expectedDeviceId, cert) =>
            workspace.verifyPeerCert(cert, expectedDeviceId) !== undefined,
        }
      : {}),
    callbacks,
    ...(options.resolveEndpoint !== undefined ? { resolveEndpoint: options.resolveEndpoint } : {}),
    logger: options.logger,
  })

  if (options.syncInitialDirectory !== false && workspace !== null) {
    pool.syncDirectory(workspace.toPeerDirectoryDocument())
  }
  return pool
}
