/**
 * Workspace registration and filesystem listing handlers.
 *
 * @module @starhive/control/devices/api/workspaces
 */
import type { FsListEntry, WorkspaceDto } from '@starhive/contracts'
import type { DeviceService } from '../service.js'
import { requireRelay, requireV2, type Authorize } from './access.js'
import { fsListSchema, parse, workspaceListSchema, workspaceSelectSchema } from './schemas.js'
import type { DeviceRelayPort } from './types.js'

export interface WorkspaceDeps {
  readonly devices: DeviceService
  readonly relay: DeviceRelayPort | undefined
  readonly authorize: Authorize
}

export function workspaceRoots(deps: WorkspaceDeps, payload: unknown): unknown {
  const input = parse(workspaceListSchema, payload, 'workspaces/roots')
  deps.authorize('fs.list')
  requireV2(deps.devices, input.deviceId)
  return deps.devices.getWorkspaceRoots(input.deviceId)
}

export function workspaceList(
  deps: WorkspaceDeps,
  payload: unknown,
): { workspaces: ReturnType<DeviceService['listWorkspaces']> } {
  const input = parse(workspaceListSchema, payload, 'workspaces/list')
  deps.authorize('fs.list')
  requireV2(deps.devices, input.deviceId)
  return { workspaces: deps.devices.listWorkspaces(input.deviceId) }
}

/**
 * Resolve a remote path (`realpath` + dev/ino) and persist the workspace.
 *
 * A previously recorded workspace whose filesystem identity changed is
 * reported as `pathChanged` while the fresh identity is stored; the next
 * `agents/list` re-checks it on the node and may still answer `PATH_CHANGED`.
 */
export async function workspaceSelect(
  deps: WorkspaceDeps,
  payload: unknown,
): Promise<{
  workspace: WorkspaceDto
  canonicalPath: string
  rootId: string
  pathChanged: boolean
}> {
  const input = parse(workspaceSelectSchema, payload, 'workspaces/select')
  deps.authorize('fs.list', { deviceId: input.deviceId })
  requireV2(deps.devices, input.deviceId)
  const relay = requireRelay(deps.relay)

  const resolved = await relay.query(input.deviceId, {
    op: 'workspace.resolve',
    path: input.path,
  })
  const existing = deps.devices
    .listWorkspaces(input.deviceId)
    .find((workspace) => workspace.canonicalPath === resolved.canonicalPath)
  const pathChanged =
    existing !== undefined &&
    (existing.fsIdentity.dev !== resolved.fsIdentity.dev ||
      existing.fsIdentity.ino !== resolved.fsIdentity.ino)
  const workspace = deps.devices.recordWorkspace({
    deviceId: input.deviceId,
    canonicalPath: resolved.canonicalPath,
    displayPath: input.path,
    rootId: resolved.rootId,
    fsIdentity: resolved.fsIdentity,
  })
  return {
    workspace,
    canonicalPath: resolved.canonicalPath,
    rootId: resolved.rootId,
    pathChanged,
  }
}

export async function fsList(deps: WorkspaceDeps, payload: unknown): Promise<{
  canonicalPath: string
  parentPath: string | null
  entries: FsListEntry[]
  nextCursor?: string
}> {
  const input = parse(fsListSchema, payload, 'fs/list')
  deps.authorize('fs.list', { deviceId: input.deviceId })
  requireV2(deps.devices, input.deviceId)
  const relay = requireRelay(deps.relay)
  const result = await relay.query(input.deviceId, {
    op: 'fs.list',
    path: input.path,
    showHidden: input.showHidden ?? false,
    limit: input.limit ?? 100,
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  })
  return {
    canonicalPath: result.canonicalPath,
    parentPath: result.parentPath,
    entries: result.entries,
    ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
  }
}
