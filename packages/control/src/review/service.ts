/**
 * `ReviewService` — flow(kind=review) configuration, result parsing and Todo
 * dedupe (docs/21 §1.1, §3, §4.6; INV-4; 需求#7/#11).
 *
 * Design invariants:
 *
 * 1. **No second scheduler.** `configure()` publishes a normal FlowDefinition
 *    with `kind='review'` and the caller's `schedule` (a flow trigger). Runs,
 *    retries and catch-up are entirely flow's job.
 * 2. **P10: never guess.** An LLM output that is not one valid
 *    `reviewResultSchema` object collapses to `{evidenceSufficient:false,
 *    findings:[], evidenceRefs:[], conclusion:'不可评估'}`. Nothing is
 *    partially interpreted.
 * 3. **Periodic Todo dedupe.** Every result/Todo carries
 *    `dedupKey = review:<target>:<window>`, and `review_results.dedup_key` is
 *    UNIQUE. Re-running the same interval bucket (or cron minute) returns the
 *    existing row and cannot open a second Todo (需求#7/INV-4).
 * 4. **Todo is the only output.** Review never edits a project or dispatches a
 *    Task by itself; a human decides what the Todo means (需求#8, INV-2).
 *
 * @module @starhive/control/review/service
 */
import {
  flowIdSchema,
  notEvaluableReviewResult,
  projectIdSchema,
  reviewConfigSchema,
  reviewResultSchema,
  reviewTargetKey,
  reviewTargetLabel,
  type FlowRunDto,
  type ReviewConfig,
  type ReviewResult,
  type ReviewTarget,
  type StepDef,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import { ReviewError } from './errors.js'
import {
  REVIEW_MIGRATIONS,
  REVIEW_REPOSITORY,
  REVIEW_STATEMENTS,
} from './repository.js'
import type {
  ReviewConfigRecord,
  ReviewConfigureInput,
  ReviewConfigureResult,
  ReviewListEntry,
  ReviewOutputPort,
  ReviewProcessResult,
  ReviewResultFilter,
  ReviewResultRecord,
  ReviewServiceOptions,
} from './types.js'

type ReviewRepository = RepositoryHandle<typeof REVIEW_STATEMENTS>

export const DEFAULT_REVIEW_RESULT_LIMIT = 100
export const DEFAULT_PENDING_RUN_LIMIT = 500

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new ReviewError('invalid_config', `review row has a non-string "${key}"`)
  }
  return value
}

function nullableStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' ? value : undefined
}

function num(row: Row, key: string): number {
  const value = row[key]
  if (typeof value !== 'number') {
    throw new ReviewError('invalid_config', `review row has a non-number "${key}"`)
  }
  return value
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new ReviewError('invalid_config', `stored ${label} is not valid JSON`)
  }
}

function issueMessage(prefix: string, issues: readonly { path: (string | number)[]; message: string }[]): string {
  return `${prefix}: ${issues
    .map((issue) => `${issue.path.join('.') || '<review>'}: ${issue.message}`)
    .join('; ')}`
}

/** Default display name derived from the configured targets. */
export function defaultReviewName(config: ReviewConfig): string {
  return `Review ${config.targets.map(reviewTargetLabel).join(', ')}`.slice(0, 200)
}

/**
 * Prompt sent to the expert agent. It spells the output contract out verbatim
 * so the parser can reject anything that is not exactly one JSON object.
 */
export function buildReviewPrompt(config: ReviewConfig): string {
  const targets = config.targets
    .map((target) => `- ${reviewTargetLabel(target)} (${target.kind})`)
    .join('\n')
  const evidence = config.evidenceSources.length === 0
    ? '- (none declared; mark evidenceSufficient=false if you cannot inspect the project)'
    : config.evidenceSources.map((source) => `- ${source}`).join('\n')
  return [
    'You are a technical expert performing a periodic project review.',
    'Inspect technical indicators, log/metrics completeness, performance and architecture sanity.',
    '',
    'Targets:',
    targets,
    '',
    'Evidence sources you may read:',
    evidence,
    '',
    'Return exactly one JSON object and nothing else:',
    '{"evidenceSufficient": boolean, "findings": [{"title": string, "severity": "info"|"low"|"medium"|"high"|"critical", "detail": string, "evidenceRefs": string[]}], "evidenceRefs": string[], "conclusion": "可评估"|"不可评估"}',
    '',
    'If evidence is insufficient, set evidenceSufficient=false and conclusion="不可评估"; never guess a health verdict (P10).',
  ].join('\n')
}

/** The frozen `llm_task` step published into the review FlowDefinition. */
export function buildReviewStep(config: ReviewConfig): StepDef {
  return {
    kind: 'llm_task',
    agentDefId: config.expertAgentDefId,
    deviceId: config.expertDeviceId,
    runtime: 'dsh',
    prompt: { kind: 'literal', text: buildReviewPrompt(config) },
  }
}

/** Strip optional markdown fences and parse one JSON object. */
function jsonCandidate(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const text = raw.trim()
  if (text.length === 0) return undefined
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const body = fenced?.[1]?.trim() ?? text
  try {
    return JSON.parse(body)
  } catch {
    const start = body.indexOf('{')
    const end = body.lastIndexOf('}')
    if (start < 0 || end <= start) return undefined
    try {
      return JSON.parse(body.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
}

/**
 * Validate an expert output. Any parse/shape failure → the conservative
 * non-evaluable result; partial data is never salvaged (P10).
 */
export function parseReviewOutput(raw: unknown): ReviewResult {
  const candidate = jsonCandidate(raw)
  if (candidate === undefined) return notEvaluableReviewResult()
  const parsed = reviewResultSchema.safeParse(candidate)
  return parsed.success ? parsed.data : notEvaluableReviewResult()
}

/**
 * Deterministic window key for periodic dedupe:
 * - `interval` → floor(startedAt / intervalMs) bucket;
 * - `cron` → the minute slot (`YYYY-MM-DDTHH:mm`);
 * - `manual` → the run itself (manual reviews are not periodic and must not
 *   silently merge two deliberate invocations).
 */
export function reviewWindowKey(
  schedule: ReviewConfig['schedule'],
  run: Pick<FlowRunDto, 'id' | 'startedAt'>,
): string {
  if (schedule.kind === 'interval') {
    const intervalMs = schedule.intervalMs
    if (intervalMs === undefined || intervalMs <= 0) {
      throw new ReviewError('invalid_config', 'interval review schedule has no intervalMs')
    }
    const started = Date.parse(run.startedAt)
    if (!Number.isFinite(started)) {
      throw new ReviewError('invalid_config', `run ${run.id} has an invalid startedAt`)
    }
    const bucket = Math.floor(started / intervalMs) * intervalMs
    return `interval:${intervalMs}:${new Date(bucket).toISOString()}`
  }
  if (schedule.kind === 'cron') {
    return `cron:${schedule.cron ?? ''}:${run.startedAt.slice(0, 16)}`
  }
  return `manual:${run.id}`
}

function formatTodoBody(
  run: FlowRunDto,
  result: ReviewResult,
  target: ReviewTarget,
  reason: string | undefined,
): string {
  const lines: string[] = []
  if (result.evidenceSufficient) {
    lines.push(`结论：${result.conclusion}`)
  } else {
    lines.push('结论：不可评估（证据不足，按 P10 不做健康结论）')
  }
  lines.push(`评审目标：${reviewTargetLabel(target)} (${target.kind})`)
  lines.push(`FlowRun：${run.id}`)
  if (reason !== undefined) lines.push(`说明：${reason}`)
  lines.push('')
  lines.push('Findings:')
  if (result.findings.length === 0) {
    lines.push('- (none)')
  } else {
    for (const finding of result.findings) {
      const refs = finding.evidenceRefs.length === 0 ? '' : ` [${finding.evidenceRefs.join(', ')}]`
      const detail = finding.detail === undefined ? '' : ` — ${finding.detail}`
      lines.push(`- [${finding.severity}] ${finding.title}${refs}${detail}`)
    }
  }
  lines.push('')
  lines.push(
    `Evidence refs: ${result.evidenceRefs.length === 0 ? '(none)' : result.evidenceRefs.join(', ')}`,
  )
  return lines.join('\n')
}

export class ReviewService {
  readonly store: StoreService

  readonly #flow: ReviewServiceOptions['flow']
  readonly #todo: ReviewServiceOptions['todo']
  readonly #output: ReviewOutputPort | undefined
  readonly #repo: ReviewRepository
  readonly #now: () => number

  constructor(options: ReviewServiceOptions) {
    this.store = options.store
    this.#flow = options.flow
    this.#todo = options.todo
    this.#output = options.output
    this.#now = options.now ?? Date.now
    this.#repo = options.store.registerRepository(REVIEW_REPOSITORY, {
      migrations: REVIEW_MIGRATIONS,
      statements: REVIEW_STATEMENTS,
    })
  }

  // -------------------------------------------------------------------------
  // configuration (flow kind=review + extra config)
  // -------------------------------------------------------------------------

  /**
   * Publish (or re-version) the review FlowDefinition and persist its extra
   * configuration. The flow id is the review identity; a revision keeps it.
   */
  configure(input: ReviewConfigureInput): ReviewConfigureResult {
    const parsed = reviewConfigSchema.safeParse(input.config)
    if (!parsed.success) {
      throw new ReviewError(
        'invalid_config',
        issueMessage('invalid review config', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    const config = parsed.data
    const name = input.name ?? config.name ?? defaultReviewName(config)
    const definition = this.#flow.publishDefinition({
      ...(input.flowId === undefined ? {} : { id: flowIdSchema.parse(input.flowId) }),
      name,
      kind: 'review',
      stepDefs: [buildReviewStep(config)],
      trigger: config.schedule,
    })

    const now = this.#at()
    this.store.withTx(() => {
      this.#repo.run(
        'upsert_config',
        definition.id,
        definition.version,
        name,
        JSON.stringify(config.targets),
        config.expertAgentDefId,
        config.expertDeviceId,
        JSON.stringify(config.evidenceSources),
        JSON.stringify(config.schedule),
        now,
        now,
      )
      this.store.audit('control:review', 'review.configure', `flow:${definition.id}`, {
        version: definition.version,
        name,
        targetCount: config.targets.length,
      })
    })
    return { definition, config: this.#configRecord(this.#repo.get('get_config', definition.id) as Row) }
  }

  /** Task-facing alias: `createReview(config)` publishes the review flow. */
  createReview(
    config: ReviewConfig,
    options: { readonly flowId?: string; readonly name?: string } = {},
  ): ReviewConfigureResult {
    return this.configure({
      config,
      ...(options.flowId === undefined ? {} : { flowId: options.flowId }),
      ...(options.name === undefined ? {} : { name: options.name }),
    })
  }

  /** Every review configuration with its latest flow definition. */
  list(): ReviewListEntry[] {
    return this.#repo.all('list_configs').map((row) => {
      const config = this.#configRecord(row)
      const definition = this.#flow.getDefinition(config.definitionId)
      return {
        config,
        ...(definition === undefined ? {} : { definition }),
      }
    })
  }

  get(definitionId: string): ReviewListEntry | undefined {
    const row = this.#repo.get('get_config', definitionId)
    if (row === undefined) return undefined
    const config = this.#configRecord(row)
    const definition = this.#flow.getDefinition(config.definitionId)
    return { config, ...(definition === undefined ? {} : { definition }) }
  }

  // -------------------------------------------------------------------------
  // result ingestion
  // -------------------------------------------------------------------------

  /**
   * Parse one finished review Run and open one Todo per target.
   *
   * `rawOutput` wins over the optional output port (tests/manual replay). A
   * failed Run, missing output or invalid JSON all yield `不可评估`.
   */
  async processRun(runId: string, rawOutput?: unknown): Promise<ReviewProcessResult> {
    const run = this.#flow.getRun(runId)
    if (run === undefined) {
      throw new ReviewError('run_not_found', 'FlowRun does not exist', { runId })
    }
    if (run.status !== 'succeeded' && run.status !== 'failed') {
      throw new ReviewError('run_not_finished', 'review Run has not finished', {
        runId,
        status: run.status,
      })
    }
    const definition = this.#flow.getDefinition(run.definitionId, run.definitionVersion)
    if (definition === undefined) {
      throw new ReviewError('definition_not_found', 'review FlowDefinition revision is missing', {
        definitionId: run.definitionId,
        version: run.definitionVersion,
      })
    }
    if (definition.kind !== 'review') {
      throw new ReviewError('not_review_run', 'FlowRun is not a review definition', {
        runId,
        kind: definition.kind,
      })
    }
    const configRow = this.#repo.get('get_config', run.definitionId)
    if (configRow === undefined) {
      throw new ReviewError('config_not_found', 'review configuration is missing', {
        definitionId: run.definitionId,
      })
    }
    const config = this.#configRecord(configRow)

    let output = rawOutput
    if (output === undefined && this.#output !== undefined) {
      output = await this.#output.readRunOutput(run)
    }
    const result = run.status === 'succeeded' ? parseReviewOutput(output) : notEvaluableReviewResult()
    const reason = run.status === 'failed'
      ? '评审 Run 失败'
      : result.evidenceSufficient
        ? undefined
        : output === undefined
          ? '未取得评审输出'
          : '评审输出无法解析或未通过结果契约'

    const windowKey = reviewWindowKey(config.config.schedule, run)
    const records: ReviewResultRecord[] = []
    let created = 0

    for (const target of config.config.targets) {
      const targetKey = reviewTargetKey(target)
      const dedupKey = `review:${targetKey}:${windowKey}`
      const existing = this.#repo.get('get_result_by_dedup', dedupKey)
      if (existing !== undefined) {
        records.push(this.#resultRecord(existing))
        continue
      }

      const proposed = this.#todo.propose({
        subject: `review:${targetKey}`,
        subjectKind: 'review',
        ...(target.kind === 'project' ? { subjectId: target.projectId } : {}),
        title: `Review ${reviewTargetLabel(target)} — ${result.conclusion}`,
        body: formatTodoBody(run, result, target, reason),
        dedupKey,
      })
      const createdAt = this.#at()
      this.store.withTx(() => {
        this.#repo.run(
          'insert_result',
          run.id,
          run.definitionId,
          run.definitionVersion,
          targetKey,
          windowKey,
          dedupKey,
          result.evidenceSufficient ? 1 : 0,
          result.conclusion,
          JSON.stringify(result),
          proposed.todo.id,
          createdAt,
        )
        this.store.audit('control:review', 'review.result', `flowRun:${run.id}`, {
          targetKey,
          windowKey,
          dedupKey,
          evidenceSufficient: result.evidenceSufficient,
          conclusion: result.conclusion,
          todoId: proposed.todo.id,
          todoCreated: proposed.created,
        })
      })
      created += 1
      records.push(this.#resultRecord(this.#repo.get('get_result_by_dedup', dedupKey) as Row))
    }

    return { runId: run.id, results: records, created }
  }

  /**
   * Scan recent Runs and ingest every finished review Run. Safe to call
   * repeatedly: per-target dedupe keys make it idempotent.
   */
  async processPending(limit: number = DEFAULT_PENDING_RUN_LIMIT): Promise<ReviewProcessResult[]> {
    const processed: ReviewProcessResult[] = []
    const seen = new Set<string>()
    for (const run of this.#flow.listRuns({ limit })) {
      if (run.status !== 'succeeded' && run.status !== 'failed') continue
      if (seen.has(run.id)) continue
      const definition = this.#flow.getDefinition(run.definitionId, run.definitionVersion)
      if (definition === undefined || definition.kind !== 'review') continue
      const config = this.#repo.get('get_config', run.definitionId)
      if (config === undefined) continue
      const recorded = this.#repo.all('list_results_by_run', run.id).length
      if (recorded >= this.#configRecord(config).config.targets.length) {
        seen.add(run.id)
        continue
      }
      seen.add(run.id)
      processed.push(await this.processRun(run.id))
    }
    return processed
  }

  listResults(filter: ReviewResultFilter = {}): ReviewResultRecord[] {
    const limit = filter.limit ?? DEFAULT_REVIEW_RESULT_LIMIT
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new ReviewError('invalid_config', 'result list limit must be a positive integer')
    }
    return this.#repo
      .all('list_results')
      .map((row) => this.#resultRecord(row))
      .filter((record) => filter.definitionId === undefined || record.definitionId === filter.definitionId)
      .slice(0, limit)
  }

  // -------------------------------------------------------------------------
  // row mapping
  // -------------------------------------------------------------------------

  #configRecord(row: Row): ReviewConfigRecord {
    const parsed = reviewConfigSchema.safeParse({
      name: str(row, 'name'),
      targets: parseJson(str(row, 'targets_json'), 'targets'),
      expertAgentDefId: str(row, 'expert_agent_def_id'),
      expertDeviceId: str(row, 'expert_device_id'),
      evidenceSources: parseJson(str(row, 'evidence_sources_json'), 'evidenceSources'),
      schedule: parseJson(str(row, 'schedule_json'), 'schedule'),
    })
    if (!parsed.success) {
      throw new ReviewError(
        'invalid_config',
        issueMessage('stored review config is invalid', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    return {
      definitionId: str(row, 'definition_id'),
      definitionVersion: str(row, 'definition_version'),
      name: str(row, 'name'),
      config: parsed.data,
      createdAt: str(row, 'created_at'),
      updatedAt: str(row, 'updated_at'),
    }
  }

  #resultRecord(row: Row): ReviewResultRecord {
    const parsed = reviewResultSchema.safeParse(parseJson(str(row, 'result_json'), 'result'))
    if (!parsed.success) {
      throw new ReviewError(
        'invalid_config',
        issueMessage('stored review result is invalid', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    const targetKey = str(row, 'target_key')
    const todoId = nullableStr(row, 'todo_id')
    return {
      resultId: num(row, 'id'),
      flowRunId: str(row, 'flow_run_id'),
      definitionId: str(row, 'definition_id'),
      definitionVersion: str(row, 'definition_version'),
      target: targetFromKey(targetKey),
      targetKey,
      windowKey: str(row, 'window_key'),
      dedupKey: str(row, 'dedup_key'),
      evidenceSufficient: num(row, 'evidence_sufficient') === 1,
      conclusion: parsed.data.conclusion,
      result: parsed.data,
      ...(todoId === undefined ? {} : { todoId }),
      createdAt: str(row, 'created_at'),
    }
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}

/** Reconstruct the target from its stable key (`project:<id>` / `repo:<path>`). */
export function targetFromKey(key: string): ReviewTarget {
  if (key.startsWith('project:')) {
    return { kind: 'project', projectId: projectIdSchema.parse(key.slice('project:'.length)) }
  }
  if (key.startsWith('repo:')) {
    return { kind: 'repo', repoPath: key.slice('repo:'.length) }
  }
  // The key is generated by this module; an unknown shape is data corruption.
  throw new ReviewError('invalid_config', `unknown review target key: ${key}`)
}
