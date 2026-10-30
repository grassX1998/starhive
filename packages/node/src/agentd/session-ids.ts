/**
 * Opaque agent-session identity (oracle-plan §5.3 / WP07).
 *
 * tmux ids (`$0`, `%0`) restart at zero when a server restarts and collide
 * across sockets, so discovery mints an opaque id from
 * `deviceId × socketId × serverIncarnation × sessionId × paneId × generation`.
 * The mapping lives in memory only; a new tmux server incarnation invalidates
 * every id minted for that socket.
 *
 * @module @starhive/node/agentd/session-ids
 */
import { createHmac, randomBytes } from 'node:crypto'

export interface AgentSessionTarget {
  socketId: string
  sessionId: string
  paneId: string
  generation: number
  /** tmux server pid (or another stable per-server marker). */
  incarnation: string
}

export interface ResolvedAgentSessionTarget extends AgentSessionTarget {
  id: string
}

const MAX_IDS = 512

export class AgentSessionIdRegistry {
  readonly #secret: Buffer
  readonly #deviceId: string
  readonly #incarnations = new Map<string, string>()
  readonly #generations = new Map<string, number>()
  readonly #targets = new Map<string, AgentSessionTarget>()

  constructor(deviceId: string, secret: Buffer = randomBytes(32)) {
    this.#deviceId = deviceId
    this.#secret = secret
  }

  /**
   * Record the current server incarnation. A change bumps the per-socket
   * generation and drops every stale id.
   */
  observeServer(socketId: string, incarnation: string): number {
    const previous = this.#incarnations.get(socketId)
    if (previous === incarnation) return this.#generations.get(socketId) ?? 0
    this.#incarnations.set(socketId, incarnation)
    const next = (this.#generations.get(socketId) ?? 0) + 1
    this.#generations.set(socketId, next)
    for (const [id, target] of this.#targets) {
      if (target.socketId === socketId) this.#targets.delete(id)
    }
    return next
  }

  /** Generation for an external-observe session on this socket. */
  generationFor(socketId: string): number {
    return this.#generations.get(socketId) ?? 0
  }

  /**
   * Opaque id for a target. Managed callers pass their binding generation;
   * external callers use `generationFor(socketId)`.
   */
  idFor(target: AgentSessionTarget): string {
    const material = [
      this.#deviceId,
      target.socketId,
      target.incarnation,
      target.sessionId,
      target.paneId,
      String(target.generation),
    ].join('\u001f')
    const id = `ags_${createHmac('sha256', this.#secret).update(material).digest('hex').slice(0, 40)}`
    if (!this.#targets.has(id)) {
      if (this.#targets.size >= MAX_IDS) {
        const oldest = this.#targets.keys().next().value
        if (oldest !== undefined) this.#targets.delete(oldest)
      }
      this.#targets.set(id, { ...target })
    }
    return id
  }

  resolve(id: string): ResolvedAgentSessionTarget | undefined {
    const target = this.#targets.get(id)
    return target === undefined ? undefined : { id, ...target }
  }
}
