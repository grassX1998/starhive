import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import * as plugin from './index.js'
import { NodeAgentdService } from './service.js'
import type {
  AgentInstanceDeclaration,
  AgentdTmux,
  ObservedSession,
} from './types.js'

class FakeTmux implements AgentdTmux {
  sessions: ObservedSession[] = []
  created: string[] = []
  createdDeclarations: AgentInstanceDeclaration[] = []
  private nextId = 1

  listSessions(): ObservedSession[] {
    return this.sessions.map((session) => ({
      ...session,
      paneIds: [...session.paneIds],
    }))
  }

  createSession(declaration: AgentInstanceDeclaration): ObservedSession {
    if (this.sessions.some((session) => session.sessionName === declaration.sessionName)) {
      throw new Error('session already exists')
    }
    const id = this.nextId++
    const session: ObservedSession = {
      sessionName: declaration.sessionName,
      sessionId: `$${id}`,
      paneIds: [`%${id}`],
    }
    this.sessions.push(session)
    this.created.push(declaration.sessionName)
    this.createdDeclarations.push({ ...declaration })
    return { ...session, paneIds: [...session.paneIds] }
  }

  removeSession(sessionName: string): void {
    this.sessions = this.sessions.filter((session) => session.sessionName !== sessionName)
  }

  addUnknown(sessionName: string): ObservedSession {
    const id = this.nextId++
    const session = { sessionName, sessionId: `$${id}`, paneIds: [`%${id}`] }
    this.sessions.push(session)
    return session
  }
}

const DECLARATION: AgentInstanceDeclaration = {
  instanceId: 'inst_reviewer',
  agentDefinitionId: 'agt_reviewer',
  definitionRevision: 'v1',
  sessionName: 'starhive-reviewer',
  command: 'opencode --tui',
}

function makeService(
  tmux: FakeTmux,
  overrides: Partial<ConstructorParameters<typeof NodeAgentdService>[0]> = {},
): NodeAgentdService {
  return new NodeAgentdService({
    tmux,
    databasePath: ':memory:',
    socket: 'test-socket',
    instances: [DECLARATION],
    ...overrides,
  })
}

describe('node-agentd reconciliation', () => {
  it('claims a bound session whose id and pane still match', () => {
    const tmux = new FakeTmux()
    const service = makeService(tmux)
    const provisioned = service.provision(DECLARATION)

    const report = service.reconcile()
    expect(report.claimed.map((binding) => binding.instanceId)).toEqual(['inst_reviewer'])
    expect(report.lost).toEqual([])
    expect(report.missing).toEqual([])
    expect(report.isolated).toEqual([])
    expect(report.claimed[0]?.generation).toBe(provisioned.generation)
    expect(service.isClaimedSession(provisioned.sessionId as string)).toBe(true)
    service.close()
  })

  it('reports a binding whose session disappeared as lost and never recreates it', () => {
    const tmux = new FakeTmux()
    const service = makeService(tmux)
    const provisioned = service.provision(DECLARATION)
    tmux.removeSession(DECLARATION.sessionName)

    const report = service.reconcile()
    expect(report.lost.map((binding) => binding.instanceId)).toEqual(['inst_reviewer'])
    expect(report.claimed).toEqual([])
    expect(report.restarted).toEqual([])
    // manual policy (default): no automatic recreation.
    expect(tmux.created).toEqual([DECLARATION.sessionName])
    expect(service.isClaimedSession(provisioned.sessionId as string)).toBe(false)
    expect(service.getBinding(DECLARATION.instanceId)?.state).toBe('lost')
    service.close()
  })

  it('isolates unknown starhive-* sessions instead of claiming them by name', () => {
    const tmux = new FakeTmux()
    const unknown = tmux.addUnknown(DECLARATION.sessionName)
    const service = makeService(tmux)

    const report = service.reconcile()
    expect(report.claimed).toEqual([])
    expect(report.missing.map((declaration) => declaration.instanceId)).toEqual([
      'inst_reviewer',
    ])
    expect(report.isolated).toEqual([
      expect.objectContaining({
        sessionName: DECLARATION.sessionName,
        sessionId: unknown.sessionId,
      }),
    ])
    // Not claimed, not deleted.
    expect(service.listBindings()).toEqual([])
    expect(tmux.sessions.map((session) => session.sessionId)).toEqual([unknown.sessionId])
    expect(service.listIsolated()).toHaveLength(1)
    service.close()
  })

  it('recreates a lost session only when restart policy says restart', () => {
    const tmux = new FakeTmux()
    const service = makeService(tmux, { restartPolicy: 'restart' })
    const first = service.provision(DECLARATION)
    tmux.removeSession(DECLARATION.sessionName)

    const report = service.reconcile()
    expect(report.restarted).toHaveLength(1)
    expect(report.restarted[0]?.generation).toBe(first.generation + 1)
    expect(report.lost).toEqual([])
    expect(tmux.created).toEqual([DECLARATION.sessionName, DECLARATION.sessionName])
    // Restart re-uses the configured TUI command; only the definition revision
    // stays frozen on the binding.
    expect(tmux.createdDeclarations[1]?.command).toBe(DECLARATION.command)
    expect(report.restarted[0]?.definitionRevision).toBe(DECLARATION.definitionRevision)
    expect(service.isClaimedSession(report.restarted[0]?.sessionId as string)).toBe(true)
    service.close()
  })

  it('does not adopt a same-named session with a different tmux id', () => {
    const tmux = new FakeTmux()
    const service = makeService(tmux, { restartPolicy: 'restart' })
    const provisioned = service.provision(DECLARATION)
    tmux.removeSession(DECLARATION.sessionName)
    const replacement = tmux.addUnknown(DECLARATION.sessionName)

    const report = service.reconcile()
    expect(report.restarted).toEqual([])
    expect(report.lost.map((binding) => binding.instanceId)).toEqual(['inst_reviewer'])
    expect(report.isolated.map((session) => session.sessionId)).toEqual([
      replacement.sessionId,
    ])
    expect(service.isClaimedSession(replacement.sessionId)).toBe(false)
    expect(service.getBinding(DECLARATION.instanceId)?.sessionId).toBe(provisioned.sessionId)
    service.close()
  })
})

describe('node-agentd persistence', () => {
  it('keeps the binding across a service restart', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'starhive-agentd-'))
    const databasePath = join(dir, 'agentd.db')
    try {
      const tmux = new FakeTmux()
      const first = makeService(tmux, { databasePath })
      const provisioned = first.provision(DECLARATION)
      first.close()

      const second = makeService(tmux, { databasePath })
      const report = second.reconcile()
      expect(report.claimed).toHaveLength(1)
      expect(report.claimed[0]).toMatchObject({
        instanceId: DECLARATION.instanceId,
        agentDefinitionId: DECLARATION.agentDefinitionId,
        definitionRevision: DECLARATION.definitionRevision,
        sessionId: provisioned.sessionId,
        paneId: provisioned.paneId,
        generation: provisioned.generation,
      })
      second.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to provision a session name that has no binding', () => {
    const tmux = new FakeTmux()
    tmux.addUnknown(DECLARATION.sessionName)
    const service = makeService(tmux)
    expect(() => service.provision(DECLARATION)).toThrow(/refusing to adopt/)
    service.close()
  })
})

describe('@starhive/node agentd plugin surface', () => {
  it('exposes the Cordis plugin contract and injects node-core', () => {
    expect(plugin.name).toBe('starhive-node-agentd')
    expect(plugin.inject).toEqual(['nodeCore'])
    expect(plugin.provide).toBe('nodeAgentd')
    expect(typeof plugin.apply).toBe('function')
    expect(typeof plugin.NodeAgentdService).toBe('function')
  })

  it('accepts an empty config surface and applies the list defaults', () => {
    const validate = plugin.Config as unknown as (input: unknown) => unknown
    expect(validate({})).toEqual({ instances: [], resources: [] })
  })

  it('fails fast when node-core is not mounted', () => {
    const ctx = { get: () => undefined } as unknown as Context
    expect(() => plugin.apply(ctx, {})).toThrow(/nodeCore/)
  })
})
