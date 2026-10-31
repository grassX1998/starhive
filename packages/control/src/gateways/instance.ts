/**
 * Durable control-instance identity and serial reservation (gateway-plan §2,
 * §3, §13.3).
 *
 * `controlInstanceId` is minted once and bound to the CA SPKI fingerprint. The
 * PKI module only sees this repository through a structural port, so the
 * persistence layer owns the transaction and the crypto layer owns pairing.
 *
 * @module @starhive/control/gateways/instance
 */
import type { RepositoryHandle, StoreService } from '../core/store/index.js'
import {
  GATEWAYS_MIGRATIONS,
  GATEWAYS_REPOSITORY,
  GATEWAYS_STATEMENTS,
} from './repository.js'

/** Structural shape consumed by `ensureControlPki` (no transport import). */
export interface PersistedControlInstance {
  readonly instanceId: string
  readonly caFingerprintSha256: string
  readonly createdAt: string
  readonly adoptedFrom?: string
}

export type GatewaysRepository = RepositoryHandle<typeof GATEWAYS_STATEMENTS>

/**
 * Register the gateways repository once per store. Both the transport plugin
 * (bootstrap) and the future management API need it; a second registration
 * would throw, so callers share the existing handle.
 */
export function openGatewaysRepository(store: StoreService): GatewaysRepository {
  if (store.hasRepository(GATEWAYS_REPOSITORY)) {
    return store.repo(GATEWAYS_REPOSITORY) as GatewaysRepository
  }
  return store.registerRepository(GATEWAYS_REPOSITORY, {
    migrations: GATEWAYS_MIGRATIONS,
    statements: GATEWAYS_STATEMENTS,
  })
}

/** Instance + serial persistence bound to one gateways repository handle. */
export class ControlInstanceRepository {
  readonly #repo: GatewaysRepository
  readonly #now: () => Date

  constructor(repo: GatewaysRepository, now: () => Date = () => new Date()) {
    this.#repo = repo
    this.#now = now
  }

  read(): PersistedControlInstance | undefined {
    const row = this.#repo.get('get_control_instance')
    if (row === undefined) return undefined
    const adoptedFrom = row.adopted_from
    return {
      instanceId: String(row.instance_id),
      caFingerprintSha256: String(row.ca_fingerprint_sha256),
      createdAt: String(row.created_at),
      ...(adoptedFrom === null || adoptedFrom === undefined
        ? {}
        : { adoptedFrom: String(adoptedFrom) }),
    }
  }

  write(record: PersistedControlInstance): void {
    this.#repo.run(
      'insert_control_instance',
      record.instanceId,
      record.caFingerprintSha256,
      record.createdAt,
      record.adoptedFrom ?? null,
    )
  }

  /**
   * Reserve a serial for `(deviceId, generation)`. Returns `false` when the
   * random serial collided with an existing reservation; the caller retries
   * with a new value. The UNIQUE primary key is the concurrency gate.
   */
  reserveSerial(deviceId: string, generation: number, serial: string): boolean {
    const result = this.#repo.run(
      'reserve_identity_serial',
      serial,
      deviceId,
      generation,
      this.#now().toISOString(),
    )
    return Number(result.changes) === 1
  }
}
