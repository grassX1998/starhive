import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  newAgentId,
  newAttemptId,
  newTaskId,
  type CredentialId,
  type Principal,
  type TaskStatus,
} from '@starhive/contracts'
import { LocalVaultProvider } from '@starhive/vault'
import { PolicyService } from '../core/policy/index.js'
import { StoreService } from '../core/store/index.js'
import { rawRows } from '../core/store/test-helpers.js'
import { VaultService } from './service.js'
import { VaultServiceError } from './errors.js'
import type { VaultTaskTerminal, VaultTasksPort } from './types.js'

const NOW = Date.parse('2026-05-01T00:00:00.000Z')
const PASSPHRASE = 'vault-test-passphrase'
const webUser: Principal = { kind: 'web_user', userId: 'web' }

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

interface FakeTasks {
  readonly port: VaultTasksPort
  emit(task: VaultTaskTerminal): void
  sweeps(): number
}

function makeTasks(): FakeTasks {
  let listener: ((task: VaultTaskTerminal) => void) | undefined
  let sweeps = 0
  return {
    port: {
      sweepStalled() {
        sweeps += 1
        return []
      },
      onTaskTerminal(next) {
        listener = next
        return () => {
          listener = undefined
        }
      },
    },
    emit(task) {
      listener?.(task)
    },
    sweeps() {
      return sweeps
    },
  }
}

function makeService(options: {
  lockPolicy?: 'wait' | 'fail'
  fetch?: typeof fetch
} = {}): {
  store: StoreService
  policy: PolicyService
  service: VaultService
  provider: LocalVaultProvider
  tasks: FakeTasks
  dbPath: string
} {
  const home = mkdtempSync(path.join(tmpdir(), 'starhive-vaultsvc-'))
  const store = new StoreService({ home })
  const policy = new PolicyService({ store, now: () => NOW })
  const provider = new LocalVaultProvider({
    home,
    now: () => NOW,
    readProbeIntervalMs: 0,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
  const tasks = makeTasks()
  const service = new VaultService({
    store,
    policy,
    provider,
    lockPolicy: options.lockPolicy ?? 'wait',
    tasks: tasks.port,
    now: () => NOW,
  })
  service.open()
  cleanups.push(() => {
    service.close()
    provider.close()
    store.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { store, policy, service, provider, tasks, dbPath: store.dbPath }
}

async function expectVaultCodeAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn()
  } catch (error) {
    expect(error).toHaveProperty('code', code)
    return
  }
  throw new Error(`expected error ${code}, but the call resolved`)
}

function expectVaultCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect(error).toHaveProperty('code', code)
    return
  }
  throw new Error(`expected error ${code}, but the call returned`)
}

describe('vaultsvc credentials and grants', () => {
  it('stores metadata in control and the secret only in the encrypted vault', () => {
    const { service, dbPath } = makeService()
    service.unlock(PASSPHRASE)
    const credential = service.put(webUser, {
      label: 'Backtest API',
      secret: 'super-secret-token',
      kind: 'high',
      note: 'read-only',
    })

    expect(credential).toMatchObject({
      label: 'Backtest API',
      kind: 'high',
      note: 'read-only',
      deliveryForm: 'proxy',
      activeGrants: 0,
    })
    expect(credential.credId).toMatch(/^cred_/)

    const rows = rawRows(dbPath, 'SELECT * FROM vault_credentials')
    expect(JSON.stringify(rows)).not.toContain('super-secret-token')
    expect(service.list(webUser)).toHaveLength(1)
  })

  it('issues attempt-bound policy and vault grants and consumes atomically', () => {
    const { service, dbPath } = makeService()
    service.unlock(PASSPHRASE)
    const credential = service.put(webUser, {
      label: 'Backtest API',
      secret: 'secret',
      kind: 'high',
    })
    const attemptId = newAttemptId()
    const issued = service.issue(webUser, {
      credId: credential.credId,
      uses: 2,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId,
    })
    expect(issued.status).toBe('issued')
    if (issued.status !== 'issued') throw new Error('unreachable')
    expect(issued.grant.grantId).toMatch(/^gnt_/)
    expect(issued.grant.vaultGrantId).toMatch(/^gnt_/)
    expect(issued.grant.deliveryForm).toBe('proxy')

    expect(service.consume(webUser, issued.grant.grantId, attemptId).secret).toBe('secret')
    expect(service.consume(webUser, issued.grant.grantId, attemptId).secret).toBe('secret')
    expectVaultCode(
      () => service.consume(webUser, issued.grant.grantId, attemptId),
      'POLICY_GRANT_EXHAUSTED',
    )

    const bridge = rawRows(dbPath, 'SELECT * FROM vault_grants')
    expect(bridge).toHaveLength(1)
    expect(JSON.stringify(bridge)).not.toContain('secret')

    const listed = service.listGrants(webUser)
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      grantId: issued.grant.grantId,
      vaultGrantId: issued.grant.vaultGrantId,
      credId: credential.credId,
      status: 'exhausted',
      usesRemaining: 0,
    })
    service.lock()
    expectVaultCode(() => service.listGrants(webUser), 'VAULTSVC_LOCKED')
  })

  it('denies non-web principals through policy and records the denial', () => {
    const { service, dbPath } = makeService()
    service.unlock(PASSPHRASE)
    const agent: Principal = { kind: 'agent', agentId: newAgentId() }
    expectVaultCode(() => service.list(agent), 'VAULTSVC_POLICY_DENIED')
    expectVaultCode(
      () =>
        service.put(agent, { label: 'x', secret: 'y', kind: 'low' }),
      'VAULTSVC_POLICY_DENIED',
    )
    const denies = rawRows(
      dbPath,
      "SELECT action FROM audit_log WHERE action = 'policy.deny'",
    )
    expect(denies).toHaveLength(2)
  })
})

describe('vaultsvc locked behavior', () => {
  it('queues waiting grants under wait and resumes them on unlock', () => {
    const { service, tasks, dbPath } = makeService({ lockPolicy: 'wait' })
    service.unlock(PASSPHRASE)
    const credential = service.put(webUser, {
      label: 'Low cred',
      secret: 'low-secret',
      kind: 'low',
    })
    service.lock()
    const sweepsBeforeUnlock = tasks.sweeps()

    const attemptId = newAttemptId()
    const taskId = newTaskId()
    const waiting = service.issue(webUser, {
      credId: credential.credId,
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId,
      taskId,
    })
    expect(waiting).toMatchObject({ status: 'waiting', taskId })
    expect(service.status().waitingTasks).toBe(1)
    expect(tasks.sweeps()).toBe(sweepsBeforeUnlock)

    const report = service.unlock(PASSPHRASE)
    expect(report).toMatchObject({ resumed: 1, failed: 0, remaining: 0, stalled: 0 })
    expect(tasks.sweeps()).toBe(sweepsBeforeUnlock + 1)
    expect(service.status().waitingTasks).toBe(0)
    expect(rawRows(dbPath, 'SELECT status FROM vault_deferred')[0]?.status).toBe('resumed')
  })

  it('fails closed under lockPolicy=fail without creating a deferred row', () => {
    const { service, dbPath } = makeService({ lockPolicy: 'fail' })
    service.unlock(PASSPHRASE)
    const credential = service.put(webUser, {
      label: 'High cred',
      secret: 'high-secret',
      kind: 'high',
    })
    service.lock()

    expectVaultCode(
      () =>
        service.issue(webUser, {
          credId: credential.credId,
          uses: 1,
          expiresAt: new Date(NOW + 60_000).toISOString(),
          attemptId: newAttemptId(),
        }),
      'VAULTSVC_LOCKED',
    )
    expect(rawRows(dbPath, 'SELECT * FROM vault_deferred')).toHaveLength(0)
    expect(
      rawRows(dbPath, "SELECT action FROM audit_log WHERE action = 'vault.issue.locked'"),
    ).toHaveLength(1)
  })

  it('cleans waiting rows when the bound Task reaches a terminal status', () => {
    const { service, tasks, dbPath } = makeService({ lockPolicy: 'wait' })
    service.unlock(PASSPHRASE)
    const credential = service.put(webUser, {
      label: 'Low cred',
      secret: 'low-secret',
      kind: 'low',
    })
    service.lock()
    const taskId = newTaskId()
    service.issue(webUser, {
      credId: credential.credId,
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId: newAttemptId(),
      taskId,
    })

    tasks.emit({ taskId, status: 'cancelled' as TaskStatus })
    expect(service.status().waitingTasks).toBe(0)
    expect(rawRows(dbPath, 'SELECT status, error FROM vault_deferred')[0]).toMatchObject({
      status: 'failed',
      error: 'task_terminal:cancelled',
    })
  })
})

describe('vaultsvc delivery modes', () => {
  it('proxies http_basic inside the vault', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response('ok-body', { status: 201, headers: { 'x-test': '1' } })
    const { service } = makeService({ fetch: fetchImpl })
    service.unlock(PASSPHRASE)
    const credential = service.put(webUser, {
      label: 'API',
      secret: 'alice:wonderland',
      kind: 'high',
    })
    const attemptId = newAttemptId()
    const issued = service.issue(webUser, {
      credId: credential.credId,
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId,
    })
    if (issued.status !== 'issued') throw new Error('unreachable')

    const result = await service.useProxy(webUser, {
      credId: credential.credId,
      grantId: issued.grant.grantId,
      attemptId,
      operation: 'http_basic',
      url: 'https://api.example.test/run',
    })
    expect(result).toMatchObject({
      ok: true,
      uncertainSideEffect: false,
      status: 201,
      body: 'ok-body',
    })
  })

  it('returns env data for low credentials only (P1: not wired into task.dispatch)', async () => {
    const { service } = makeService()
    service.unlock(PASSPHRASE)
    const low = service.put(webUser, {
      label: 'low',
      secret: 'low-value',
      kind: 'low',
    })
    const high = service.put(webUser, {
      label: 'high',
      secret: 'high-value',
      kind: 'high',
    })
    const lowAttempt = newAttemptId()
    const lowGrant = service.issue(webUser, {
      credId: low.credId,
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId: lowAttempt,
    })
    if (lowGrant.status !== 'issued') throw new Error('unreachable')

    const environment = await service.environmentFor(
      webUser,
      low.credId as CredentialId,
      'SERVICE_TOKEN',
      lowGrant.grant.grantId,
      lowAttempt,
    )
    expect(environment).toEqual({
      env: { SERVICE_TOKEN: 'low-value' },
      weakIsolation: true,
      deliveryForm: 'env_injection',
    })

    const highAttempt = newAttemptId()
    const highGrant = service.issue(webUser, {
      credId: high.credId,
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId: highAttempt,
    })
    if (highGrant.status !== 'issued') throw new Error('unreachable')
    await expectVaultCodeAsync(
      () =>
        service.environmentFor(
          webUser,
          high.credId as CredentialId,
          'SERVICE_TOKEN',
          highGrant.grant.grantId,
          highAttempt,
        ),
      'VAULTSVC_INVALID_REQUEST',
    )
  })
})
