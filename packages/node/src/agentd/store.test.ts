/**
 * Binding identity under tmux id reuse (WP11b regression).
 *
 * tmux session ids restart at `$0` for every server incarnation. Bindings keep
 * historical rows, so a lookup by bare id must prefer the live claimed row;
 * otherwise a stale `lost` row from an earlier acceptance run shadows the
 * session a fresh create just bound (attach then fails `not_claimed`).
 */
import { describe, expect, it } from 'vitest'
import { NodeAgentdService } from './service.js'
import type { AgentInstanceBinding } from './types.js'

function binding(overrides: Partial<AgentInstanceBinding>): AgentInstanceBinding {
  return {
    instanceId: 'ins_old',
    agentDefinitionId: 'agt_00000000000000000000000000000001',
    definitionRevision: 'v1',
    socket: 'starhive',
    socketId: 'managed',
    sessionName: 'starhive-ins_old',
    sessionId: '$1',
    paneId: '%1',
    generation: 1,
    state: 'lost',
    agentKind: 'codex',
    workspaceId: 'ws_00000000000000000000000000000001',
    canonicalPath: '/tmp/workspace',
    fsDev: '1',
    fsIno: '2',
    templateVersion: 'v1',
    releaseDigest: 'a'.repeat(64),
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('binding lookup with reused tmux ids', () => {
  it('prefers the claimed row over a stale lost row with the same session id', () => {
    const service = new NodeAgentdService({ databasePath: ':memory:', socket: 'starhive' })
    try {
      const store = service.bindingStore
      store.upsertBinding(binding({ instanceId: 'ins_old', sessionName: 'starhive-ins_old' }))
      store.upsertBinding(
        binding({
          instanceId: 'ins_new',
          sessionName: 'starhive-ins_new',
          state: 'claimed',
          updatedAt: '2026-01-02T00:00:00.000Z',
        }),
      )

      expect(store.findBindingBySessionId('$1')?.instanceId).toBe('ins_new')
      expect(service.isClaimedSession('$1')).toBe(true)
    } finally {
      service.close()
    }
  })

  it('still refuses an id whose only binding is lost', () => {
    const service = new NodeAgentdService({ databasePath: ':memory:', socket: 'starhive' })
    try {
      service.bindingStore.upsertBinding(binding({ instanceId: 'ins_old' }))
      expect(service.isClaimedSession('$1')).toBe(false)
    } finally {
      service.close()
    }
  })
})
