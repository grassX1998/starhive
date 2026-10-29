import { describe, expect, it } from 'vitest'
import {
  newFlowId,
  newProjectId,
  newResourceId,
  newScenarioId,
  newTodoId,
} from './ids.js'
import { projectDtoSchema, scenarioDtoSchema } from './scenario.js'

function makeScenario(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newScenarioId(),
    name: '正职工作',
    description: 'daily work',
    resourceRefs: [newResourceId()],
    projectIds: [newProjectId()],
    flowIds: [newFlowId()],
    createdAt: '2026-10-29T00:00:00.000Z',
    ...overrides,
  }
}

function makeProject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newProjectId(),
    name: 'starhive',
    repoPath: '/home/user/repo/starhive',
    scenarioId: newScenarioId(),
    lastReviewedAt: '2026-10-29T01:00:00.000Z',
    ...overrides,
  }
}

describe('Scenario DTO', () => {
  it('accepts a valid scenario with resources, projects and flow links', () => {
    expect(scenarioDtoSchema.safeParse(makeScenario()).success).toBe(true)
  })

  it('accepts omitted optional description and flowIds', () => {
    const scenario = makeScenario()
    delete scenario.description
    delete scenario.flowIds
    expect(scenarioDtoSchema.safeParse(scenario).success).toBe(true)
  })

  it('requires the id, name, resourceRefs, projectIds and createdAt', () => {
    for (const field of ['id', 'name', 'resourceRefs', 'projectIds', 'createdAt']) {
      const scenario = makeScenario()
      delete scenario[field]
      expect(scenarioDtoSchema.safeParse(scenario).success).toBe(false)
    }
  })

  it('enforces prefixed ids for the scenario and every reference', () => {
    expect(scenarioDtoSchema.safeParse(makeScenario({ id: newProjectId() })).success).toBe(false)
    expect(
      scenarioDtoSchema.safeParse(makeScenario({ resourceRefs: [newTodoId()] })).success,
    ).toBe(false)
    expect(
      scenarioDtoSchema.safeParse(makeScenario({ projectIds: [newScenarioId()] })).success,
    ).toBe(false)
    expect(scenarioDtoSchema.safeParse(makeScenario({ flowIds: [newProjectId()] })).success).toBe(
      false,
    )
  })

  it('rejects empty names and non-ISO timestamps', () => {
    expect(scenarioDtoSchema.safeParse(makeScenario({ name: '' })).success).toBe(false)
    expect(scenarioDtoSchema.safeParse(makeScenario({ createdAt: 'yesterday' })).success).toBe(
      false,
    )
  })

  it('rejects unknown keys (strict)', () => {
    expect(scenarioDtoSchema.safeParse(makeScenario({ owner: 'me' })).success).toBe(false)
  })
})

describe('Project DTO', () => {
  it('accepts a thin project with its scenario binding', () => {
    expect(projectDtoSchema.safeParse(makeProject()).success).toBe(true)
  })

  it('accepts omitted repoPath and lastReviewedAt', () => {
    const project = makeProject()
    delete project.repoPath
    delete project.lastReviewedAt
    expect(projectDtoSchema.safeParse(project).success).toBe(true)
  })

  it('requires id, name and scenarioId', () => {
    for (const field of ['id', 'name', 'scenarioId']) {
      const project = makeProject()
      delete project[field]
      expect(projectDtoSchema.safeParse(project).success).toBe(false)
    }
  })

  it('enforces prj_/scn_ prefixes and ISO review timestamps', () => {
    expect(projectDtoSchema.safeParse(makeProject({ id: newScenarioId() })).success).toBe(false)
    expect(projectDtoSchema.safeParse(makeProject({ scenarioId: newProjectId() })).success).toBe(
      false,
    )
    expect(
      projectDtoSchema.safeParse(makeProject({ lastReviewedAt: 'yesterday' })).success,
    ).toBe(false)
  })

  it('rejects unknown keys (strict)', () => {
    expect(projectDtoSchema.safeParse(makeProject({ roadmapGoal: 'x' })).success).toBe(false)
  })
})
