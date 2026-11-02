/**
 * Minimal structural DTOs the web client renders.
 *
 * These mirror the control-side contracts but are declared locally: the web
 * bundle must not runtime-import `@starhive/contracts` (that would pull zod into
 * the browser bundle and trip the D-4 external manifest check). Validation and
 * authority stay server-side in `@starhive/control/api`.
 *
 * v3 keeps the ToDo/task/device/scenario read models plus the P1 tty relay DTOs.
 * The old chat/transcript/review/memory/vault web facades were retired with the
 * native-direct conversation column.
 */

export interface DeviceView {
  readonly id: string
  readonly name: string
  readonly capabilities: Record<string, unknown>
  readonly lastSeenAt?: string
  readonly online: boolean
}

export interface AgentDefinitionView {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly runtime: 'dsh' | 'tty'
  readonly modelGroup?: string
  readonly tools: readonly string[]
  readonly deviceId: string
}

export interface RequestKeyView {
  readonly key: string
  readonly requestHash: string
  readonly callerScope: string
}

export interface TaskDtoView {
  readonly taskId: string
  readonly kind: 'job' | 'message'
  readonly runtime: 'dsh' | 'tty'
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
  readonly delivery: 'pending' | 'sent' | 'acked'
  readonly cancelRequested: boolean
  readonly stalled: boolean
  readonly attemptId?: string
  readonly requestKey: RequestKeyView
  readonly rootInteractionId: string
  readonly replyToTaskId?: string
  readonly dispatchTarget: { readonly agentDefId: string; readonly version: string; readonly deviceId: string }
  readonly principal: Record<string, unknown>
  readonly prompt: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface AttemptView {
  readonly attemptId: string
  readonly taskId: string
  readonly token: number
  readonly state: 'dispatched' | 'started' | 'finished'
  readonly createdAt: string
  readonly updatedAt: string
}

export interface TaskView {
  readonly task: TaskDtoView
  readonly origin: {
    readonly entry: 'direct' | 'relay' | 'tool_dispatch' | 'agent_message'
    readonly policyEntry: 'direct' | 'relay' | 'agent_message'
    readonly rootInteractionId: string
    readonly replyToTaskId?: string
  }
  readonly executionSnapshot: {
    readonly definitionVersion: string
    readonly inputSnapshotHash: string
    readonly resolvedTarget: {
      readonly kind: 'native_session' | 'new_session'
      readonly deviceId: string
      readonly sessionGeneration: string
      readonly nativeSessionId?: string
    }
    readonly frozenAt: string
  }
  readonly deadline?: string
  readonly attempt: AttemptView
  readonly attempts: readonly AttemptView[]
}

export type TodoStatus = 'proposed' | 'accepted' | 'rejected' | 'deferred' | 'dismissed'

export type TodoSubjectKind =
  | 'device'
  | 'agent'
  | 'scenario'
  | 'project'
  | 'roadmap'
  | 'review'
  | 'system'

export interface TodoProposalView {
  readonly id: string
  readonly subject: string
  readonly subjectKind: TodoSubjectKind
  readonly subjectId?: string
  /** Real Scenario association used by the v3 roadmap badge/filter. */
  readonly scenarioId?: string
  /** Flow reference; absent means "未关联 Flow". */
  readonly flowRef?: string
  /** Read-only delivered fact; never enters the decision state machine. */
  readonly delivered?: boolean
  readonly title: string
  readonly body: string
  readonly dedupKey: string
  readonly proposedAt: string
  readonly status: TodoStatus
  readonly decidedAt?: string
  readonly decidedBy?: string
  readonly promptSupplement?: string
  /** Tasks dispatched from this Todo; INV-2: Todo decisions never touch them. */
  readonly dispatchedTaskIds: readonly string[]
}

export interface ScenarioView {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly resourceRefs: readonly string[]
  readonly projectIds: readonly string[]
  readonly flowIds?: readonly string[]
  readonly createdAt: string
}

/**
 * Session-management Project (docs/21 §1.3): an independent organisation
 * bucket, not a Scenario component. Membership lives on the managed-session
 * projection (`projectId`), not on this row.
 */
export interface ProjectView {
  readonly id: string
  readonly name: string
  readonly createdAt?: string
}

export interface ProjectUpsertResultView {
  readonly project: ProjectView
  readonly created: boolean
}

/** One `sessions-managed/list` projection row (control `ManagedSession`). */
export interface ManagedSessionView {
  readonly sessionId: string
  /** DSH list ordering key (epoch ms). */
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  /** Last human prompt; `null` when the Host has no such fact. */
  readonly lastPromptAt: number | null
  readonly retainedBy: Readonly<Record<string, number>>
  readonly pinned: boolean
  readonly archived: boolean
  readonly projectId: string | null
  readonly restoredAt: string | null
  readonly unstarredAt: string | null
  /** `max(lastPromptAt ?? updatedAt, restoredAt, unstarredAt)`. */
  readonly effectiveActiveAt: number | null
  /** `effectiveActiveAt + 7 days`; `null` when not computable. */
  readonly autoArchiveAt: number | null
}

export interface SessionsManagedResultView {
  readonly sessions: readonly ManagedSessionView[]
}

export type ClockResetKindView = 'unstar' | 'restore'

export interface AuditRecordView {
  readonly id: number
  readonly actor: string
  readonly action: string
  readonly subject: string
  readonly detail?: unknown
  readonly createdAt: string
}

// ---------------------------------------------------------------------------
// Device v2 (WP10, oracle-plan §3.3/§4)
// ---------------------------------------------------------------------------

export type DeviceApprovalState = 'pending' | 'approved' | 'rejected' | 'revoked'
export type DeviceConnectionPhase = 'disconnected' | 'quarantined' | 'ready' | 'active'
export type DeviceMetricsState = 'missing' | 'fresh' | 'stale' | 'offline'
export type DeploymentStateView =
  | 'queued'
  | 'probing'
  | 'staging'
  | 'verifying'
  | 'installing'
  | 'activating'
  | 'awaiting_connection'
  | 'succeeded'
  | 'failed'
  | 'rolling_back'
  | 'rolled_back'
  | 'rollback_failed'
  | 'recovery_required'
  | 'awaiting_final_receipt'
export type CleanupStateView = 'confirmed' | 'pending' | 'unverified'
export type ToolAuthState = 'configured' | 'login_required' | 'unknown'
export type ToolModelConnectivity = 'untested' | 'verified' | 'failed'
export type AgentKindView = 'claude' | 'codex'
export type AgentOwnershipView = 'managed' | 'external' | 'isolated'
export type AgentSessionKindView = 'claude' | 'codex' | 'unknown'
export type AgentSessionStateView = 'running' | 'exited' | 'lost' | 'uncertain'
export type AgentOperationStatusView = 'pending' | 'succeeded' | 'failed' | 'uncertain'

export interface DeviceApprovalView {
  readonly state: DeviceApprovalState
  readonly revision: number
  readonly enrollmentId: string
  readonly requestedAt: string
  readonly decidedAt?: string
  readonly reason?: string
}

export interface DeviceIdentityView {
  readonly spkiSha256?: string
  readonly serial?: string
  readonly notAfter?: string
  readonly tlsVersion?: 'TLSv1.3'
}

/**
 * Public SSH registration facts were never rendered by the post-WP13 Device
 * page; the type and its API surface were removed with the four-field
 * enrollment form. mTLS identity stays in `DeviceIdentityView`.
 */
export interface DeviceConnectionView {
  readonly phase: DeviceConnectionPhase
  readonly connectedAt?: string
}

export interface DeviceDeploymentView {
  readonly operationId?: string
  readonly state: DeploymentStateView
  readonly releaseDigest?: string
  readonly rebootPersistent?: boolean
}

export interface CpuMetricsView {
  readonly status: 'ok' | 'warming' | 'unavailable'
  readonly logicalCpus?: number
  readonly usedPercent: number | null
  readonly reasonCode?: string
}

export interface MemoryMetricsView {
  readonly status: 'ok' | 'unavailable'
  readonly totalBytes: string | null
  readonly usedBytes: string | null
  readonly usedPercent: number | null
  readonly semantics?: string
}

export interface DiskMetricsView {
  readonly status: 'ok' | 'unavailable'
  readonly path: string
  readonly totalBytes: string | null
  readonly usedBytes: string | null
  readonly availableBytes: string | null
  readonly usedPercent: number | null
  readonly reasonCode?: string
}

export interface MetricsPayloadView {
  readonly cpu: CpuMetricsView
  readonly memory: MemoryMetricsView
  readonly disk: DiskMetricsView
}

export interface DeviceMetricsLatestView {
  readonly value: MetricsPayloadView
  readonly receivedAt: string
  readonly ageMs: number
}

export interface DeviceMetricsView {
  readonly state: DeviceMetricsState
  readonly latest: DeviceMetricsLatestView | null
}

export interface ToolStatusView {
  readonly kind: AgentKindView
  readonly version?: string
  readonly installed: boolean
  readonly authState: ToolAuthState
  readonly modelConnectivity: ToolModelConnectivity
  readonly checkedAt?: string
}

export interface DeviceV2View {
  readonly id: string
  readonly name: string
  readonly capabilities: Record<string, unknown>
  readonly lastSeenAt?: string
  readonly online: boolean
  readonly approval: DeviceApprovalView
  readonly identity: DeviceIdentityView
  readonly connection: DeviceConnectionView
  readonly dispatchable: boolean
  readonly deployment: DeviceDeploymentView
  readonly metrics: DeviceMetricsView
  readonly tools: readonly ToolStatusView[]
  /** Current identity generation; absent when the device never owned a key. */
  readonly identityGeneration?: number
  /** Admitted supervisor `/maintenance` readiness; absent means unknown. */
  readonly maintenanceReady?: boolean
}

export interface WorkspaceView {
  readonly id: string
  readonly deviceId: string
  readonly canonicalPath: string
  readonly displayPath: string
  readonly rootId: string
  readonly fsIdentity: { readonly dev: string; readonly ino: string }
  readonly lastUsedAt: string
}

export interface WorkspaceRootsView {
  readonly home: string | null
  readonly roots: readonly { readonly rootId: string; readonly path: string }[]
}

export interface WorkspaceListView {
  readonly workspaces: readonly WorkspaceView[]
}

export interface WorkspaceSelectView {
  readonly workspace: WorkspaceView
  readonly canonicalPath: string
  readonly rootId: string
  readonly pathChanged: boolean
}

export interface FsListEntryView {
  readonly name: string
  readonly canonicalPath: string
  readonly isSymlink: boolean
  readonly isGitRepository: boolean
}

export interface FsListView {
  readonly canonicalPath: string
  readonly parentPath: string | null
  readonly entries: readonly FsListEntryView[]
  readonly nextCursor?: string
}

export interface AgentPermissionsView {
  readonly view: boolean
  readonly input: boolean
  readonly resize: boolean
  readonly terminate: boolean
  readonly rename: boolean
}

export interface AgentSessionView {
  readonly id: string
  readonly deviceId: string
  readonly workspaceId: string
  readonly ownership: AgentOwnershipView
  readonly agentKind: AgentSessionKindView
  readonly instanceId?: string
  readonly agentDefinitionId?: string
  readonly definitionRevision?: string
  readonly socketId: string
  readonly sessionId: string
  readonly paneId: string
  readonly streamId: string
  readonly generation: number
  readonly sessionPath: string
  readonly paneCurrentPath: string
  readonly displayName: string
  readonly state: AgentSessionStateView
  readonly releaseDigest?: string
  readonly permissions: AgentPermissionsView
  readonly observedAt: string
}

export interface AgentListView {
  readonly agents: readonly AgentSessionView[]
  readonly observedAt: string
  readonly warnings: readonly unknown[]
}

export interface AgentOperationErrorView {
  readonly code: string
  readonly message: string
  readonly retryable?: boolean
}

export interface AgentOperationView {
  readonly operationId: string
  readonly deviceId: string
  readonly action: 'create' | 'terminate'
  readonly requestKey: string
  readonly instanceId: string
  readonly status: AgentOperationStatusView
  readonly session?: AgentSessionView
  readonly error?: AgentOperationErrorView
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ToolchainManifestView {
  readonly id: string
  readonly releaseDigest: string
  readonly createdAt?: string
  readonly target: { readonly os?: string; readonly arch?: string; readonly tmux?: string }
  readonly itemCount: number
}

export interface ToolchainManifestsView {
  readonly manifests: readonly ToolchainManifestView[]
  readonly defaultId: string
  /** Authoritative first-install target from the control bootstrap config. */
  readonly initialReleaseDigest?: string
}

// ---------------------------------------------------------------------------
// Enrollment tickets + one-shot reveal (WP04b/WP13)
// ---------------------------------------------------------------------------

export type EnrollmentTicketStateView = 'issued' | 'consumed' | 'expired' | 'revoked'

/** Public metadata only; the secret leaves only through the reveal route. */
export interface EnrollmentTicketCreatedView {
  readonly ticketId: string
  readonly expiresAt: string
  readonly state: EnrollmentTicketStateView
  readonly purpose: string
}

export interface EnrollmentTicketView {
  readonly ticketId: string
  readonly purpose: string
  readonly state: EnrollmentTicketStateView
  readonly expiresAt: string
  readonly createdAt?: string
  readonly claimId?: string
  readonly consumedAt?: string
  readonly revokedAt?: string
  readonly deviceId?: string
}

// ---------------------------------------------------------------------------
// Gateways (WP11)
// ---------------------------------------------------------------------------

export type GatewayStateView =
  | 'pending'
  | 'deploying'
  | 'ready'
  | 'upgrading'
  | 'unavailable'
  | 'failed'

export interface GatewayListenerView {
  readonly bind: string
  readonly port: number
  readonly routeId: string
  readonly service: 'bootstrap' | 'mtls'
  readonly target: { readonly host: string; readonly port: number }
}

export interface GatewayView {
  readonly id: string
  readonly deploymentMode: 'local-managed' | 'ssh-managed' | 'attached'
  readonly state: GatewayStateView
  readonly ownerControlInstanceId: string
  readonly routeId: string
  readonly listeners: readonly GatewayListenerView[]
  readonly limits: {
    readonly maxConnections: number
    readonly perConnectionBufferBytes: number
    readonly totalBufferBytes: number
  }
  readonly host?: string
  readonly sshUser?: string
  readonly sshPort?: number
  readonly currentReleaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly rebootPersistent?: boolean
  readonly lastCheckedAt?: string
  readonly errorCode?: string
  readonly updatedAt: string
}

export interface GatewayCheckView {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export interface GatewayStatusView {
  readonly gateway: GatewayView
  readonly state: 'ready' | 'failed' | 'unavailable'
  readonly releaseDigest?: string
  readonly rebootPersistent: boolean
  readonly checks: readonly GatewayCheckView[]
  readonly errorCode?: string
}

export interface DeploymentStepView {
  readonly name: string
  readonly state: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly code?: string
}

export interface DeploymentOperationView {
  readonly id: string
  readonly deviceId: string
  readonly kind: 'install' | 'upgrade' | 'rollback' | 'uninstall' | 'rotate-identity'
  readonly requestKey: string
  readonly state: DeploymentStateView
  readonly phase: string
  readonly phaseSeq?: number
  readonly cleanupState?: CleanupStateView
  readonly releaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly targetDigest?: string
  readonly expectedCurrentDigest?: string
  readonly purge?: boolean
  readonly rebootPersistent?: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly steps: readonly DeploymentStepView[]
  readonly error?: { readonly code: string; readonly message: string; readonly retryable?: boolean }
}

// ---------------------------------------------------------------------------
// tty / web-term (P1, docs/21 §4.4)
// ---------------------------------------------------------------------------

export type TtyAttachModeView = 'agent' | 'ops_shell'

export type TtyInputKeyView =
  | 'Enter'
  | 'BSpace'
  | 'Tab'
  | 'Escape'
  | 'Up'
  | 'Down'
  | 'Left'
  | 'Right'
  | 'Home'
  | 'End'
  | 'DC'
  | 'IC'
  | 'C-c'
  | 'C-d'

export interface TtyAgentView {
  readonly agentDefId: string
  readonly name: string
  readonly version: string
}

export interface TtyDeviceView {
  readonly id: string
  readonly name: string
  readonly online: boolean
  readonly ttyAgents: readonly TtyAgentView[]
}

export interface TtySessionView {
  readonly deviceId: string
  readonly deviceName: string
  readonly online: boolean
  readonly streamId: string
  readonly paneId?: string
  readonly generation: number
  readonly lastSeq?: number
  readonly mode?: TtyAttachModeView
  readonly attached: boolean
  readonly claimed: boolean
  readonly lastSeenAt?: string
}

export interface TtySessionsView {
  readonly devices: readonly TtyDeviceView[]
  readonly sessions: readonly TtySessionView[]
}

/**
 * Wire frame as the web client sees it. The server validates frames with the
 * contracts schema; this DTO mirrors only the fields web-term renders
 * (contracts must not be runtime-imported by the browser bundle, D-4).
 */
export interface TtyFrameView {
  readonly streamId: string
  readonly generation: number
  readonly paneId: string
  readonly seq: number
  readonly kind: 'output' | 'snapshot' | 'control' | 'exit'
  readonly data?: string
  readonly seqAtRequest?: number
  readonly windowFrames?: number
  readonly lines?: readonly string[]
  readonly truncated?: boolean
  readonly cursor?: { readonly x: number; readonly y: number; readonly alternateOn: boolean }
  readonly event?: 'attached' | 'detached' | 'control_transferred' | 'terminated' | 'gap'
  readonly inputGeneration?: number
  readonly fromSeq?: number
  readonly toSeq?: number
  readonly reason?: string
  readonly code?: number
}

export interface TtyAttachResultView {
  readonly attachId: string
  readonly deviceId: string
  readonly streamId: string
  readonly paneId: string
  readonly mode: TtyAttachModeView
  readonly generation: number
  readonly inputGeneration: number
  readonly connectionEpoch?: string
  readonly workspaceId?: string
  readonly agentSessionId?: string
  readonly permissions?: AgentPermissionsView
  readonly attachedAt: string
}

export interface TtyControlResultView {
  readonly action: 'acquire' | 'release'
  readonly streamId: string
  readonly generation: number
  readonly inputGeneration: number
  readonly connectionEpoch?: string
  readonly acquired?: true
  readonly released?: true
}

export interface TtyDetachResultView {
  readonly detached: boolean
  readonly streamId?: string
}

export interface TtyInputResultView {
  readonly accepted: true
  readonly generation: number
  readonly inputGeneration: number
}

export interface TtyTerminateResultView {
  readonly terminated: true
  readonly streamId: string
}

export interface TtyStreamResultView {
  readonly attachId: string
  readonly frames: readonly TtyFrameView[]
  readonly cursor?: string
  readonly reset: boolean
  readonly gap?: { readonly fromSeq: number; readonly toSeq: number }
  readonly generation: number
  readonly inputGeneration: number
  readonly attached: boolean
}

export type TtyInputOpView =
  | {
      readonly op: 'input'
      readonly data: string
      readonly generation?: number
      readonly inputGeneration?: number
    }
  | {
      readonly op: 'key'
      readonly key: TtyInputKeyView
      readonly generation?: number
      readonly inputGeneration?: number
    }
  | {
      readonly op: 'resize'
      readonly cols: number
      readonly rows: number
      readonly generation?: number
      readonly inputGeneration?: number
    }
  | {
      readonly op: 'snapshot'
      readonly generation?: number
      readonly inputGeneration?: number
    }
