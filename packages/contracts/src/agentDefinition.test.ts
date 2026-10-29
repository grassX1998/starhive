import { describe, expect, it } from 'vitest'
import {
  newAgentId,
  newConversationId,
  newDeviceId,
  newResourceId,
} from './ids.js'
import {
  agentDefinitionDtoSchema,
  agentSnapshotHashSchema,
} from './agentDefinition.js'

const validPeerPolicy = {
  deliverableConversations: [newConversationId()],
  wakeableTargets: [newAgentId()],
  requestableActions: { actions: ['read_file'], resourceIds: [newResourceId()] },
  replyableData: { classes: ['summary'], maxBytes: 4096 },
}

function makeAgentDefinition(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: newAgentId(),
    name: 'reviewer',
    version: '1.0.0',
    runtime: 'dsh',
    modelGroup: 'fast',
    tools: ['read_file', 'grep'],
    peerPolicy: validPeerPolicy,
    snapshot: 'a'.repeat(64),
    ...overrides,
  }
}

describe('AgentDefinition DTO', () => {
  it('accepts a valid definition', () => {
    expect(agentDefinitionDtoSchema.safeParse(makeAgentDefinition()).success).toBe(true)
  })

  it('accepts both runtimes and an omitted modelGroup', () => {
    for (const runtime of ['dsh', 'tty'] as const) {
      expect(
        agentDefinitionDtoSchema.safeParse(
          makeAgentDefinition({ runtime, modelGroup: undefined, tools: [] }),
        ).success,
      ).toBe(true)
    }
  })

  it('rejects unknown runtimes', () => {
    expect(
      agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ runtime: 'external_cli' }))
        .success,
    ).toBe(false)
  })

  it('requires an agt_-prefixed id', () => {
    expect(
      agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ id: newDeviceId() })).success,
    ).toBe(false)
  })

  it('requires the four-segment peer policy', () => {
    const { replyableData: _replyableData, ...missingSegment } = validPeerPolicy
    expect(
      agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ peerPolicy: missingSegment }))
        .success,
    ).toBe(false)
  })

  it('validates the tool whitelist entries', () => {
    expect(
      agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ tools: ['read_file', ''] }))
        .success,
    ).toBe(false)
    expect(
      agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ tools: 'read_file' })).success,
    ).toBe(false)
  })

  it('requires a lowercase SHA-256 snapshot hash', () => {
    expect(agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ snapshot: 'A'.repeat(64) })).success).toBe(false)
    expect(agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ snapshot: 'a'.repeat(63) })).success).toBe(false)
    expect(agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ snapshot: 'not-a-hash' })).success).toBe(false)
    expect(agentSnapshotHashSchema.safeParse('0123456789abcdef'.repeat(4)).success).toBe(true)
  })

  it('rejects unknown keys (strict)', () => {
    expect(
      agentDefinitionDtoSchema.safeParse(makeAgentDefinition({ description: 'review bot' }))
        .success,
    ).toBe(false)
  })
})
