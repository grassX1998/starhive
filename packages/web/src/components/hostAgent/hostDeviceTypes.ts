import type { SessionInfo, UpdateRecord } from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent } from 'react'

import type { ConnectionPhase } from '../../copy'
import type { ProjectMark } from '../ProjectStatusDot'

export type HostCanvasTabId = 'overview' | `task:${string}`

export interface HostDeviceOperations {
  connectionPhase: ConnectionPhase
  canWrite: boolean
  now: number
  availableVersion?: string
  update?: UpdateRecord
  ackedUpdate?: boolean
  gatewayUpdating?: boolean
  projectMarks?: Record<string, ProjectMark[]>
  suggestions?: readonly import('../../state/projects').ProjectSuggestion[]
  dismissedHints?: readonly string[]
  looseSessions?: readonly SessionInfo[]
  onOpenFolder?: () => void
  onAddProject?: (path: string) => void
  onDismissSuggestion?: (path: string) => void
  onStartTaskDraft?: (projectKey: string) => void
  onProjectMenu?: (event: ReactMouseEvent, projectKey: string) => void
  onDeviceInfo?: () => void
  onDeviceUpdate?: (version: string) => void
  onNewSession?: () => void
  onRunCommand?: () => void
  onActivateLoose?: (session: SessionInfo) => void
  onUnsupported?: (message: string) => void
}
