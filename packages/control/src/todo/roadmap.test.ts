import { describe, expect, it } from 'vitest'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import { ROADMAP_SEEDS } from './seed.js'
import { TodoService } from './service.js'

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-10-30T08:00:00.000Z')
const WEB = { kind: 'web_user', userId: 'web' } as const

function makeService(): { service: TodoService; store: ReturnType<typeof openStore> } {
  const store = openStore({ home: tempHome() })
  return { service: new TodoService({ store, now: () => NOW }), store }
}

describe('v3 roadmap seed', () => {
  it('seeds 20 real roadmap rows under the starhive-dev scene', () => {
    const { service } = makeService()
    const result = service.seedRoadmap()

    expect(result).toEqual({ created: 20, existing: 0, total: 20 })
    expect(ROADMAP_SEEDS).toHaveLength(20)

    const rows = service.list({ subjectKind: 'roadmap' })
    expect(rows).toHaveLength(20)
    expect(rows.every((todo) => todo.scenarioId === 'scn_starhive_dev')).toBe(true)
    expect(rows.every((todo) => todo.flowRef === undefined)).toBe(true)

    expect(rows.filter((todo) => todo.status === 'proposed')).toHaveLength(14)
    expect(rows.filter((todo) => todo.status === 'deferred')).toHaveLength(1)
    expect(rows.filter((todo) => todo.delivered === true)).toHaveLength(5)

    expect(rows.find((todo) => todo.title.includes('终端视图'))?.status).toBe('deferred')
    expect(rows.find((todo) => todo.title === 'M0 基座')?.delivered).toBe(true)
  })

  it('is idempotent and never rewrites a human decision', () => {
    const { service, store } = makeService()
    service.seedRoadmap()
    const first = service.list().find((todo) => todo.status === 'proposed')
    if (first === undefined) throw new Error('seed produced no proposed row')
    service.decide(first.id, 'accept', WEB)

    const second = service.seedRoadmap()
    expect(second).toEqual({ created: 0, existing: 20, total: 20 })
    expect(service.list()).toHaveLength(20)
    expect(service.get(first.id)?.status).toBe('accepted')
    expect(
      rawRows(store.dbPath, "SELECT id FROM audit_log WHERE action = 'todo.seed'"),
    ).toHaveLength(20)
  })

  it('filters by scenario ids (same-dimension OR) and flow association state', () => {
    const { service } = makeService()
    service.seedRoadmap()
    service.propose({
      subject: 'roadmap:other',
      subjectKind: 'roadmap',
      title: 'Other roadmap item',
      body: 'Bound to another scenario and a real flow.',
      dedupKey: 'roadmap:other:1',
      scenarioId: 'scn_work',
      flowRef: 'flow_daily',
    })

    expect(service.list({ scenarioIds: ['scn_starhive_dev'] })).toHaveLength(20)
    expect(service.list({ scenarioIds: ['scn_work'] })).toHaveLength(1)
    expect(service.list({ scenarioIds: ['scn_starhive_dev', 'scn_work'] })).toHaveLength(21)
    expect(service.list({ flowState: 'unlinked' })).toHaveLength(20)
    expect(service.list({ flowState: 'linked' })).toHaveLength(1)
    expect(service.list({ subjectKind: 'roadmap', flowState: 'linked' })).toHaveLength(1)
  })

  it('rejects a malformed scenario reference before writing', () => {
    const { service } = makeService()
    expect(() =>
      service.propose({
        subject: 'roadmap:bad',
        subjectKind: 'roadmap',
        title: 'Bad scene',
        body: 'x',
        dedupKey: 'roadmap:bad:1',
        scenarioId: 'not-a-scenario',
      }),
    ).toThrow(/scenarioId/)
    expect(service.list()).toEqual([])
  })
})
