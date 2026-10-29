import { describe, expect, it } from 'vitest'
import {
  newAgentId,
  newDeviceId,
  newFlowId,
  newFlowRunId,
  newScenarioId,
  newTaskId,
  newTodoId,
} from './ids.js'
import {
  FLOW_KINDS,
  STEP_ATTEMPT_STATUSES,
  flowDefinitionDtoSchema,
  flowRunDtoSchema,
  flowTriggerSchema,
  stepAttemptDtoSchema,
  stepDefSchema,
  isTerminalFlowRunStatus,
} from './flow.js'

const CREATED_AT = '2026-10-29T00:00:00.000Z'

function llmStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'llm_task',
    agentDefId: newAgentId(),
    deviceId: newDeviceId(),
    prompt: { kind: 'literal', text: 'do the thing' },
    ...overrides,
  }
}

function commandStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'command',
    agentDefId: newAgentId(),
    deviceId: newDeviceId(),
    command: 'echo',
    args: ['hello'],
    ...overrides,
  }
}

function approvalStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'human_approval',
    prompt: 'approve the release',
    ...overrides,
  }
}

function makeDefinition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newFlowId(),
    name: 'nightly review',
    kind: 'review',
    version: 'v1',
    stepDefs: [llmStep(), commandStep(), approvalStep()],
    trigger: { kind: 'interval', intervalMs: 60_000, catchUp: 'once' },
    scenarioIds: [newScenarioId()],
    createdAt: CREATED_AT,
    ...overrides,
  }
}

describe('step definitions', () => {
  it('accepts all three M3 step kinds', () => {
    for (const step of [llmStep(), commandStep(), approvalStep()]) {
      expect(stepDefSchema.safeParse(step).success).toBe(true)
    }
  })

  it('defaults llm_task/command runtime to dsh and keeps template prompts', () => {
    const llm = stepDefSchema.parse(
      llmStep({ prompt: { kind: 'template', template: 'review {{repo}}' } }),
    )
    expect(llm.kind).toBe('llm_task')
    if (llm.kind === 'llm_task') {
      expect(llm.runtime).toBe('dsh')
      expect(llm.prompt).toEqual({ kind: 'template', template: 'review {{repo}}' })
    }
    const command = stepDefSchema.parse(commandStep())
    expect(command.kind).toBe('command')
    if (command.kind === 'command') expect(command.runtime).toBe('dsh')
  })

  it('rejects unknown kinds, malformed prompts and non-positive approval timeouts', () => {
    expect(stepDefSchema.safeParse({ kind: 'http', url: 'http://x' }).success).toBe(false)
    expect(stepDefSchema.safeParse(llmStep({ prompt: {} })).success).toBe(false)
    expect(stepDefSchema.safeParse(llmStep({ prompt: { kind: 'literal', text: '' } })).success).toBe(
      false,
    )
    expect(stepDefSchema.safeParse(approvalStep({ timeoutMs: 0 })).success).toBe(false)
    expect(stepDefSchema.safeParse(commandStep({ command: '' })).success).toBe(false)
  })

  it('requires an execution target on executable steps', () => {
    const missingAgent = llmStep()
    delete missingAgent.agentDefId
    expect(stepDefSchema.safeParse(missingAgent).success).toBe(false)
    const missingDevice = commandStep()
    delete missingDevice.deviceId
    expect(stepDefSchema.safeParse(missingDevice).success).toBe(false)
  })
})

describe('flow triggers', () => {
  it('accepts cron, interval and manual shapes', () => {
    expect(flowTriggerSchema.safeParse({ kind: 'cron', cron: '*/2 * *', catchUp: 'all' }).success).toBe(
      true,
    )
    expect(flowTriggerSchema.safeParse({ kind: 'interval', intervalMs: 5_000 }).success).toBe(true)
    expect(flowTriggerSchema.safeParse({ kind: 'manual' }).success).toBe(true)
  })

  it('defaults catchUp to skip', () => {
    const trigger = flowTriggerSchema.parse({ kind: 'interval', intervalMs: 1_000 })
    expect(trigger.catchUp).toBe('skip')
  })

  it('requires the schedule field matching the kind and rejects stray fields', () => {
    expect(flowTriggerSchema.safeParse({ kind: 'cron' }).success).toBe(false)
    expect(flowTriggerSchema.safeParse({ kind: 'interval' }).success).toBe(false)
    expect(flowTriggerSchema.safeParse({ kind: 'interval', intervalMs: 0 }).success).toBe(false)
    expect(
      flowTriggerSchema.safeParse({ kind: 'interval', intervalMs: 1_000, cron: '0 * *' }).success,
    ).toBe(false)
    expect(flowTriggerSchema.safeParse({ kind: 'manual', intervalMs: 1_000 }).success).toBe(false)
  })
})

describe('FlowDefinition DTO', () => {
  it('accepts a versioned definition with trigger and scenario links', () => {
    expect(flowDefinitionDtoSchema.safeParse(makeDefinition()).success).toBe(true)
  })

  it('accepts the full kind enum and defaults scenarioIds to empty', () => {
    for (const kind of FLOW_KINDS) {
      const definition = makeDefinition({ kind })
      delete definition.scenarioIds
      delete definition.trigger
      const parsed = flowDefinitionDtoSchema.parse(definition)
      expect(parsed.kind).toBe(kind)
      expect(parsed.scenarioIds).toEqual([])
      expect(parsed.trigger).toBeUndefined()
    }
  })

  it('requires a non-empty step list and a version', () => {
    expect(flowDefinitionDtoSchema.safeParse(makeDefinition({ stepDefs: [] })).success).toBe(false)
    expect(flowDefinitionDtoSchema.safeParse(makeDefinition({ version: '' })).success).toBe(false)
    expect(flowDefinitionDtoSchema.safeParse(makeDefinition({ kind: 'other' })).success).toBe(false)
  })

  it('rejects invalid step refs inside the definition', () => {
    expect(
      flowDefinitionDtoSchema.safeParse(makeDefinition({ stepDefs: [{ kind: 'human_approval' }] }))
        .success,
    ).toBe(false)
    expect(
      flowDefinitionDtoSchema.safeParse(makeDefinition({ scenarioIds: [newTodoId()] })).success,
    ).toBe(false)
  })
})

describe('FlowRun / StepAttempt DTOs', () => {
  function makeRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: newFlowRunId(),
      definitionId: newFlowId(),
      definitionVersion: 'v1',
      snapshotHash: 'a'.repeat(64),
      status: 'running',
      inputs: { repo: 'starhive' },
      startedAt: CREATED_AT,
      updatedAt: CREATED_AT,
      stepAttempts: [],
      ...overrides,
    }
  }

  it('accepts every run status and defaults inputs to an empty record', () => {
    for (const status of [
      'pending',
      'running',
      'waiting_approval',
      'succeeded',
      'failed',
      'cancelled',
    ]) {
      expect(flowRunDtoSchema.safeParse(makeRun({ status })).success).toBe(true)
    }
    const run = makeRun()
    delete run.inputs
    expect(flowRunDtoSchema.parse(run).inputs).toEqual({})
  })

  it('rejects a malformed snapshot hash and unknown status', () => {
    expect(flowRunDtoSchema.safeParse(makeRun({ snapshotHash: 'short' })).success).toBe(false)
    expect(flowRunDtoSchema.safeParse(makeRun({ status: 'paused' })).success).toBe(false)
    expect(flowRunDtoSchema.safeParse(makeRun({ id: newFlowId() })).success).toBe(false)
  })

  it('accepts all step attempt statuses and optional evidence fields', () => {
    for (const status of STEP_ATTEMPT_STATUSES) {
      const attempt = { stepIndex: 0, status }
      expect(stepAttemptDtoSchema.safeParse(attempt).success).toBe(true)
    }
    expect(
      stepAttemptDtoSchema.safeParse({
        stepIndex: 2,
        status: 'running',
        taskId: newTaskId(),
        startedAt: CREATED_AT,
      }).success,
    ).toBe(true)
    expect(
      stepAttemptDtoSchema.safeParse({
        stepIndex: 1,
        status: 'succeeded',
        todoId: newTodoId(),
        finishedAt: CREATED_AT,
      }).success,
    ).toBe(true)
    expect(stepAttemptDtoSchema.safeParse({ stepIndex: -1, status: 'pending' }).success).toBe(
      false,
    )
    expect(
      stepAttemptDtoSchema.safeParse({ stepIndex: 0, status: 'done' }).success,
    ).toBe(false)
  })

  it('exposes the terminal-state guard', () => {
    expect(isTerminalFlowRunStatus('succeeded')).toBe(true)
    expect(isTerminalFlowRunStatus('failed')).toBe(true)
    expect(isTerminalFlowRunStatus('cancelled')).toBe(true)
    expect(isTerminalFlowRunStatus('running')).toBe(false)
    expect(isTerminalFlowRunStatus('waiting_approval')).toBe(false)
  })
})
