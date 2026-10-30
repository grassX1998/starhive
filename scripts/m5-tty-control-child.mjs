#!/usr/bin/env node
/**
 * WP04 control process for `scripts/m5-tty-privacy-assert.mjs`.
 *
 * Runs the production `SecureTransportGateway` + the control tty api over a
 * real TLS 1.3 listener. IPC commands drive attach/input/poll so the parent can
 * measure latency while a real node floods terminal output.
 *
 * Input/control are volatile: they go through `sendVolatileToDevice` and never
 * enter `outbox`. Only task/cancel-class durable messages touch the outbox.
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const load = (path) => import(pathToFileURL(join(REPO, path)).href)

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const {
  home,
  dbPath,
  deviceId,
  enrollmentId,
  certSpkiSha256,
  pki,
  deviceName,
} = config

const contracts = await load('packages/contracts/lib/index.js')
const storeModule = await load('packages/control/lib/core/store/index.js')
const policyModule = await load('packages/control/lib/core/policy/index.js')
const transportModule = await load('packages/control/lib/transport/index.js')
const apiModule = await load('packages/control/lib/api/index.js')

const store = new storeModule.StoreService({ home, dbPath })
const policy = new policyModule.PolicyService({ store, ttyDevices: [] })
const admission = {
  getAdmission(id) {
    if (id !== deviceId) return undefined
    return {
      deviceId,
      enrollmentId,
      approvalRevision: 1,
      approvalState: 'approved',
      spkiSha256: certSpkiSha256,
    }
  },
}
const gateway = new transportModule.SecureTransportGateway({
  store,
  pki,
  admission,
  host: '127.0.0.1',
  port: 0,
  path: '/node',
  duplicateProbeTimeoutMs: 300,
  ackTimeoutMs: 2_000,
})
gateway.markConsumersReady()
await gateway.start()

const tty = new apiModule.TtyApiService({
  store,
  policy,
  transport: gateway,
  devices: { list: () => [{ id: deviceId, name: deviceName, online: true }] },
  agents: { listDefinitions: () => [] },
})
const principal = { kind: 'web_user', userId: 'm5-tty-privacy' }

const results = []
gateway.onVolatile('tty.result', (envelope) => {
  if (envelope.type !== 'tty.result') return
  results.push({ at: Date.now(), payload: envelope.payload })
  if (results.length > 256) results.shift()
  send({ event: 'tty.result', at: Date.now(), payload: envelope.payload })
})

function send(message) {
  if (process.send !== undefined) process.send(message)
}

function reply(id, fn) {
  try {
    const value = fn()
    send({ id, ok: true, value })
  } catch (error) {
    send({
      id,
      ok: false,
      error: { code: error?.code ?? 'error', message: String(error?.message ?? error) },
    })
  }
}

process.on('message', async (message) => {
  const { id, op, payload = {} } = message
  switch (op) {
    case 'attach':
      reply(id, () =>
        tty.attach(
          {
            deviceId,
            streamId: payload.streamId,
            mode: payload.mode ?? 'ops_shell',
            sessionGeneration: payload.sessionGeneration ?? 1,
          },
          principal,
        ),
      )
      return
    case 'input':
      reply(id, () =>
        tty.input(
          {
            attachId: payload.attachId,
            op: payload.op,
            ...(payload.data === undefined ? {} : { data: payload.data }),
            ...(payload.key === undefined ? {} : { key: payload.key }),
            ...(payload.cols === undefined ? {} : { cols: payload.cols }),
            ...(payload.rows === undefined ? {} : { rows: payload.rows }),
            ...(payload.generation === undefined ? {} : { generation: payload.generation }),
          },
          principal,
        ),
      )
      return
    case 'detach':
      reply(id, () => tty.detach({ attachId: payload.attachId }, principal))
      return
    case 'poll':
      reply(id, () =>
        tty.stream(
          {
            attachId: payload.attachId,
            ...(payload.cursor === undefined ? {} : { cursor: payload.cursor }),
          },
          principal,
        ),
      )
      return
    case 'results':
      reply(id, () => results.splice(0))
      return
    case 'audit':
      reply(id, () => store.listAudit({ limit: 1_000 }))
      return
    case 'purgeTty':
      reply(id, () => gateway.inbox.purgeTtyQueue())
      return
    case 'sendMalformed':
      // Deliberately bypasses the schema: the node must reject without logging
      // the body. The canary lives in an unknown payload field.
      reply(id, () => {
        const envelope = {
          v: 2,
          type: 'tty.input',
          messageId: contracts.newMessageId(),
          correlationId: contracts.newCorrelationId(),
          sentAt: new Date().toISOString(),
          admissionRevision: 1,
          payload: payload.payload,
        }
        return gateway.sendVolatileToDevice(deviceId, envelope)
      })
      return
    case 'cancelLatency': {
      const { DatabaseSync } = await import('node:sqlite')
      const envelope = contracts.envelopeV2Schema.parse({
        v: 2,
        type: 'task.cancel',
        messageId: contracts.newMessageId(),
        correlationId: contracts.newCorrelationId(),
        sentAt: new Date().toISOString(),
        admissionRevision: 1,
        payload: {
          taskId: contracts.newTaskId(),
          attemptId: contracts.newAttemptId(),
          reason: 'm5-tty-privacy latency probe',
        },
      })
      const started = Date.now()
      const rowId = gateway.sendDurable(deviceId, envelope)
      const db = new DatabaseSync(dbPath)
      const deadline = Date.now() + 5_000
      let status
      try {
        for (;;) {
          const row = db.prepare('SELECT status FROM outbox WHERE id = ?').get(rowId)
          status = row?.status
          if (status === 'done' || Date.now() > deadline) break
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
        }
      } finally {
        db.close()
      }
      reply(id, () => ({ ok: status === 'done', status, latencyMs: Date.now() - started }))
      return
    }
    case 'dbPath':
      reply(id, () => ({ dbPath, home }))
      return
    case 'stop':
      send({ id, ok: true, value: true })
      await gateway.stop()
      store.close()
      process.exit(0)
      return
    default:
      reply(id, () => {
        throw new Error(`unknown op ${op}`)
      })
  }
})

send({ event: 'ready', url: gateway.url, dbPath, home })
