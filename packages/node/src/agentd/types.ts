/**
 * node-agentd public types (docs/21 §1.2, §4.4).
 *
 * node-agentd is the **only owner of tmux lifecycle**: it reconciles declared
 * agent instances against observed tmux sessions, persists the
 * instance ↔ definition revision ↔ socket/session/pane/generation binding, and
 * reports lost/isolated sessions. It never bridges terminal bytes.
 *
 * @module @starhive/node/agentd/types
 */
import type { EnvelopeOfType, EnvelopeType } from '@starhive/contracts'

/** Automatic recreation policy for a binding whose tmux session disappeared. */
export type AgentdRestartPolicy = 'manual' | 'restart'

/** State of a persisted binding after reconciliation. */
export type AgentInstanceState = 'claimed' | 'lost'

/** One desired tty agent instance, declared by config or a control message. */
export interface AgentInstanceDeclaration {
  /** Stable instance key (`inst_...` is control's choice; agentd treats it as opaque). */
  instanceId: string
  /** AgentDefinition id (`agt_...`) frozen at provisioning time. */
  agentDefinitionId: string
  /** Definition revision (version or snapshot hash) frozen at provisioning time. */
  definitionRevision: string
  /** tmux session name; conventionally `starhive-<instanceId>`. */
  sessionName: string
  /** Optional TUI command started as the session's first process. */
  command?: string
}

/** Persisted binding: what agentd believes it owns on a given tmux socket. */
export interface AgentInstanceBinding {
  instanceId: string
  agentDefinitionId: string
  definitionRevision: string
  /** tmux selector value (`-L` name or `-S` path); kept for compatibility. */
  socket: string
  /** Configured socket identity (`managed` by default); part of stream identity. */
  socketId?: string
  sessionName: string
  /** Observed tmux session id (`$0`); absent until provisioned/claimed. */
  sessionId?: string
  /** Observed tmux pane id (`%0`); absent until provisioned/claimed. */
  paneId?: string
  /** Bridge↔control epoch; increments whenever the session is recreated. */
  generation: number
  state: AgentInstanceState
  /** Frozen creation inputs (WP07); absent on legacy rows. */
  agentKind?: 'claude' | 'codex'
  workspaceId?: string
  canonicalPath?: string
  fsDev?: string
  fsIno?: string
  templateVersion?: string
  releaseDigest?: string
  updatedAt: string
}

/** Durable provision/terminate intent, keyed by the control requestKey. */
export type AgentIntentAction = 'create' | 'terminate'
export type AgentIntentState =
  | 'pending'
  | 'creating'
  | 'succeeded'
  | 'failed'
  | 'uncertain'

export interface AgentCommandIntent {
  requestKey: string
  operationId: string
  requestHash: string
  action: AgentIntentAction
  instanceId: string
  state: AgentIntentState
  sessionName?: string
  socket?: string
  socketId?: string
  workspaceId?: string
  canonicalPath?: string
  fsDev?: string
  fsIno?: string
  agentKind?: 'claude' | 'codex'
  templateVersion?: string
  releaseDigest?: string
  /** Serialized `AgentResultPayload`; replayed without a second side effect. */
  resultJson?: string
  createdAt: string
  updatedAt: string
}

/** One observed tmux session with its panes. */
export interface ObservedSession {
  sessionName: string
  sessionId: string
  paneIds: string[]
}

/** A `starhive-*` session that no binding owns. Never claimed, never deleted. */
export interface IsolatedSession {
  socket: string
  sessionName: string
  sessionId: string
  firstSeenAt: string
  updatedAt: string
}

/** Result of one desired↔observed reconciliation pass. */
export interface ReconcileReport {
  claimed: AgentInstanceBinding[]
  lost: AgentInstanceBinding[]
  restarted: AgentInstanceBinding[]
  /** Declarations with no binding at all (manual policy: nothing was created). */
  missing: AgentInstanceDeclaration[]
  isolated: IsolatedSession[]
}

/** Minimal envelope surface node-agentd needs from node-core (unused by M3 paths). */
export interface AgentdCore {
  readonly config: {
    readonly deviceId: string
    readonly databasePath: string
  }
  send(draft: {
    type: EnvelopeType
    payload: EnvelopeOfType<EnvelopeType>['payload']
  }): unknown
}

/** Logger surface; bridged to Cordis in the plugin entry and silenced in tests. */
export interface AgentdLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** tmux adapter seam: tests inject an in-memory observer. */
export interface AgentdTmux {
  listSessions(): ObservedSession[]
  createSession(declaration: AgentInstanceDeclaration): ObservedSession
}

export interface NodeAgentdOptions {
  core?: AgentdCore
  tmux?: AgentdTmux
  /** tmux server socket (`tmux -L <socket>`); default `starhive`. */
  socket?: string
  /** Home directory for the agentd database; defaults to node-core's db directory. */
  home?: string
  /** Agentd SQLite path; defaults to `<home>/agentd.db`. */
  databasePath?: string
  /** Prefix that marks a session as belonging to starhive (default `starhive-`). */
  sessionPrefix?: string
  restartPolicy?: AgentdRestartPolicy
  /** Desired instances from config. */
  instances?: readonly AgentInstanceDeclaration[]
  /** Static Resource list reported by config (M3 minimal). */
  resources?: readonly Record<string, unknown>[]
  logger?: AgentdLogger
}
