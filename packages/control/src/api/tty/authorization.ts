/**
 * Policy/audit adapters for the tty surface.
 *
 * Authorization decisions remain data produced by `PolicyService`; this module
 * only standardizes the deny error shape and the audited transaction wrapper.
 */
import type { Principal } from '@starhive/contracts'
import { principalActor as principalActorOf, type Decision } from '../../core/policy/index.js'
import type { TtyApiOptions } from './types.js'
import { TtyApiError } from './types.js'

/** Write one tty audit row inside its own store transaction. */
export function auditTty(
  store: TtyApiOptions['store'],
  principal: Principal,
  action: string,
  subject: string,
  detail: Record<string, unknown>,
): void {
  store.withTx(() => {
    store.audit(principalActorOf(principal), action, subject, detail)
  })
}

/** Project a policy denial into the stable tty failure shape. */
export function ttyPolicyDenied(decision: Decision, action: string): TtyApiError {
  return new TtyApiError('policy_denied', decision.reason, {
    code: decision.code ?? 'POLICY_DENIED',
    action,
  })
}
