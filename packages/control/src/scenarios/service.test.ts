import { describe, expect, it } from 'vitest'
import { newProjectId, newScenarioId } from '@starhive/contracts'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import { ScenarioError } from './errors.js'
import { DEFAULT_SCENARIO_SEEDS, ScenarioService } from './service.js'

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-02-03T04:05:06.000Z')

function makeService(): {
  service: ScenarioService
  store: ReturnType<typeof openStore>
} {
  const store = openStore({ home: tempHome() })
  return { service: new ScenarioService({ store, now: () => NOW }), store }
}

describe('scenario seeds', () => {
  it('seeds the initial scenarios (including the v3 roadmap scene) idempotently', () => {
    const { service, store } = makeService()
    const first = service.seed()
    const second = service.seed()

    expect(first.map((result) => result.created)).toEqual([true, true, true, true, true])
    expect(second.map((result) => result.created)).toEqual([false, false, false, false, false])
    expect(service.listScenarios().map((scenario) => scenario.name)).toEqual([
      '正职工作',
      '量化副业',
      'NAS',
      'agents 管理',
      'starhive 开发',
    ])
    expect(rawRows(store.dbPath, 'SELECT id FROM scenarios')).toHaveLength(5)
    expect(
      rawRows(store.dbPath, "SELECT id FROM audit_log WHERE action = 'scenario.upsert'"),
    ).toHaveLength(5)
  })

  it('uses stable scn_ ids for every default seed', () => {
    expect(DEFAULT_SCENARIO_SEEDS.map((seed) => seed.id)).toEqual([
      'scn_work',
      'scn_quant',
      'scn_nas',
      'scn_agents',
      'scn_starhive_dev',
    ])
  })

  it('re-seeds a changed row without creating a duplicate', () => {
    const { service, store } = makeService()
    service.seed()
    const updated = service.upsertScenario({ id: 'scn_work' as never, name: '正职工作 v2' })
    expect(updated.created).toBe(false)
    expect(service.getScenario('scn_work')?.name).toBe('正职工作 v2')

    // Seeding is declarative: the second run restores the configured row, and
    // never adds a duplicate.
    service.seed()
    expect(rawRows(store.dbPath, 'SELECT id FROM scenarios')).toHaveLength(5)
    expect(service.getScenario('scn_work')?.name).toBe('正职工作')
  })
})

describe('scenario CRUD', () => {
  it('creates, reads, updates and lists scenarios', () => {
    const { service } = makeService()
    const created = service.upsertScenario({
      name: '量化副业',
      description: 'quant side project',
      resourceRefs: ['res_quant' as never],
      flowIds: ['flow_quant_dig' as never],
    })

    expect(created.created).toBe(true)
    expect(created.scenario.id).toMatch(/^scn_/)
    expect(created.scenario.projectIds).toEqual([])
    expect(service.getScenario(created.scenario.id)).toEqual(created.scenario)

    const updated = service.upsertScenario({
      id: created.scenario.id,
      name: '量化副业 2',
      resourceRefs: ['res_quant' as never],
    })
    expect(updated.created).toBe(false)
    expect(updated.scenario.description).toBeUndefined()
    expect(updated.scenario.flowIds).toBeUndefined()
    expect(service.listScenarios()).toHaveLength(1)
  })

  it('rejects malformed scenarios before writing', () => {
    const { service, store } = makeService()
    expect(() => service.upsertScenario({ name: '' })).toThrow(ScenarioError)
    expect(() =>
      service.upsertScenario({ name: 'x', resourceRefs: ['todo_bad' as never] }),
    ).toThrow(ScenarioError)
    expect(rawRows(store.dbPath, 'SELECT id FROM scenarios')).toEqual([])
  })

  it('deletes an empty scenario but refuses one with projects', () => {
    const { service } = makeService()
    const scenario = service.upsertScenario({ name: 'NAS' }).scenario
    service.upsertProject({ name: 'nas-sync', scenarioId: scenario.id })

    expect(() => service.deleteScenario(scenario.id)).toThrow(ScenarioError)
    expect(service.getScenario(scenario.id)).toBeDefined()

    const project = service.listProjects()[0]
    expect(project).toBeDefined()
    service.deleteProject((project as { id: string }).id)
    expect(service.deleteScenario(scenario.id)).toBe(true)
    expect(service.getScenario(scenario.id)).toBeUndefined()
  })

  it('returns false for unknown or malformed ids', () => {
    const { service } = makeService()
    expect(service.getScenario('not-a-scenario')).toBeUndefined()
    expect(service.deleteScenario('not-a-scenario')).toBe(false)
  })
})

describe('project CRUD', () => {
  it('binds a project to a scenario and exposes it on the scenario DTO', () => {
    const { service } = makeService()
    const scenario = service.upsertScenario({ name: '正职工作' }).scenario
    const created = service.upsertProject({
      name: 'starhive',
      repoPath: '/repo/starhive',
      scenarioId: scenario.id,
    })

    expect(created.created).toBe(true)
    expect(created.project.id).toMatch(/^prj_/)
    expect(created.project.scenarioId).toBe(scenario.id)
    expect(service.getProject(created.project.id)).toEqual(created.project)
    expect(service.getScenario(scenario.id)?.projectIds).toEqual([created.project.id])

    const reviewed = service.upsertProject({
      id: created.project.id,
      name: 'starhive',
      repoPath: '/repo/starhive',
      scenarioId: scenario.id,
      lastReviewedAt: '2026-10-29T00:00:00.000Z',
    })
    expect(reviewed.created).toBe(false)
    expect(reviewed.project.lastReviewedAt).toBe('2026-10-29T00:00:00.000Z')
    expect(service.listProjects({ scenarioId: scenario.id })).toHaveLength(1)
  })

  it('refuses an unknown scenario and malformed ids', () => {
    const { service } = makeService()
    expect(() =>
      service.upsertProject({ name: 'x', scenarioId: newScenarioId() }),
    ).toThrow(ScenarioError)
    expect(() =>
      service.upsertProject({ name: 'x', scenarioId: 'prj_wrong' as never }),
    ).toThrow(ScenarioError)
  })

  it('keeps projects isolated per scenario', () => {
    const { service } = makeService()
    const work = service.upsertScenario({ name: 'work' }).scenario
    const nas = service.upsertScenario({ name: 'nas' }).scenario
    service.upsertProject({ name: 'a', scenarioId: work.id })
    service.upsertProject({ name: 'b', scenarioId: nas.id })

    expect(service.listProjects({ scenarioId: work.id }).map((project) => project.name)).toEqual([
      'a',
    ])
    expect(service.listProjects()).toHaveLength(2)
  })

  it('deletes a project and clears the scenario link', () => {
    const { service } = makeService()
    const scenario = service.upsertScenario({ name: 'work' }).scenario
    const project = service.upsertProject({ name: 'a', scenarioId: scenario.id }).project
    expect(service.deleteProject(project.id)).toBe(true)
    expect(service.getProject(project.id)).toBeUndefined()
    expect(service.getScenario(scenario.id)?.projectIds).toEqual([])
    expect(service.deleteProject(newProjectId())).toBe(false)
  })
})

describe('resource references (M1 thin form)', () => {
  it('registers a resource idempotently and keeps the device placeholder', () => {
    const { service } = makeService()
    const first = service.registerResource({
      id: 'res_nas_share' as never,
      description: 'NAS share',
      deviceId: 'dev_nas' as never,
    })
    const second = service.registerResource({
      id: 'res_nas_share' as never,
      description: 'NAS share',
      deviceId: 'dev_nas' as never,
    })

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(service.listResources()).toEqual([first.resource])
    expect(first.resource.deviceId).toBe('dev_nas')
  })

  it('round-trips resource references through a scenario DTO', () => {
    const { service } = makeService()
    service.registerResource({ id: 'res_repo' as never, description: 'repo' })
    const scenario = service.upsertScenario({
      name: 'work',
      resourceRefs: ['res_repo' as never],
    }).scenario
    expect(scenario.resourceRefs).toEqual(['res_repo'])
    expect(service.getScenario(scenario.id)?.resourceRefs).toEqual(['res_repo'])
  })

  it('rejects malformed resource rows', () => {
    const { service } = makeService()
    expect(() => service.registerResource({ id: 'prj_bad' as never })).toThrow(ScenarioError)
    expect(() => service.registerResource({ deviceId: 'res_bad' as never })).toThrow(ScenarioError)
    expect(() => service.registerResource({ description: '' })).toThrow(ScenarioError)
  })
})
