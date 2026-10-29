import { describe, expect, it } from 'vitest'
import {
  newAgentId,
  newDeviceId,
  newProjectId,
  flowRunIdSchema,
  taskIdSchema,
  type FlowTrigger,
  type ReviewConfig,
  type ReviewTarget,
  type TaskId,
  type TaskStatus,
} from '@starhive/contracts'
import { useTempStores } from '../core/store/test-helpers.js'
import { FlowService, type FlowTasksPort } from '../flow/index.js'
import { TodoService } from '../todo/index.js'
import { parseReviewOutput, reviewWindowKey } from './service.js'
import { ReviewService } from './service.js'

type SubmitInput = Parameters<FlowTasksPort['submit']>[0]
type SubmitResult = ReturnType<FlowTasksPort['submit']>
type TaskTerminalListener = Parameters<FlowTasksPort['onTaskTerminal']>[0]
type TaskView = Parameters<TaskTerminalListener>[0]

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-10-30T08:00:00.000Z')
const AGENT = newAgentId()
const DEVICE = newDeviceId()
const PROJECT = newProjectId()

const TARGET: ReviewTarget = { kind: 'project', projectId: PROJECT }
const CONFIG: ReviewConfig = {
  targets: [TARGET],
  expertAgentDefId: AGENT,
  expertDeviceId: DEVICE,
  evidenceSources: ['logs:/var/log/starhive'],
  schedule: { kind: 'interval', intervalMs: 60_000, catchUp: 'skip' },
}

function validOutput(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    evidenceSufficient: true,
    findings: [
      {
        title: 'metrics missing one dashboard',
        severity: 'medium',
        detail: 'no latency panel',
        evidenceRefs: ['art_metrics'],
      },
    ],
    evidenceRefs: ['art_metrics'],
    conclusion: '可评估',
    ...overrides,
  })
}

function taskView(taskId: TaskId, status: TaskStatus): TaskView {
  return { task: { taskId, status } } as unknown as TaskView
}

interface MockTasks extends FlowTasksPort {
  readonly submitted: SubmitInput[]
  readonly listeners: Set<TaskTerminalListener>
  emit(taskId: TaskId, status: TaskStatus): void
}

function makeTasks(): MockTasks {
  const submitted: SubmitInput[] = []
  const listeners = new Set<TaskTerminalListener>()
  let counter = 0
  return {
    submitted,
    listeners,
    submit(input) {
      submitted.push(input)
      counter += 1
      const taskId = taskIdSchema.parse(`tsk_review_${counter}`) as TaskId
      // Emit after the flow transaction that records the attempt.
      queueMicrotask(() => this.emit(taskId, 'succeeded'))
      const result: SubmitResult = { created: true, task: taskView(taskId, 'queued') }
      return result
    },
    get(taskId) {
      return taskView(taskId, 'succeeded')
    },
    onTaskTerminal(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(taskId, status) {
      const view = taskView(taskId, status)
      for (const listener of [...listeners]) listener(view)
    },
  }
}

function intervalTrigger(): FlowTrigger {
  return { kind: 'interval', intervalMs: 60_000, catchUp: 'skip' }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition was not met in time')
}

async function harness(output?: string) {
  const home = tempHome()
  const store = openStore({ home })
  const todo = new TodoService({ store, now: () => NOW })
  const tasks = makeTasks()
  const flow = new FlowService({ store, tasks, todo, now: () => NOW })
  flow.open()
  const review = new ReviewService({
    store,
    flow,
    todo,
    now: () => NOW,
    ...(output === undefined
      ? {}
      : { output: { readRunOutput: () => output } }),
  })
  return { store, todo, tasks, flow, review }
}

describe('review result parsing (P10)', () => {
  it('accepts one valid JSON object, including fenced output', () => {
    expect(parseReviewOutput(validOutput()).conclusion).toBe('可评估')
    expect(parseReviewOutput(`\`\`\`json\n${validOutput()}\n\`\`\``).evidenceSufficient).toBe(
      true,
    )
  })

  it('collapses invalid JSON and contract violations to 不可评估', () => {
    expect(parseReviewOutput('not json').conclusion).toBe('不可评估')
    expect(parseReviewOutput('{"evidenceSufficient":false,"findings":[],"evidenceRefs":[],"conclusion":"可评估"}')).toEqual({
      evidenceSufficient: false,
      findings: [],
      evidenceRefs: [],
      conclusion: '不可评估',
    })
  })
})

describe('reviewWindowKey', () => {
  it('buckets interval runs into the same window', () => {
    const first = reviewWindowKey(intervalTrigger(), {
      id: flowRunIdSchema.parse('flr_a'),
      startedAt: '2026-10-30T08:00:01.000Z',
    })
    const second = reviewWindowKey(intervalTrigger(), {
      id: flowRunIdSchema.parse('flr_b'),
      startedAt: '2026-10-30T08:00:59.000Z',
    })
    expect(first).toBe(second)
    expect(first).toContain('interval:60000:')
  })

  it('uses the cron minute and per-run manual identity', () => {
    expect(
      reviewWindowKey(
        { kind: 'cron', cron: '1/2/3', catchUp: 'skip' },
        { id: flowRunIdSchema.parse('flr_a'), startedAt: '2026-10-30T08:00:01.000Z' },
      ),
    ).toBe('cron:1/2/3:2026-10-30T08:00')
    expect(
      reviewWindowKey(
        { kind: 'manual', catchUp: 'skip' },
        { id: flowRunIdSchema.parse('flr_a'), startedAt: '2026-10-30T08:00:01.000Z' },
      ),
    ).toBe('manual:flr_a')
  })
})

describe('ReviewService configuration', () => {
  it('publishes a kind=review flow definition with the expert llm_task and schedule', async () => {
    const { store, flow, review } = await harness()
    void store
    const result = review.configure({ name: 'weekly project review', config: CONFIG })

    expect(result.definition.kind).toBe('review')
    expect(result.definition.name).toBe('weekly project review')
    expect(result.definition.stepDefs[0]?.kind).toBe('llm_task')
    expect(result.definition.trigger?.kind).toBe('interval')
    expect(flow.getDefinition(result.definition.id)?.kind).toBe('review')
    expect(review.list()).toHaveLength(1)
    expect(review.get(result.definition.id)?.config.config.targets).toEqual([TARGET])
  })

  it('rejects an invalid review configuration', async () => {
    const { review } = await harness()
    expect(() =>
      review.configure({
        config: { ...CONFIG, targets: [] } as unknown as ReviewConfig,
      }),
    ).toThrow(/invalid review config/)
  })
})

describe('ReviewService result ingestion + dedupe', () => {
  it('opens one Todo per target/window and dedupes repeated runs in the same window', async () => {
    const { todo, flow, review } = await harness(validOutput())
    const configured = review.configure({ config: CONFIG })
    const trigger = flow
      .listTriggers()
      .find((item) => item.definitionId === configured.definition.id)
    expect(trigger).toBeDefined()

    const first = flow.fireTrigger(trigger!.triggerId)
    await waitFor(() => flow.getRun(first.id)?.status === 'succeeded')
    const firstReport = await review.processRun(first.id)
    expect(firstReport.created).toBe(1)
    expect(firstReport.results[0]?.evidenceSufficient).toBe(true)
    expect(firstReport.results[0]?.conclusion).toBe('可评估')

    const second = flow.fireTrigger(trigger!.triggerId)
    await waitFor(() => flow.getRun(second.id)?.status === 'succeeded')
    const secondReport = await review.processRun(second.id)
    expect(secondReport.created).toBe(0)
    expect(secondReport.results[0]?.dedupKey).toBe(firstReport.results[0]?.dedupKey)

    const reviews = todo.list({ subjectKind: 'review' })
    expect(reviews).toHaveLength(1)
    expect(reviews[0]?.dedupKey).toMatch(/^review:project:prj_.+:interval:60000:/)
    expect(reviews[0]?.subjectId).toBe(PROJECT)
    expect(reviews[0]?.body).toContain('结论：可评估')
    expect(reviews[0]?.body).toContain('metrics missing one dashboard')

    expect(review.listResults()).toHaveLength(1)
  })

  it('marks an unparseable output as 不可评估 and never guesses', async () => {
    const { todo, flow, review } = await harness('the model said everything is fine')
    const configured = review.configure({ config: CONFIG })
    const trigger = flow
      .listTriggers()
      .find((item) => item.definitionId === configured.definition.id)!
    const run = flow.fireTrigger(trigger.triggerId)
    await waitFor(() => flow.getRun(run.id)?.status === 'succeeded')

    const report = await review.processRun(run.id)
    expect(report.results[0]?.evidenceSufficient).toBe(false)
    expect(report.results[0]?.conclusion).toBe('不可评估')
    const todoItem = todo.list({ subjectKind: 'review' })[0]
    expect(todoItem?.body).toContain('不可评估')
    expect(todoItem?.body).toContain('评审输出无法解析')
  })

  it('refuses to ingest a Run that has not finished', async () => {
    const { flow, review } = await harness(validOutput())
    const configured = review.configure({ config: CONFIG })
    const run = flow.start(configured.definition.id)
    // Mock tasks emit asynchronously; the Run is still running here.
    await expect(review.processRun(run.id)).rejects.toMatchObject({ code: 'run_not_finished' })
  })
})
