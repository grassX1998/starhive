import type { SessionInfo } from '@starhive/protocol'

import { isApiError } from '../../api/client'
import { ConnectionError } from '../../conn/UiConnection'
import { apiErrorText, networkErrorText } from '../../copy'
import { readWorkspaces } from '../../state/persistence'
import { terminalKey } from '../../state/terminalKey'
import {
  createWorkspaceState,
  initialWorkspaceV2State,
  type WorkspaceState,
  type WorkspaceV2State,
} from '../../state/workspaceState'

export function humanError(error: unknown): string {
  if (error instanceof ConnectionError) return apiErrorText(0, error.code)
  if (isApiError(error)) return apiErrorText(error.status, error.code)
  return networkErrorText()
}

export function seedWorkspaceState(): WorkspaceV2State {
  try {
    const stored = readWorkspaces()
    const workspaces: Record<string, WorkspaceState> = {}
    for (const [key, scene] of Object.entries(stored)) {
      workspaces[key] = createWorkspaceState(scene)
    }
    return { ...initialWorkspaceV2State, workspaces }
  } catch {
    return initialWorkspaceV2State
  }
}

export function findSessionByKey(
  state: WorkspaceV2State,
  key: string,
): { deviceId: string; session: SessionInfo } | undefined {
  for (const [deviceId, snapshot] of Object.entries(state.sessions)) {
    for (const session of snapshot.sessions) {
      if (terminalKey(deviceId, session.name) === key) return { deviceId, session }
    }
  }
  return undefined
}
