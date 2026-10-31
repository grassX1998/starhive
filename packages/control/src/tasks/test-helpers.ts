/**
 * Fixtures shared by tasks-domain tests (not product code).
 *
 * Deliberately does not import `core/store/test-helpers`: dependency-cruiser
 * D-5 only exempts `*.test.ts` from public-entry imports, and this fixture is
 * a normal source file. The temp-home lifecycle is therefore local.
 *
 * @module @starhive/control/tasks/test-helpers
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach } from 'vitest'
import {
  deviceIdSchema,
  newAgentId,
  newConversationId,
  receiptEvidenceSchema,
  requestKeySchema,
  type DeviceId,
  type DispatchTarget,
  type EnvelopeOfType,
  type LegalTransition,
  type PeerPolicy,
  type Principal,
  type ReceiptEvidence,
  type RequestKey,
} from '@starhive/contracts'
import { StoreService } from '../core/store/index.js'
import type { DeliveryEvent } from '../transport/index.js'
import {
  TaskService,
  type TaskPolicy,
  type TaskServiceOptions,
  type TargetResolver,
} from './index.js'
import type {
  ReceiptInput,
  SubmitInput,
  SubmitResult,
  TaskTransport,
  TaskView,
} from './types.js'

export const TEST_DEVICE_ID: DeviceId = deviceIdSchema.parse('dev_testnode')
export const OTHER_DEVICE_ID: DeviceId = deviceIdSchema.parse('dev_othernode')
export const NOW = Date.parse('2026-01-02T03:04:05.000Z')
export const LATER = Date.parse('2026-01-02T04:04:05.000Z')
export const HASH_A = 'a'.repeat(64)
export const HASH_B = 'b'.repeat(64)

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

export function tempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'starhive-control-tasks-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function openStore(home: string): StoreService {
  const store = new StoreService({ home })
  cleanups.push(() => store.close())
  return store
}

export interface PolicyCall {
  readonly principal: Principal
  readonly action: string
  readonly scope: unknown
}

export interface FakePolicyOptions {
  readonly allowed?: boolean
  /** Run inside the fake authorize; used to prove tasks calls it outside a tx. */
  readonly onAuthorize?: () => void
  readonly reason?: string
}

export function makePolicy(options: FakePolicyOptions = {}): {
  policy: TaskPolicy
  calls: PolicyCall[]
} {
  const calls: PolicyCall[] = []
  const policy: TaskPolicy = {
    authorize(principal, action, scope) {
      calls.push({ principal, action, scope })
      options.onAuthorize?.()
      return {
        allowed: options.allowed ?? true,
        action,
        reason: options.reason ?? 'test decision',
      }
    },
  }
  return { policy, calls }
}

export type InboundHandler = (
  envelope: EnvelopeOfType<'task.receipt'>,
) => void | Promise<void>

export interface FakeTransport extends TaskTransport {
  onInbound(
    type: 'task.receipt',
    handler: InboundHandler,
  ): () => void
  readonly drains: number[]
  readonly unsubscribes: number[]
  readonly deliveryUnsubscribes: number[]
  /** Approval epoch reported for new v2 authoring. */
  admissionRevision: number
  inbound(): InboundHandler | undefined
  /** Push one transport delivery observation to the subscribed service. */
  emitDelivery(event: DeliveryEvent): void
}

export function makeTransport(): FakeTransport {
  const drains: number[] = []
  const unsubscribes: number[] = []
  const deliveryUnsubscribes: number[] = []
  let handler: InboundHandler | undefined
  let deliveryListener: ((event: DeliveryEvent) => void) | undefined
  return {
    drains,
    unsubscribes,
    deliveryUnsubscribes,
    admissionRevision: 7,
    drain() {
      drains.push(Date.now())
      return Promise.resolve({ sent: 0, failed: 0 })
    },
    getAdmissionRevision(_deviceId) {
      return 7
    },
    onInbound(_type, next) {
      handler = next
      return () => {
        unsubscribes.push(Date.now())
        handler = undefined
      }
    },
    onDelivered(listener) {
      deliveryListener = listener
      return () => {
        deliveryUnsubscribes.push(Date.now())
        deliveryListener = undefined
      }
    },
    inbound() {
      return handler
    },
    emitDelivery(event) {
      deliveryListener?.(event)
    },
  }
}

export interface HarnessOptions {
  readonly home?: string
  readonly store?: StoreService
  readonly policy?: TaskPolicy
  readonly targetResolver?: TargetResolver
  readonly now?: number
}

export interface Harness {
  readonly store: StoreService
  readonly policy: TaskPolicy
  readonly transport: FakeTransport
  readonly service: TaskService
  readonly options: TaskServiceOptions
}

export function makeService(
  options: HarnessOptions = {},
): Harness {
  const store = options.store ?? openStore(options.home ?? tempHome())
  const policy = options.policy ?? makePolicy().policy
  const transport = makeTransport()
  const serviceOptions: TaskServiceOptions = {
    store,
    policy,
    transport,
    now: () => options.now ?? NOW,
    ...(options.targetResolver === undefined
      ? {}
      : { targetResolver: options.targetResolver }),
  }
  const service = new TaskService(serviceOptions)
  service.start()
  return { store, policy, transport, service, options: serviceOptions }
}

export const WEB_PRINCIPAL: Principal = { kind: 'web_user', userId: 'user-1' }
export const OTHER_WEB_PRINCIPAL: Principal = { kind: 'web_user', userId: 'user-2' }
export const MAINAGENT_PRINCIPAL: Principal = {
  kind: 'mainagent_session',
  conversationId: newConversationId(),
}
export const AGENT_PRINCIPAL: Principal = {
  kind: 'agent',
  agentId: newAgentId(),
}

export function dispatchTarget(
  overrides: Partial<DispatchTarget> = {},
): DispatchTarget {
  return {
    agentDefId: overrides.agentDefId ?? newAgentId(),
    version: overrides.version ?? 'v1',
    deviceId: overrides.deviceId ?? TEST_DEVICE_ID,
  }
}

export function requestKey(
  key = 'key-1',
  requestHash = HASH_A,
  callerScope = 'scope-1',
): RequestKey {
  return requestKeySchema.parse({ key, requestHash, callerScope })
}

export function peerPolicy(): PeerPolicy {
  const conversationId = newConversationId()
  const target = newAgentId()
  return {
    deliverableConversations: [conversationId],
    wakeableTargets: [target],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: ['summary'], maxBytes: 1024 },
  }
}

export function submitInput(overrides: Partial<SubmitInput> = {}): SubmitInput {
  return {
    entry: 'direct',
    principal: WEB_PRINCIPAL,
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: dispatchTarget(),
    prompt: 'do the thing',
    requestKey: requestKey(),
    ...overrides,
  }
}

export function createTask(
  service: TaskService,
  overrides: Partial<SubmitInput> = {},
): SubmitResult {
  return service.submit(submitInput(overrides))
}

export function receiptInput(
  view: TaskView,
  evidence: ReceiptEvidence,
  extra: { token?: number; attemptId?: TaskView['attempt']['attemptId'] } = {},
): ReceiptInput {
  return {
    taskId: view.task.taskId,
    attemptId: extra.attemptId ?? view.attempt.attemptId,
    evidence,
    ...(extra.token === undefined ? {} : { token: extra.token }),
  }
}

/** Receipt evidence matching one legal transition row (resolution rows excluded). */
export function receiptEvidenceFor(
  row: LegalTransition,
): ReceiptEvidence | undefined {
  switch (row.evidence) {
    case 'receipt.started':
      return receiptEvidenceSchema.parse({ kind: 'started' })
    case 'receipt.result':
      if (row.to !== 'succeeded' && row.to !== 'failed') return undefined
      return receiptEvidenceSchema.parse({
        kind: 'result',
        outcome: row.to,
        artifacts: [],
      })
    case 'receipt.stop':
      return receiptEvidenceSchema.parse({ kind: 'stop', source: 'llm_turn_aborted' })
    case 'cancel.before_execution':
      return receiptEvidenceSchema.parse({ kind: 'cancel_before_execution' })
    case 'uncertainty':
      return receiptEvidenceSchema.parse({ kind: 'uncertainty' })
    case 'resolution':
      return undefined
  }
}

/** Drive a fresh Task into one of the pre-terminal states used by the matrix. */
export function taskInState(
  service: TaskService,
  state: 'queued' | 'running' | 'uncertain',
  overrides: Partial<SubmitInput> = {},
): TaskView {
  const created = createTask(service, overrides).task
  if (state === 'queued') return created
  const started = service.receiveReceipt(
    receiptInput(created, { kind: 'started' }),
  )
  if (!started.applied || started.task === undefined) {
    throw new Error('fixture failed to start task')
  }
  if (state === 'running') return started.task
  const uncertain = service.receiveReceipt(
    receiptInput(started.task, { kind: 'uncertainty' }),
  )
  if (!uncertain.applied || uncertain.task === undefined) {
    throw new Error('fixture failed to make task uncertain')
  }
  return uncertain.task
}
