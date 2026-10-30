/**
 * `ScenarioService` — Scenario / Project / Resource organisation
 * (docs/21 §1.1, §3; docs/11 §4.2/§4.3/§4.8).
 *
 * Scenario ⊥ Flow (INV-1): `flowIds` is an association list, never a parent
 * relation. Scenarios own no permission semantics (INV-5): registering a
 * resource or binding a project grants nothing.
 *
 * `projectIds` on the Scenario DTO is derived from `projects.scenario_id`
 * rather than stored twice, so the relation cannot drift.
 *
 * @module @starhive/control/scenarios/service
 */
import {
  deviceIdSchema,
  flowIdSchema,
  newProjectId,
  newResourceId,
  newScenarioId,
  projectDtoSchema,
  projectIdSchema,
  resourceIdSchema,
  scenarioDtoSchema,
  scenarioIdSchema,
  type DeviceId,
  type FlowId,
  type ProjectDto,
  type ProjectId,
  type ResourceId,
  type ScenarioDto,
  type ScenarioId,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import { ScenarioError } from './errors.js'
import {
  SCENARIOS_MIGRATIONS,
  SCENARIOS_REPOSITORY,
  SCENARIOS_STATEMENTS,
} from './repository.js'

type ScenariosRepository = RepositoryHandle<typeof SCENARIOS_STATEMENTS>

export interface ScenarioServiceOptions {
  readonly store: StoreService
  /** Milliseconds clock; injectable for deterministic rows/tests. */
  readonly now?: () => number
}

export interface UpsertScenarioInput {
  /** Omit to create; supplying an existing id updates that Scenario. */
  readonly id?: ScenarioId
  readonly name: string
  readonly description?: string
  readonly resourceRefs?: readonly ResourceId[]
  /** Many-to-many Flow association (INV-1); M3 starts populating it. */
  readonly flowIds?: readonly FlowId[]
}

export interface UpsertScenarioResult {
  readonly scenario: ScenarioDto
  readonly created: boolean
}

export interface UpsertProjectInput {
  readonly id?: ProjectId
  readonly name: string
  readonly repoPath?: string
  readonly scenarioId: ScenarioId
  readonly lastReviewedAt?: string
}

export interface UpsertProjectResult {
  readonly project: ProjectDto
  readonly created: boolean
}

/** M1 thin resource registration: id + description + device placeholder. */
export interface RegisterResourceInput {
  readonly id?: ResourceId
  readonly description?: string
  /** Attribution only; it never implies authorization (INV-5). */
  readonly deviceId?: DeviceId
}

export interface ScenarioResourceRecord {
  readonly id: ResourceId
  readonly description?: string
  readonly deviceId?: DeviceId
  readonly createdAt: string
}

export interface RegisterResourceResult {
  readonly resource: ScenarioResourceRecord
  readonly created: boolean
}

export interface ProjectListFilter {
  readonly scenarioId?: ScenarioId
}

/**
 * The initial scenarios. The four 需求#3 seeds stay stable; v3 adds the one
 * real scenario that owns the roadmap ToDo rows (docs/design/v3-shell
 * DESIGN.md §4.1 "starhive 开发"). Stable ids make the startup seed an
 * idempotent upsert instead of a fresh row per boot.
 */
export const DEFAULT_SCENARIO_SEEDS: readonly UpsertScenarioInput[] = [
  { id: scenarioIdSchema.parse('scn_work'), name: '正职工作' },
  { id: scenarioIdSchema.parse('scn_quant'), name: '量化副业' },
  { id: scenarioIdSchema.parse('scn_nas'), name: 'NAS' },
  { id: scenarioIdSchema.parse('scn_agents'), name: 'agents 管理' },
  { id: scenarioIdSchema.parse('scn_starhive_dev'), name: 'starhive 开发' },
]

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new ScenarioError('invalid_scenario', `row has a non-string "${key}"`)
  }
  return value
}

function nullableStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' ? value : undefined
}

function parseJsonArray(value: string, label: string): unknown[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new ScenarioError('invalid_scenario', `stored ${label} is not valid JSON`)
  }
  if (!Array.isArray(parsed)) {
    throw new ScenarioError('invalid_scenario', `stored ${label} is not an array`)
  }
  return parsed
}

function issueMessage(prefix: string, issues: readonly { path: (string | number)[]; message: string }[]): string {
  return `${prefix}: ${issues
    .map((issue) => `${issue.path.join('.') || '<row>'}: ${issue.message}`)
    .join('; ')}`
}

export class ScenarioService {
  readonly store: StoreService

  readonly #repo: ScenariosRepository
  readonly #now: () => number

  constructor(options: ScenarioServiceOptions) {
    this.store = options.store
    this.#now = options.now ?? Date.now
    this.#repo = options.store.registerRepository(SCENARIOS_REPOSITORY, {
      migrations: SCENARIOS_MIGRATIONS,
      statements: SCENARIOS_STATEMENTS,
    })
  }

  // -------------------------------------------------------------------------
  // Scenario CRUD
  // -------------------------------------------------------------------------

  /** Idempotent startup/API seed; every row is validated before one transaction. */
  seed(inputs: readonly UpsertScenarioInput[] = DEFAULT_SCENARIO_SEEDS): UpsertScenarioResult[] {
    if (inputs.length === 0) return []
    return this.store.withTx(() => inputs.map((input) => this.#upsertScenario(input)))
  }

  upsertScenario(input: UpsertScenarioInput): UpsertScenarioResult {
    return this.store.withTx(() => this.#upsertScenario(input))
  }

  getScenario(scenarioId: string): ScenarioDto | undefined {
    const id = scenarioIdSchema.safeParse(scenarioId)
    if (!id.success) return undefined
    const row = this.#repo.get('get_scenario', id.data)
    return row === undefined ? undefined : this.#scenarioView(row)
  }

  listScenarios(): ScenarioDto[] {
    return this.#repo.all('list_scenarios').map((row) => this.#scenarioView(row))
  }

  /** Delete a Scenario; bound projects make the delete illegal. */
  deleteScenario(scenarioId: string): boolean {
    const id = scenarioIdSchema.safeParse(scenarioId)
    if (!id.success) return false
    return this.store.withTx(() => {
      const row = this.#repo.get('get_scenario', id.data)
      if (row === undefined) return false
      const count = Number(
        (this.#repo.get('count_projects_by_scenario', id.data) ?? { project_count: 0 })
          .project_count ?? 0,
      )
      if (count > 0) {
        throw new ScenarioError(
          'scenario_has_projects',
          'Scenario still has projects bound to it',
          { scenarioId: id.data, projectCount: count },
        )
      }
      this.#repo.run('delete_scenario', id.data)
      this.store.audit('control:scenarios', 'scenario.delete', `scenario:${id.data}`, {
        name: str(row, 'name'),
      })
      return true
    })
  }

  #upsertScenario(input: UpsertScenarioInput): UpsertScenarioResult {
    const idResult =
      input.id === undefined ? undefined : scenarioIdSchema.safeParse(input.id)
    if (idResult !== undefined && !idResult.success) {
      throw new ScenarioError('invalid_scenario', 'scenario id must be scn_*')
    }
    const id = idResult === undefined ? newScenarioId() : idResult.data
    const existing = this.#repo.get('get_scenario', id)
    const now = new Date(this.#now()).toISOString()
    const createdAt = existing === undefined ? now : str(existing, 'created_at')
    const resourceRefs = input.resourceRefs === undefined ? [] : [...input.resourceRefs]
    const flowIds = input.flowIds === undefined ? [] : [...input.flowIds]

    const parsed = scenarioDtoSchema.safeParse({
      id,
      name: input.name,
      ...(input.description === undefined ? {} : { description: input.description }),
      resourceRefs,
      projectIds: existing === undefined ? [] : this.#projectIds(id),
      ...(flowIds.length === 0 ? {} : { flowIds }),
      createdAt,
    })
    if (!parsed.success) {
      throw new ScenarioError('invalid_scenario', issueMessage('invalid scenario', parsed.error.issues), {
        issues: parsed.error.issues,
      })
    }

    if (existing !== undefined) {
      const current = this.#scenarioView(existing)
      if (
        current.name === parsed.data.name &&
        current.description === parsed.data.description &&
        sameStrings(current.resourceRefs, resourceRefs) &&
        sameStrings(current.flowIds ?? [], flowIds)
      ) {
        return { scenario: current, created: false }
      }
    }

    this.#repo.run(
      'upsert_scenario',
      id,
      parsed.data.name,
      parsed.data.description ?? null,
      JSON.stringify(resourceRefs),
      JSON.stringify(flowIds),
      createdAt,
      now,
    )
    this.store.audit('control:scenarios', 'scenario.upsert', `scenario:${id}`, {
      created: existing === undefined,
      name: parsed.data.name,
      resourceRefs,
      flowIds,
    })
    return {
      scenario: this.#scenarioView(this.#repo.get('get_scenario', id) as Row),
      created: existing === undefined,
    }
  }

  #projectIds(scenarioId: ScenarioId): ProjectId[] {
    return this.#repo
      .all('list_projects_by_scenario', scenarioId)
      .map((row) => projectIdSchema.parse(str(row, 'id')))
  }

  #scenarioView(row: Row): ScenarioDto {
    const id = scenarioIdSchema.parse(str(row, 'id'))
    const resourceRefs = parseJsonArray(str(row, 'resource_refs_json'), 'resourceRefs').map(
      (value) => resourceIdSchema.parse(value),
    )
    const flowIds = parseJsonArray(str(row, 'flow_ids_json'), 'flowIds').map((value) =>
      flowIdSchema.parse(value),
    )
    const description = nullableStr(row, 'description')
    const parsed = scenarioDtoSchema.safeParse({
      id,
      name: str(row, 'name'),
      ...(description === undefined ? {} : { description }),
      resourceRefs,
      projectIds: this.#projectIds(id),
      ...(flowIds.length === 0 ? {} : { flowIds }),
      createdAt: str(row, 'created_at'),
    })
    if (!parsed.success) {
      throw new ScenarioError('invalid_scenario', issueMessage('stored scenario is invalid', parsed.error.issues), {
        issues: parsed.error.issues,
      })
    }
    return parsed.data
  }

  // -------------------------------------------------------------------------
  // Project CRUD (thin entity)
  // -------------------------------------------------------------------------

  upsertProject(input: UpsertProjectInput): UpsertProjectResult {
    return this.store.withTx(() => this.#upsertProject(input))
  }

  getProject(projectId: string): ProjectDto | undefined {
    const id = projectIdSchema.safeParse(projectId)
    if (!id.success) return undefined
    const row = this.#repo.get('get_project', id.data)
    return row === undefined ? undefined : this.#projectView(row)
  }

  listProjects(filter: ProjectListFilter = {}): ProjectDto[] {
    const rows =
      filter.scenarioId === undefined
        ? this.#repo.all('list_projects')
        : this.#repo.all('list_projects_by_scenario', filter.scenarioId)
    return rows.map((row) => this.#projectView(row))
  }

  deleteProject(projectId: string): boolean {
    const id = projectIdSchema.safeParse(projectId)
    if (!id.success) return false
    return this.store.withTx(() => {
      const row = this.#repo.get('get_project', id.data)
      if (row === undefined) return false
      this.#repo.run('delete_project', id.data)
      this.store.audit('control:scenarios', 'project.delete', `project:${id.data}`, {
        name: str(row, 'name'),
      })
      return true
    })
  }

  #upsertProject(input: UpsertProjectInput): UpsertProjectResult {
    const scenarioId = scenarioIdSchema.safeParse(input.scenarioId)
    if (!scenarioId.success) {
      throw new ScenarioError('invalid_project', 'scenarioId must be scn_*')
    }
    if (this.#repo.get('get_scenario', scenarioId.data) === undefined) {
      throw new ScenarioError('scenario_not_found', 'Scenario does not exist', {
        scenarioId: scenarioId.data,
      })
    }

    const idResult = input.id === undefined ? undefined : projectIdSchema.safeParse(input.id)
    if (idResult !== undefined && !idResult.success) {
      throw new ScenarioError('invalid_project', 'project id must be prj_*')
    }
    const id = idResult === undefined ? newProjectId() : idResult.data
    const existing = this.#repo.get('get_project', id)
    const now = new Date(this.#now()).toISOString()
    const createdAt = existing === undefined ? now : str(existing, 'created_at')

    const parsed = projectDtoSchema.safeParse({
      id,
      name: input.name,
      ...(input.repoPath === undefined ? {} : { repoPath: input.repoPath }),
      scenarioId: scenarioId.data,
      ...(input.lastReviewedAt === undefined ? {} : { lastReviewedAt: input.lastReviewedAt }),
    })
    if (!parsed.success) {
      throw new ScenarioError('invalid_project', issueMessage('invalid project', parsed.error.issues), {
        issues: parsed.error.issues,
      })
    }

    if (existing !== undefined) {
      const current = this.#projectView(existing)
      if (
        current.name === parsed.data.name &&
        current.repoPath === parsed.data.repoPath &&
        current.scenarioId === parsed.data.scenarioId &&
        current.lastReviewedAt === parsed.data.lastReviewedAt
      ) {
        return { project: current, created: false }
      }
    }

    this.#repo.run(
      'upsert_project',
      id,
      parsed.data.name,
      parsed.data.repoPath ?? null,
      parsed.data.scenarioId,
      parsed.data.lastReviewedAt ?? null,
      createdAt,
      now,
    )
    this.store.audit('control:scenarios', 'project.upsert', `project:${id}`, {
      created: existing === undefined,
      name: parsed.data.name,
      scenarioId: parsed.data.scenarioId,
    })
    return {
      project: this.#projectView(this.#repo.get('get_project', id) as Row),
      created: existing === undefined,
    }
  }

  #projectView(row: Row): ProjectDto {
    const repoPath = nullableStr(row, 'repo_path')
    const lastReviewedAt = nullableStr(row, 'last_reviewed_at')
    const parsed = projectDtoSchema.safeParse({
      id: projectIdSchema.parse(str(row, 'id')),
      name: str(row, 'name'),
      ...(repoPath === undefined ? {} : { repoPath }),
      scenarioId: scenarioIdSchema.parse(str(row, 'scenario_id')),
      ...(lastReviewedAt === undefined ? {} : { lastReviewedAt }),
    })
    if (!parsed.success) {
      throw new ScenarioError('invalid_project', issueMessage('stored project is invalid', parsed.error.issues), {
        issues: parsed.error.issues,
      })
    }
    return parsed.data
  }

  // -------------------------------------------------------------------------
  // Resource references (M1 thin form)
  // -------------------------------------------------------------------------

  registerResource(input: RegisterResourceInput): RegisterResourceResult {
    return this.store.withTx(() => {
      const idResult =
        input.id === undefined ? undefined : resourceIdSchema.safeParse(input.id)
      if (idResult !== undefined && !idResult.success) {
        throw new ScenarioError('invalid_resource', 'resource id must be res_*')
      }
      const id = idResult === undefined ? newResourceId() : idResult.data
      const device =
        input.deviceId === undefined ? undefined : deviceIdSchema.safeParse(input.deviceId)
      if (device !== undefined && !device.success) {
        throw new ScenarioError('invalid_resource', 'deviceId must be dev_*')
      }
      if (input.description !== undefined && input.description.length === 0) {
        throw new ScenarioError('invalid_resource', 'resource description must not be empty')
      }

      const existing = this.#repo.get('get_resource', id)
      if (existing !== undefined) {
        const current = this.#resourceView(existing)
        if (
          current.description === input.description &&
          current.deviceId === (device === undefined ? undefined : device.data)
        ) {
          return { resource: current, created: false }
        }
      }

      const createdAt =
        existing === undefined ? new Date(this.#now()).toISOString() : str(existing, 'created_at')
      this.#repo.run(
        'upsert_resource',
        id,
        input.description ?? null,
        device === undefined ? null : device.data,
        createdAt,
      )
      this.store.audit('control:scenarios', 'resource.register', `resource:${id}`, {
        created: existing === undefined,
        deviceId: device === undefined ? null : device.data,
      })
      return {
        resource: this.#resourceView(this.#repo.get('get_resource', id) as Row),
        created: existing === undefined,
      }
    })
  }

  getResource(resourceId: string): ScenarioResourceRecord | undefined {
    const id = resourceIdSchema.safeParse(resourceId)
    if (!id.success) return undefined
    const row = this.#repo.get('get_resource', id.data)
    return row === undefined ? undefined : this.#resourceView(row)
  }

  listResources(): ScenarioResourceRecord[] {
    return this.#repo.all('list_resources').map((row) => this.#resourceView(row))
  }

  #resourceView(row: Row): ScenarioResourceRecord {
    const description = nullableStr(row, 'description')
    const deviceId = nullableStr(row, 'device_id')
    return {
      id: resourceIdSchema.parse(str(row, 'id')),
      ...(description === undefined ? {} : { description }),
      ...(deviceId === undefined ? {} : { deviceId: deviceIdSchema.parse(deviceId) }),
      createdAt: str(row, 'created_at'),
    }
  }
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}
