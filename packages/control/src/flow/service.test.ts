import { describe, expect, it } from 'vitest'
import {
  newAgentId,
  newDeviceId,
  taskIdSchema,
  todoIdSchema,
  type FlowRunDto,
  type FlowTrigger,
  type StepDef,
  type TaskId,
  type TaskStatus,
  type TodoDecisionAction,
  type TodoDto,
} from '@starhive/contracts'
import { useTempStores } from '../core/store/test-helpers.js'
import type { SubmitInput, SubmitResult, TaskTerminalListener, TaskView } from '../tasks/index.js'
import type {
  ProposeTodoInput,
  ProposeTodoResult,
  TodoDecisionListener,
} from '../todo/index.js'
import type { FlowTasksPort, FlowTodoPort } from './index.js'
import { FlowService, LATEST_AGENT_VERSION, renderPrompt } from './service.js'
import { FlowError } from './errors.js'

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-03-04T05:06:07.000Z')
const AGENT = newAgentId()
const DEVICE = newDeviceId()

const WEB_PRINCIPAL = { kind: 'web_user' as const, userId: 'web' }

function llmStep(text = 'do work', overrides: Record<string, unknown> = {}): StepDef {
  return {
    kind: 'llm_task',
    agentDefId: AGENT,
    deviceId: DEVICE,
    version: 'v1',
    prompt: { kind: 'literal', text },
    ...overrides,
  } as StepDef
}

function commandStep(overrides: Record<string, unknown> = {}): StepDef {
  return {
    kind: 'command',
    agentDefId: AGENT,
    deviceId: DEVICE,
    version: 'v1',
    command: 'echo',
    args: ['hello'],
    ...overrides,
  } as StepDef
}

function approvalStep(prompt = 'approve?'): StepDef {
  return { kind: 'human_approval', prompt }
}

function intervalTrigger(catchUp: 'skip' | 'once' | 'all'): FlowTrigger {
  return { kind: 'interval', intervalMs: 60_000, catchUp }
}

function taskView(taskId: TaskId, status: TaskStatus): TaskView {
  return { task: { taskId, status } } as unknown as TaskView
}

interface MockTasks extends FlowTasksPort {
  readonly submitted: SubmitInput[]
  readonly statuses: Map<TaskId, TaskStatus>
  readonly listeners: Set<TaskTerminalListener>
  emit(taskId: TaskId, status: TaskStatus): void
  setStatus(taskId: TaskId, status: TaskStatus): void
}

function makeTasks(): MockTasks {
  const submitted: SubmitInput[] = []
  const statuses = new Map<TaskId, TaskStatus>()
  const listeners = new Set<TaskTerminalListener>()
  let counter = 0
  return {
    submitted,
    statuses,
    listeners,
    submit(input) {
      submitted.push(input)
      counter += 1
      const taskId = taskIdSchema.parse(`tsk_flow_${counter}`) as TaskId
      statuses.set(taskId, 'queued')
      const result: SubmitResult = {
        created: true,
        task: taskView(taskId, 'queued'),
      }
      return result
    },
    get(taskId) {
      const status = statuses.get(taskId)
      return status === undefined ? undefined : taskView(taskId, status)
    },
    onTaskTerminal(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setStatus(taskId, status) {
      statuses.set(taskId, status)
    },
    emit(taskId, status) {
      statuses.set(taskId, status)
      const view = taskView(taskId, status)
      for (const listener of [...listeners]) listener(view)
    },
  }
}

interface MockTodo extends FlowTodoPort {
  readonly proposed: ProposeTodoInput[]
  readonly listeners: Set<TodoDecisionListener>
  emitDecision(todoId: string, action: TodoDecisionAction): void
}

function makeTodo(): MockTodo {
  const proposed: ProposeTodoInput[] = []
  const listeners = new Set<TodoDecisionListener>()
  let counter = 0
  return {
    proposed,
    listeners,
    propose(input: ProposeTodoInput): ProposeTodoResult {
      proposed.push(input)
      counter += 1
      const id = todoIdSchema.parse(`todo_flow_${counter}`)
      const todo = {
        id,
        subject: input.subject,
        subjectKind: input.subjectKind ?? 'system',
        title: input.title,
        body: input.body,
        dedupKey: input.dedupKey,
        proposedAt: new Date(NOW).toISOString(),
        status: 'proposed',
        dispatchedTaskIds: [],
      } as unknown as TodoDto
      return { todo, created: true }
    },
    onDecision(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emitDecision(todoId, action) {
      const todo = { id: todoId, status: 'proposed' } as unknown as TodoDto
      for (const listener of [...listeners]) listener(todo, action)
    },
  }
}

interface Harness {
  readonly store: ReturnType<typeof openStore>
  readonly tasks: MockTasks
  readonly todo: MockTodo
  readonly service: FlowService
  readonly clock: { value: number }
}

function makeHarness(
  options: {
    home?: string
    store?: ReturnType<typeof openStore>
    open?: boolean
    tasks?: MockTasks
    todo?: MockTodo
  } = {},
): Harness {
  const clock = { value: NOW }
  const store = options.store ?? openStore({ home: options.home ?? tempHome() })
  const tasks = options.tasks ?? makeTasks()
  const todo = options.todo ?? makeTodo()
  const service = new FlowService({
    store,
    tasks,
    todo,
    now: () => clock.value,
    principal: WEB_PRINCIPAL,
  })
  if (options.open !== false) service.open()
  return { store, tasks, todo, service, clock }
}

function publish(
  harness: Harness,
  stepDefs: StepDef[] = [llmStep()],
  overrides: Record<string, unknown> = {},
) {
  return harness.service.publishDefinition({
    name: 'nightly review',
    kind: 'automation',
    stepDefs,
    ...overrides,
  })
}

describe('FlowDefinition versioning', () => {
  it('creates v1 and publishes immutable v2 revisions for the same id', () => {
    const harness = makeHarness()
    const v1 = publish(harness, [llmStep('one')])
    const v2 = publish(harness, [llmStep('two')], { id: v1.id })

    expect(v1.version).toBe('v1')
    expect(v2.version).toBe('v2')
    expect(harness.service.getDefinition(v1.id)?.version).toBe('v2')
    expect(harness.service.getDefinition(v1.id, 'v1')?.stepDefs[0]).toMatchObject({
      kind: 'llm_task',
    })
    expect(harness.service.listDefinitionVersions(v1.id).map((d) => d.version)).toEqual([
      'v1',
      'v2',
    ])
    expect(harness.service.listDefinitions()).toHaveLength(1)
  })

  it('rejects an existing (id, version) and unknown ids', () => {
    const harness = makeHarness()
    const v1 = publish(harness)
    expect(() => publish(harness, [llmStep()], { id: v1.id, version: 'v1' })).toThrow(FlowError)
    try {
      publish(harness, [llmStep()], { id: v1.id, version: 'v1' })
    } catch (error) {
      expect((error as FlowError).code).toBe('definition_version_exists')
    }
    expect(() => harness.service.start('flow_missing')).toThrow(FlowError)
  })

  it('deletes a revision or the whole definition idempotently', () => {
    const harness = makeHarness()
    const v1 = publish(harness)
    const v2 = publish(harness, [llmStep('two')], { id: v1.id })

    expect(harness.service.deleteDefinition(v1.id, 'v2')).toBe(true)
    expect(harness.service.getDefinition(v1.id)?.version).toBe('v1')
    expect(harness.service.deleteDefinition(v1.id, 'v2')).toBe(false)
    expect(harness.service.deleteDefinition(v1.id)).toBe(true)
    expect(harness.service.listDefinitionVersions(v1.id)).toEqual([])
    expect(v2.version).toBe('v2')
  })

  it('validates step definitions at publish time', () => {
    const harness = makeHarness()
    expect(() => publish(harness, [])).toThrow(FlowError)
    expect(() =>
      publish(harness, [{ kind: 'human_approval', prompt: '' } as StepDef]),
    ).toThrow(FlowError)
  })
})

describe('sequential orchestration', () => {
  it('runs llm_task → command → human_approval to success', () => {
    const harness = makeHarness()
    const definition = publish(harness, [
      llmStep('first'),
      commandStep(),
      approvalStep('ship it?'),
    ])

    const started = harness.service.start(definition.id)
    expect(started.status).toBe('running')
    expect(started.stepAttempts[0]).toMatchObject({ stepIndex: 0, status: 'running' })
    expect(harness.tasks.submitted).toHaveLength(1)
    const first = harness.tasks.submitted[0] as SubmitInput
    expect(first.entry).toBe('direct')
    expect(first.principal).toEqual(WEB_PRINCIPAL)
    expect(first.kind).toBe('job')
    expect(first.runtime).toBe('dsh')
    expect(first.prompt).toBe('first')
    expect(first.flowRunId).toBe(started.id)
    expect(first.requestKey.callerScope).toBe(`flow_run:${started.id}`)
    expect(first.requestKey.key).toBe(`flow:${started.id}:step:0`)
    expect(first.dispatchTarget).toEqual({
      agentDefId: AGENT,
      version: 'v1',
      deviceId: DEVICE,
    })

    const firstTask = started.stepAttempts[0]?.taskId
    expect(firstTask).toBeDefined()
    harness.tasks.emit(firstTask as TaskId, 'succeeded')

    expect(harness.tasks.submitted).toHaveLength(2)
    const second = harness.tasks.submitted[1] as SubmitInput
    expect(second.command).toEqual({ command: 'echo', args: ['hello'] })
    expect(second.requestKey.key).toBe(`flow:${started.id}:step:1`)

    const secondTask = secondTaskId(harness, started.id)
    harness.tasks.emit(secondTask, 'succeeded')

    expect(harness.todo.proposed).toHaveLength(1)
    const waiting = harness.service.getRun(started.id) as FlowRunDto
    expect(waiting.status).toBe('waiting_approval')
    expect(waiting.stepAttempts[2]).toMatchObject({ status: 'running' })

    const todo = harness.todo.proposed[0] as ProposeTodoInput
    expect(todo.subjectKind).toBe('system')
    expect(todo.body).toBe('ship it?')
    harness.todo.emitDecision(todoIdFor(harness, started.id), 'accept')

    const finished = harness.service.getRun(started.id) as FlowRunDto
    expect(finished.status).toBe('succeeded')
    expect(finished.finishedAt).toBe(new Date(NOW).toISOString())
    expect(finished.stepAttempts.map((attempt) => attempt.status)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
    ])
  })

  it('renders template prompts from frozen inputs and defaults missing versions', () => {
    const harness = makeHarness()
    const definition = publish(harness, [
      llmStep('review {{repo}}', {
        version: undefined,
        prompt: { kind: 'template', template: 'review {{repo}}' },
      }),
    ])
    const run = harness.service.start(definition.id, undefined, { repo: 'starhive' })
    expect((harness.tasks.submitted[0] as SubmitInput).prompt).toBe('review starhive')
    expect((harness.tasks.submitted[0] as SubmitInput).dispatchTarget.version).toBe(
      LATEST_AGENT_VERSION,
    )
    expect(run.inputs).toEqual({ repo: 'starhive' })
  })

  it('fails the Run and skips later steps when a Task fails', () => {
    const harness = makeHarness()
    const definition = publish(harness, [llmStep('a'), llmStep('b'), llmStep('c')])
    const run = harness.service.start(definition.id)

    harness.tasks.emit(run.stepAttempts[0]?.taskId as TaskId, 'failed')

    const failed = harness.service.getRun(run.id) as FlowRunDto
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('task failed')
    expect(failed.stepAttempts.map((attempt) => attempt.status)).toEqual([
      'failed',
      'skipped',
      'skipped',
    ])
    expect(harness.tasks.submitted).toHaveLength(1)
  })

  it('parks an uncertain step, then continues after human resolution', () => {
    const harness = makeHarness()
    const definition = publish(harness, [llmStep('a'), llmStep('b')])
    const run = harness.service.start(definition.id)
    const firstTask = run.stepAttempts[0]?.taskId as TaskId

    harness.tasks.emit(firstTask, 'uncertain')
    const parked = harness.service.getRun(run.id) as FlowRunDto
    expect(parked.status).toBe('running')
    expect(parked.stepAttempts[0]?.status).toBe('uncertain')
    expect(harness.tasks.submitted).toHaveLength(1)

    // A human resolution lands as a terminal transition on the same Task.
    harness.tasks.emit(firstTask, 'succeeded')
    const resumed = harness.service.getRun(run.id) as FlowRunDto
    expect(resumed.stepAttempts[0]?.status).toBe('succeeded')
    expect(resumed.stepAttempts[1]?.status).toBe('running')
    expect(harness.tasks.submitted).toHaveLength(2)
  })
})

describe('human approval linkage', () => {
  it('cancels the Run when the approval Todo is dismissed', () => {
    const harness = makeHarness()
    const definition = publish(harness, [approvalStep()])
    const run = harness.service.start(definition.id)
    expect(harness.service.getRun(run.id)?.status).toBe('waiting_approval')

    harness.todo.emitDecision(todoIdFor(harness, run.id), 'dismiss')

    const cancelled = harness.service.getRun(run.id) as FlowRunDto
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.stepAttempts[0]).toMatchObject({ status: 'failed' })
    expect(cancelled.stepAttempts[0]?.error).toContain('dismiss')
  })

  it('keeps waiting on defer and ignores decisions for unrelated Todos', () => {
    const harness = makeHarness()
    const definition = publish(harness, [approvalStep()])
    const run = harness.service.start(definition.id)

    harness.todo.emitDecision(todoIdFor(harness, run.id), 'defer')
    harness.todo.emitDecision('todo_unrelated', 'accept')

    expect(harness.service.getRun(run.id)?.status).toBe('waiting_approval')
  })
})

describe('snapshot freeze and restart resume', () => {
  it('pins a Run to its definition revision after a newer version is published', () => {
    const harness = makeHarness()
    const v1 = publish(harness, [llmStep('old prompt')])
    const run1 = harness.service.start(v1.id)
    const before = harness.service.getRun(run1.id) as FlowRunDto

    publish(harness, [llmStep('new prompt')], { id: v1.id })
    expect(harness.service.getRun(run1.id)).toEqual(before)

    const run2 = harness.service.start(v1.id)
    expect((harness.tasks.submitted[0] as SubmitInput).prompt).toBe('old prompt')
    expect((harness.tasks.submitted[1] as SubmitInput).prompt).toBe('new prompt')
    expect((harness.service.getRun(run1.id) as FlowRunDto).definitionVersion).toBe('v1')
    expect((harness.service.getRun(run2.id) as FlowRunDto).definitionVersion).toBe('v2')
  })

  it('resumes from the stored snapshot on a fresh service/store after restart', () => {
    const home = tempHome()
    const first = makeHarness({ home })
    const definition = publish(first, [llmStep('A'), llmStep('B'), llmStep('C')])
    const run = first.service.start(definition.id)
    const taskA = run.stepAttempts[0]?.taskId as TaskId

    first.tasks.emit(taskA, 'succeeded')
    const taskB = secondTaskId(first, run.id)

    // Publish a new revision, then simulate a restart: the in-flight Run must
    // continue from its v1 snapshot, not the v2 definition.
    publish(first, [llmStep('A2'), llmStep('B2'), llmStep('C2')], { id: definition.id })
    first.service.close()
    first.store.close()
    first.tasks.setStatus(taskB, 'succeeded') // terminal evidence landed while down

    const second = makeHarness({ home, tasks: first.tasks, todo: first.todo })
    const resumed = second.service.resume(run.id) as FlowRunDto
    expect(resumed.definitionVersion).toBe('v1')
    expect(resumed.stepAttempts[0]?.status).toBe('succeeded')
    expect(resumed.stepAttempts[1]?.status).toBe('succeeded')
    expect(resumed.stepAttempts[2]?.status).toBe('running')
    expect((second.tasks.submitted.at(-1) as SubmitInput).prompt).toBe('C')

    const taskC = attemptTaskId(second, run.id, 2)
    second.tasks.emit(taskC, 'succeeded')
    expect(second.service.getRun(run.id)?.status).toBe('succeeded')
  })
})

describe('persistent triggers and catch-up', () => {
  it('applies skip / once / all catch-up policies and advances the baseline', () => {
    const harness = makeHarness()
    const skip = publish(harness, [llmStep()], {
      name: 'skip',
      trigger: intervalTrigger('skip'),
    })
    const once = publish(harness, [llmStep()], {
      name: 'once',
      trigger: intervalTrigger('once'),
    })
    const all = publish(harness, [llmStep()], {
      name: 'all',
      trigger: intervalTrigger('all'),
    })
    expect(harness.service.listTriggers()).toHaveLength(3)

    harness.clock.value = NOW + 5 * 60_000
    const report = harness.service.runScheduler(harness.clock.value)
    expect(report.triggersScanned).toBe(3)
    expect(report.skippedOccurrences).toBe(5)
    expect(report.fired).toHaveLength(6)

    const runs = harness.service.listRuns()
    expect(runs.filter((run) => run.definitionId === skip.id)).toHaveLength(0)
    expect(runs.filter((run) => run.definitionId === once.id)).toHaveLength(1)
    expect(runs.filter((run) => run.definitionId === all.id)).toHaveLength(5)

    // The same instant cannot fire again: the baseline advanced to now.
    const second = harness.service.runScheduler(harness.clock.value)
    expect(second.fired).toEqual([])
    expect(harness.service.listRuns()).toHaveLength(6)
  })

  it('fires manual triggers without catch-up semantics', () => {
    const harness = makeHarness()
    const definition = publish(harness, [llmStep()], {
      trigger: { kind: 'manual', catchUp: 'skip' },
    })
    const trigger = harness.service.listTriggers().find(
      (entry) => entry.definitionId === definition.id,
    )
    expect(trigger).toBeDefined()

    const run = harness.service.fireTrigger(trigger?.triggerId as string)
    expect(run.definitionId).toBe(definition.id)
    expect(run.triggerId).toBe(trigger?.triggerId)
    expect(harness.tasks.submitted).toHaveLength(1)
    expect(harness.service.runScheduler(NOW + 60_000).fired).toEqual([])
    expect(() => harness.service.fireTrigger('trg_missing')).toThrow(FlowError)
  })

  it('drops the trigger when a new revision omits it', () => {
    const harness = makeHarness()
    const v1 = publish(harness, [llmStep()], { trigger: intervalTrigger('all') })
    expect(harness.service.listTriggers()).toHaveLength(1)
    publish(harness, [llmStep()], { id: v1.id })
    expect(harness.service.listTriggers()).toHaveLength(0)
  })
})

describe('helpers', () => {
  it('renders literals and templates with JSON/string inputs', () => {
    expect(renderPrompt({ kind: 'literal', text: 'hi' }, {})).toBe('hi')
    expect(
      renderPrompt({ kind: 'template', template: 'a={{a}} b={{ b }} c={{missing}}' }, {
        a: 'x',
        b: 2,
      }),
    ).toBe('a=x b=2 c=')
  })
})

/** Task id of the attempt at `stepIndex` on a run. */
function attemptTaskId(harness: Harness, runId: string, stepIndex: number): TaskId {
  const attempt = harness.service.getRun(runId)?.stepAttempts[stepIndex]
  if (attempt?.taskId === undefined) throw new Error(`no task at step ${stepIndex}`)
  return attempt.taskId
}

function secondTaskId(harness: Harness, runId: string): TaskId {
  return attemptTaskId(harness, runId, 1)
}

function todoIdFor(harness: Harness, runId: string): string {
  const run = harness.service.getRun(runId)
  const todoId = run?.stepAttempts.find((attempt) => attempt.todoId !== undefined)?.todoId
  if (todoId === undefined) throw new Error('run has no approval todo')
  return todoId
}
