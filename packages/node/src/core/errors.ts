/**
 * Stable error codes for node-core configuration and local protocol failures.
 *
 * @module @starhive/node/core/errors
 */

export type NodeCoreErrorCode =
  | 'invalid_config'
  | 'invalid_envelope'
  | 'message_id_conflict'

export class NodeCoreError extends Error {
  override readonly name = 'NodeCoreError'

  constructor(
    readonly code: NodeCoreErrorCode,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message)
  }
}
