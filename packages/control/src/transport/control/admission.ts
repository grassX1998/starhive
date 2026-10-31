/**
 * Inverted admission dependency for `ControlTransportServer` (oracle-plan §8.1).
 *
 * Transport never imports the devices domain: the owner installs an
 * {@link AdmissionProvider} and transport fails closed when it is absent or
 * throws. Replacing/removing the provider revokes every live business channel.
 *
 * @module @starhive/control/transport/control/admission
 */
import type {
  AdmissionDecision,
  AdmissionProvider,
  SecureTransportLogger,
} from './types.js'

export class AdmissionGate {
  readonly #logger: SecureTransportLogger
  #provider: AdmissionProvider | undefined

  constructor(options: {
    readonly provider?: AdmissionProvider | undefined
    readonly logger: SecureTransportLogger
  }) {
    this.#provider = options.provider
    this.#logger = options.logger
  }

  get provider(): AdmissionProvider | undefined {
    return this.#provider
  }

  setProvider(provider: AdmissionProvider | undefined): void {
    this.#provider = provider
  }

  /** Fail closed: a missing or throwing provider yields `undefined`. */
  lookup(deviceId: string): AdmissionDecision | undefined {
    if (this.#provider === undefined) return undefined
    try {
      return this.#provider.getAdmission(deviceId)
    } catch (error) {
      this.#logger.error('[starhive-transport] admission provider failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }
}
