/**
 * Public types for the vaultsvc domain (docs/21 §1.1, §4.5).
 *
 * vaultsvc is the control-side L2/L3 seam: policy decides *whether* a Task may
 * ask, the vault provider decides *how* the secret is delivered. Neither side
 * stores plaintext in control tables (INV-5, D-7).
 *
 * @module @starhive/control/vaultsvc/types
 */
import type {
  AttemptId,
  CredentialId,
  GrantId,
  Principal,
  TaskId,
  TaskStatus,
  VaultCredentialDto,
  VaultCredentialKind,
  VaultDeliveryForm,
  VaultGrantDto,
  VaultIssueResult,
  VaultProxyInput,
  VaultProxyResult,
  VaultPutInput,
} from '@starhive/contracts'
import type { LocalVaultProvider } from '@starhive/vault'
import type { Decision, GrantRecord, IssueGrantRequest } from '../core/policy/index.js'
import type { StoreService } from '../core/store/index.js'

/** Locked-vault behavior for Tasks that need a Grant (docs/21 §4.5). */
export const VAULT_LOCK_POLICIES = ['wait', 'fail'] as const
export type VaultLockPolicy = (typeof VAULT_LOCK_POLICIES)[number]

/** Narrow policy surface vaultsvc needs (PolicyService in production). */
export interface VaultPolicyPort {
  authorize(principal: Principal, action: string, scope: unknown): Decision
  issue(request: IssueGrantRequest): GrantRecord
  consume(grantId: GrantId, attemptId: string): GrantRecord
  revoke(grantId: GrantId, reason?: string): GrantRecord
}

/** A terminal Task observed through the tasks port. */
export interface VaultTaskTerminal {
  readonly taskId: TaskId
  readonly status: TaskStatus
}

/**
 * Narrow tasks surface: unlock resumes deferred work and re-runs the stalled
 * sweep; terminal events clean up waiting rows for Tasks that already ended.
 */
export interface VaultTasksPort {
  sweepStalled(now?: Date): TaskId[]
  onTaskTerminal?(listener: (task: VaultTaskTerminal) => void): () => void
}

export interface VaultServiceOptions {
  readonly store: StoreService
  readonly policy: VaultPolicyPort
  /** M4 assembles the local B′ provider in-process. */
  readonly provider: LocalVaultProvider
  /** Defaults to `wait`: never silently degrade a credential-requiring Task. */
  readonly lockPolicy?: VaultLockPolicy
  readonly tasks?: VaultTasksPort
  readonly now?: () => number
}

export interface IssueCapabilityInput {
  readonly credId: CredentialId
  readonly subject?: string
  readonly scope?: Record<string, unknown>
  readonly uses: number
  readonly expiresAt: string
  readonly attemptId: AttemptId
  readonly taskId?: TaskId
}

export interface ResumeDeferredReport {
  readonly resumed: number
  readonly failed: number
  readonly remaining: number
  /** Tasks re-swept for stalled dispatch after unlock (may be 0). */
  readonly stalled: number
}

export interface VaultServiceStatus {
  readonly unlocked: boolean
  readonly credentialCount: number
  readonly activeGrants: number
  readonly waitingTasks: number
  readonly readProbeDetections: number
}

/** Delivery form implied by a credential kind (docs/16 §2.3). */
export function deliveryFormForKind(kind: VaultCredentialKind): VaultDeliveryForm {
  switch (kind) {
    case 'high':
      return 'proxy'
    case 'low':
      return 'env_injection'
    case 'token':
      return 'short_lived'
  }
}

export type {
  VaultCredentialDto,
  VaultGrantDto,
  VaultIssueResult,
  VaultProxyInput,
  VaultProxyResult,
  VaultPutInput,
}
