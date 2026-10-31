/**
 * Detached uninstall capsule transport (gateway-plan §7.6, WP10).
 *
 * Only the final durable `maintenance.result` (plus the awaiting-receipt event)
 * leaves the capsule. The certificate is the copied original identity; no new
 * generation, rotation or promotion is performed. A lost ack leaves the durable
 * outbox row unacked so `--resume-uninstall` can resend the same result.
 *
 * @module @starhive/node/supervisor/capsule-transport
 */
import { join } from 'node:path'
import {
  maintenanceEventPayloadSchema,
  maintenanceResultPayloadSchema,
  type MaintenanceResultPayload,
  type OtaOperationState,
} from '@starhive/contracts'
import { MaintenanceClient } from './maintenance-client.js'
import type { OperationResult } from './operations.js'
import { SupervisorStore } from './state-store.js'
import {
  createDefaultUninstallHost,
  runUninstallCapsule,
  type UninstallHost,
} from './uninstall.js'
import { readUninstallPlan, type UninstallPlan } from './uninstall-plan.js'

const ACK_TIMEOUT_MS = 60_000
const READY_TIMEOUT_MS = 20_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function resultPayload(plan: UninstallPlan, result: OperationResult): MaintenanceResultPayload {
  return maintenanceResultPayloadSchema.parse({
    operationId: plan.operationId,
    requestHash: plan.requestHash,
    kind: 'uninstall',
    status: result.status,
    phase: result.phase,
    phaseSeq: result.phaseSeq ?? 0,
    currentDigest: result.currentDigest ?? null,
    stateVersion: result.stateVersion ?? 0,
    identityGeneration: result.identityGeneration ?? plan.identityGeneration,
    cleanupState: result.cleanupState ?? 'pending',
    ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
    ...(result.detail === undefined ? {} : { detail: result.detail }),
    completedAt: new Date().toISOString(),
  })
}

/** Run/finish the capsule and wait for control to acknowledge the result. */
export async function sendCapsuleResult(input: {
  readonly plan: UninstallPlan
  readonly host: UninstallHost
}): Promise<number> {
  const { plan, host } = input
  const store = new SupervisorStore({
    path: join(plan.paths.capsuleDir, 'state', 'capsule.db'),
  })
  const client = new MaintenanceClient({
    serverUrl: plan.identity.serverUrl,
    tls: {
      caPath: join(plan.paths.identityDir, 'ca.crt'),
      certPath: join(plan.paths.identityDir, 'device.crt'),
      keyPath: join(plan.paths.identityDir, 'device.key'),
      controlSpkiSha256: plan.identity.controlSpkiSha256,
    },
    deviceId: plan.identity.deviceId,
    enrollmentId: plan.identity.enrollmentId,
    bootId: plan.identity.bootId,
    releaseDigest: plan.identity.releaseDigest,
    supervisorVersion: plan.identity.supervisorVersion,
    maintenanceEpoch: plan.identity.maintenanceEpoch,
    store,
    heartbeatIntervalMs: 0,
  })
  let messageId: string | undefined
  const phaseSeq = plan.resultPhaseSeq
  const sendEvent = (phase: OtaOperationState, seq: number, detail?: string): void => {
    if (!client.isReady) return
    const payload = maintenanceEventPayloadSchema.parse({
      operationId: plan.operationId,
      requestHash: plan.requestHash,
      kind: 'uninstall',
      phase,
      phaseSeq: seq,
      currentDigest: null,
      stateVersion: 0,
      identityGeneration: plan.identityGeneration,
      ...(detail === undefined ? {} : { detail: detail.slice(0, 512) }),
    })
    try {
      client.sendDurable('maintenance.event', payload)
    } catch {
      // connection dropped; the durable outbox row is retried on reconnect
    }
  }
  const sendResult = (result: OperationResult): void => {
    if (!client.isReady) return
    const payload = resultPayload(plan, { ...result, phaseSeq })
    try {
      const envelope = client.sendDurable('maintenance.result', payload)
      messageId = envelope.messageId
    } catch {
      // connection dropped; the supervisor/local resume re-emits the tombstone
    }
  }

  client.start()
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (!client.isReady && Date.now() < deadline) await sleep(50)
  if (!client.isReady) {
    client.stop()
    store.close()
    return 1
  }

  await runUninstallCapsule({
    plan,
    host,
    hooks: {
      phaseSeq,
      emitEvent: (event) => sendEvent(event.phase, event.phaseSeq, event.detail),
      emitResult: sendResult,
      commit: () => {},
    },
  })

  if (messageId === undefined) {
    client.stop()
    store.close()
    return 1
  }
  const ackDeadline = Date.now() + ACK_TIMEOUT_MS
  while (Date.now() < ackDeadline) {
    if (store.getOutbox(messageId)?.ackedAt !== undefined) {
      // Control committed the receipt. Only now may the capsule delete its
      // temporary identity/unit/self; failure here is a local error, never a
      // reason to restore business.
      const tombstone = host.readTombstone(plan.paths.tombstoneFile)
      if (tombstone !== undefined) {
        host.writeTombstone(plan.paths.tombstoneFile, {
          ...tombstone,
          phase: 'acked',
          ackedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
      }
      host.deleteTemporaryIdentity(plan)
      host.cleanupCapsule(plan)
      client.stop()
      store.close()
      return 0
    }
    await sleep(100)
  }
  // The durable row stays unacked; resume resends the identical result.
  client.stop()
  store.close()
  return 1
}

/**
 * Detached capsule entry (invoked from the generated runner). Continues the
 * durable plan and sends the final receipt over the maintenance channel.
 */
export async function runUninstallCapsuleProcess(input: {
  readonly planFile: string
}): Promise<number> {
  const plan = readUninstallPlan(input.planFile)
  if (plan === undefined) return 2
  const host = createDefaultUninstallHost({
    dataDir: plan.paths.dataDir,
    stateRoot: join(plan.paths.capsuleDir, '..', '..'),
  })
  return sendCapsuleResult({ plan, host })
}
