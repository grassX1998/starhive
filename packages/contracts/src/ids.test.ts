import { describe, expect, it } from 'vitest'
import {
  ID_PREFIXES,
  ID_SCHEMAS,
  hasIdPrefix,
  isDeviceId,
  isTaskId,
  isValidId,
  newAgentId,
  newArtifactId,
  newAttemptId,
  newConversationId,
  newCredentialId,
  newDeviceId,
  newEventId,
  newFlowId,
  newFlowRunId,
  newGrantId,
  newMemoryId,
  newProjectId,
  newResourceId,
  newScenarioId,
  newTaskId,
  newTodoId,
  type IdKind,
} from './ids.js'

const prefixCases = (Object.keys(ID_PREFIXES) as IdKind[]).map(
  (kind) => [kind, ID_PREFIXES[kind]] as const,
)

const generators: Record<IdKind, () => string> = {
  device: newDeviceId,
  resource: newResourceId,
  project: newProjectId,
  agent: newAgentId,
  conversation: newConversationId,
  task: newTaskId,
  attempt: newAttemptId,
  todo: newTodoId,
  scenario: newScenarioId,
  flow: newFlowId,
  flowRun: newFlowRunId,
  memory: newMemoryId,
  credential: newCredentialId,
  grant: newGrantId,
  event: newEventId,
  artifact: newArtifactId,
}

describe('ID prefix registry', () => {
  it('contains exactly the 16 documented prefixes', () => {
    expect(Object.values(ID_PREFIXES)).toEqual([
      'dev_',
      'res_',
      'prj_',
      'agt_',
      'cnv_',
      'tsk_',
      'att_',
      'todo_',
      'scn_',
      'flow_',
      'flr_',
      'mem_',
      'cred_',
      'gnt_',
      'evt_',
      'art_',
    ])
  })

  it('maps every prefix to a schema (no missing kind)', () => {
    expect(Object.keys(ID_SCHEMAS).sort()).toEqual(Object.keys(ID_PREFIXES).sort())
  })

  it.each(prefixCases)('%s generator emits a %s-prefixed id accepted by its schema', (kind, prefix) => {
    const value = generators[kind]()
    expect(value.startsWith(prefix)).toBe(true)
    expect(value.length).toBeGreaterThan(prefix.length)
    expect(ID_SCHEMAS[kind].safeParse(value).success).toBe(true)
    expect(isValidId(kind, value)).toBe(true)
    expect(hasIdPrefix(value, prefix)).toBe(true)
  })

  it.each(prefixCases)('%s schema rejects an id with another kind prefix', (kind, prefix) => {
    const otherPrefix = Object.values(ID_PREFIXES).find((candidate) => candidate !== prefix)
    expect(otherPrefix).toBeDefined()
    const wrong = `${otherPrefix}abc123`
    expect(ID_SCHEMAS[kind].safeParse(wrong).success).toBe(false)
    expect(isValidId(kind, wrong)).toBe(false)
  })

  it.each(prefixCases)('%s schema rejects a bare prefix (empty suffix)', (kind, prefix) => {
    expect(ID_SCHEMAS[kind].safeParse(prefix).success).toBe(false)
    expect(hasIdPrefix(prefix, prefix)).toBe(false)
  })

  it.each(prefixCases)('%s schema rejects non-string values', (kind) => {
    expect(ID_SCHEMAS[kind].safeParse(42).success).toBe(false)
    expect(ID_SCHEMAS[kind].safeParse(null).success).toBe(false)
    expect(ID_SCHEMAS[kind].safeParse(undefined).success).toBe(false)
  })

  it('guards are entity-specific, so a task id is not a device id', () => {
    const task = newTaskId()
    expect(isTaskId(task)).toBe(true)
    expect(isDeviceId(task)).toBe(false)
    expect(isTaskId(newDeviceId())).toBe(false)
    expect(isValidId('device', task)).toBe(false)
  })

  it('treats a prefix embedded later in the value as invalid', () => {
    expect(hasIdPrefix('x-dev_abc', ID_PREFIXES.device)).toBe(false)
    expect(isTaskId('not-a-task-id')).toBe(false)
  })

  it('generates distinct ids', () => {
    const ids = new Set(Array.from({ length: 100 }, () => newTaskId()))
    expect(ids.size).toBe(100)
  })
})
