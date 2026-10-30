/**
 * sessions-mgmt 单测：项目 CRUD、7 天自动归档豁免矩阵、时钟重置、边界与
 * 审计存在性。dshkit 用可编程 mock（列表 / pin / 归档 / 活动拒绝），
 * 时钟由服务注入。
 *
 * @module @starhive/control/sessions-mgmt/service.test
 */
import { describe, expect, it } from 'vitest'
import { DshKitError, type DshSessionSummary } from '../core/dshkit/index.js'
import { useTempStores } from '../core/store/test-helpers.js'
import { SessionsMgmtService } from './service.js'
import type { SessionsMgmtDshPort } from './types.js'

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-10-30T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

class FakeDsh implements SessionsMgmtDshPort {
  rows: DshSessionSummary[] = []
  readonly pinned = new Set<string>()
  readonly archived = new Set<string>()
  readonly activeRefusals = new Set<string>()
  readonly archiveCalls: string[] = []
  readonly failures = new Map<string, Error>()

  async listSessions(): Promise<readonly DshSessionSummary[]> {
    return this.rows
  }

  pinnedSessionIds(): readonly string[] {
    return [...this.pinned]
  }

  isArchived(sessionId: string): boolean {
    return this.archived.has(sessionId)
  }

  async archiveSession(sessionId: string): Promise<void> {
    this.archiveCalls.push(sessionId)
    const failure = this.failures.get(sessionId)
    if (failure !== undefined) throw failure
    if (this.activeRefusals.has(sessionId)) {
      throw new DshKitError('archive_active', `session ${sessionId} still has running work`)
    }
    this.archived.add(sessionId)
    this.pinned.delete(sessionId)
  }
}

function sessionRow(
  sessionId: string,
  updatedAt: number,
  overrides: Partial<DshSessionSummary> = {},
): DshSessionSummary {
  return {
    sessionId,
    updatedAt,
    running: false,
    blank: false,
    lastPromptAt: updatedAt,
    ...overrides,
  }
}

function makeService(): {
  service: SessionsMgmtService
  store: ReturnType<typeof openStore>
  dsh: FakeDsh
  clock: { now: number }
} {
  const store = openStore({ home: tempHome() })
  const dsh = new FakeDsh()
  const clock = { now: NOW }
  const service = new SessionsMgmtService({ store, dshkit: dsh, now: () => clock.now })
  return { service, store, dsh, clock }
}

describe('project CRUD', () => {
  it('creates, renames, lists and deletes projects with audit rows', () => {
    const { service, store } = makeService()
    const created = service.upsertProject({ name: '会话项目' })
    expect(created.created).toBe(true)
    expect(created.project.id.startsWith('prj_')).toBe(true)
    expect(created.project.createdAt).toBe(new Date(NOW).toISOString())

    const renamed = service.upsertProject({ id: created.project.id, name: '会话项目 v2' })
    expect(renamed.created).toBe(false)
    expect(service.listProjects()).toEqual([
      { ...created.project, name: '会话项目 v2' },
    ])

    expect(service.deleteProject(created.project.id)).toBe(true)
    expect(service.deleteProject(created.project.id)).toBe(false)
    expect(service.listProjects()).toEqual([])
    expect(
      store.listAudit({ action: 'project.upsert' }).map((record) => record.detail),
    ).toHaveLength(2)
    expect(store.listAudit({ action: 'project.delete' })).toHaveLength(1)
  })

  it('rejects blank names and malformed ids', () => {
    const { service } = makeService()
    expect(() => service.upsertProject({ name: '  ' })).toThrow(/must not be empty/)
    expect(() =>
      service.upsertProject({ id: 'not-a-project' as never, name: 'x' }),
    ).toThrow(/prj_/)
  })
})

describe('session metadata projection', () => {
  it('binds one project per session, clears it, and merges the managed view', async () => {
    const { service, dsh, clock } = makeService()
    const project = service.upsertProject({ name: '项目 A' }).project
    const other = service.upsertProject({ name: '项目 B' }).project
    dsh.rows = [
      sessionRow('session-a', NOW - DAY, { lastPromptAt: NOW - 2 * DAY }),
      sessionRow('session-b', NOW - 3 * DAY, { retainedBy: { mainView: 1 } }),
    ]
    dsh.pinned.add('session-b')
    dsh.archived.add('session-a')

    const bound = service.setProject('session-a', project.id)
    expect(bound).toMatchObject({ nativeSessionId: 'session-a', projectId: project.id, changed: true })
    expect(service.setProject('session-a', project.id).changed).toBe(false)
    expect(service.setProject('session-a', other.id)).toMatchObject({
      projectId: other.id,
      changed: true,
    })

    clock.now = NOW + 1000
    service.recordClockReset('session-a', 'restore')
    clock.now = NOW + 2000
    service.recordClockReset('session-a', 'unstar')

    const view = await service.listManaged()
    expect(view).toHaveLength(2)
    expect(view[0]).toMatchObject({
      sessionId: 'session-a',
      lastPromptAt: NOW - 2 * DAY,
      projectId: other.id,
      pinned: false,
      archived: true,
      restoredAt: new Date(NOW + 1000).toISOString(),
      unstarredAt: new Date(NOW + 2000).toISOString(),
      effectiveActiveAt: NOW + 2000,
      autoArchiveAt: NOW + 2000 + 7 * DAY,
    })
    expect(view[1]).toMatchObject({
      sessionId: 'session-b',
      projectId: null,
      pinned: true,
      archived: false,
      retainedBy: { mainView: 1 },
      effectiveActiveAt: NOW - 3 * DAY,
    })

    const cleared = service.setProject('session-a', null)
    expect(cleared).toMatchObject({ projectId: null, changed: true })
    expect((await service.listManaged())[0]?.projectId).toBeNull()
  })

  it('refuses to bind to a missing project and records clock reset audit', () => {
    const { service, store } = makeService()
    expect(() =>
      service.setProject('session-x', 'prj_missing' as never),
    ).toThrow(/does not exist/)

    service.recordClockReset('session-x', 'unstar')
    expect(store.listAudit({ action: 'session.clock.reset' })).toMatchObject([
      { subject: 'session:session-x', detail: { kind: 'unstar' } },
    ])
    expect(() => service.recordClockReset('', 'restore')).toThrow(/non-empty/)
    expect(() =>
      service.recordClockReset('session-x', 'other' as never),
    ).toThrow(/restore or unstar/)
  })
})

describe('7-day auto archive', () => {
  it('applies the exemption matrix and audits each effective exemption', async () => {
    const { service, store, dsh } = makeService()
    const project = service.upsertProject({ name: '项目内' }).project
    const old = NOW - 10 * DAY
    dsh.rows = [
      sessionRow('session-pinned', old),
      sessionRow('session-project', old),
      sessionRow('session-running', old, { running: true }),
      sessionRow('session-retained', old, { retainedBy: { mainView: 1, other: 0 } }),
      sessionRow('session-invalid', Number.NaN, { lastPromptAt: null }),
      sessionRow('session-fresh', NOW - DAY),
      sessionRow('session-eligible', old),
    ]
    service.setProject('session-project', project.id)
    dsh.pinned.add('session-pinned')

    const report = await service.scanOnce()
    expect(report.busy).toBe(false)
    expect(report.archived).toEqual(['session-eligible'])
    expect(report.failed).toEqual([])
    expect(dsh.archived.has('session-eligible')).toBe(true)
    expect(dsh.archiveCalls).toEqual(['session-eligible'])

    const reasons = new Map(report.skipped.map((skip) => [skip.sessionId, skip.reason]))
    expect(reasons.get('session-pinned')).toBe('pinned')
    expect(reasons.get('session-project')).toBe('project')
    expect(reasons.get('session-running')).toBe('running')
    expect(reasons.get('session-retained')).toBe('retained')
    expect(reasons.get('session-invalid')).toBe('invalid_projection')
    expect(reasons.has('session-fresh')).toBe(false)

    expect(
      store.listAudit({ action: 'session.auto-archive.archive' }).map((row) => row.subject),
    ).toEqual(['session:session-eligible'])
    expect(
      store
        .listAudit({ action: 'session.auto-archive.skip', subject: 'session:session-pinned' })
        .map((row) => (row.detail as { reason: string }).reason),
    ).toEqual(['pinned'])
  })

  it('treats exactly 7 days as not due and 7 days + 1ms as due', async () => {
    const { service, dsh } = makeService()
    dsh.rows = [
      sessionRow('session-exact', NOW - 7 * DAY),
      sessionRow('session-over', NOW - 7 * DAY - 1),
    ]

    const report = await service.scanOnce()
    expect(report.archived).toEqual(['session-over'])
    expect(dsh.archiveCalls).toEqual(['session-over'])
  })

  it('resets the clock on restore, on unstar and on the latest of both events', async () => {
    const { service, dsh, clock } = makeService()
    const old = NOW - 10 * DAY
    dsh.rows = [
      sessionRow('session-restored', old),
      sessionRow('session-unstarred', old),
      sessionRow('session-both', old),
      sessionRow('session-stale-reset', old),
    ]

    clock.now = NOW - 2 * DAY
    service.recordClockReset('session-restored', 'restore')
    service.recordClockReset('session-unstarred', 'unstar')
    service.recordClockReset('session-both', 'restore')
    clock.now = NOW - 8 * DAY
    service.recordClockReset('session-stale-reset', 'restore')
    clock.now = NOW - DAY
    service.recordClockReset('session-both', 'unstar')
    clock.now = NOW

    const report = await service.scanOnce()
    expect(report.archived).toEqual(['session-stale-reset'])
    expect(dsh.archived.has('session-restored')).toBe(false)
    expect(dsh.archived.has('session-unstarred')).toBe(false)
    expect(dsh.archived.has('session-both')).toBe(false)
  })

  it('skips an activity refusal without failing the scan and retries next tick', async () => {
    const { service, store, dsh } = makeService()
    dsh.rows = [sessionRow('session-active', NOW - 10 * DAY)]
    dsh.activeRefusals.add('session-active')

    const first = await service.scanOnce()
    expect(first.archived).toEqual([])
    expect(first.failed).toEqual([])
    expect(first.skipped).toEqual([
      { sessionId: 'session-active', reason: 'active_activity' },
    ])
    expect(dsh.archiveCalls).toEqual(['session-active'])
    expect(
      store.listAudit({ action: 'session.auto-archive.skip' }).map((row) => row.detail),
    ).toMatchObject([{ reason: 'active_activity' }])

    await expect(service.scanOnce()).resolves.toBeDefined()
    expect(dsh.archiveCalls).toEqual(['session-active', 'session-active'])
  })

  it('records unexpected archive failures and continues the scan', async () => {
    const { service, dsh } = makeService()
    dsh.rows = [
      sessionRow('session-boom', NOW - 10 * DAY),
      sessionRow('session-after-boom', NOW - 10 * DAY),
    ]
    dsh.failures.set('session-boom', new Error('disk full'))

    const report = await service.scanOnce()
    expect(report.archived).toEqual(['session-after-boom'])
    expect(report.skipped).toEqual([{ sessionId: 'session-boom', reason: 'archive_failed' }])
    expect(report.failed).toEqual([{ sessionId: 'session-boom', message: 'disk full' }])
  })

  it('does not archive on project deletion; unbound sessions become eligible later', async () => {
    const { service, dsh } = makeService()
    const project = service.upsertProject({ name: '项目' }).project
    dsh.rows = [sessionRow('session-member', NOW - 10 * DAY)]
    service.setProject('session-member', project.id)

    expect(service.deleteProject(project.id)).toBe(true)
    expect(dsh.archiveCalls).toEqual([])
    expect(dsh.archived.has('session-member')).toBe(false)

    const report = await service.scanOnce()
    expect(report.archived).toEqual(['session-member'])
  })

  it('does not re-archive sessions already in the archive set', async () => {
    const { service, dsh } = makeService()
    dsh.rows = [sessionRow('session-archived', NOW - 10 * DAY)]
    dsh.archived.add('session-archived')

    const report = await service.scanOnce()
    expect(report.archived).toEqual([])
    expect(report.skipped).toEqual([])
    expect(dsh.archiveCalls).toEqual([])
  })
})
