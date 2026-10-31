/**
 * Bootstrap client surface (gateway-plan §2.1/§2.2, WP05).
 *
 * Runs inside the digest-verified portable artifact on the device. It creates
 * and reuses the one local P-256 identity, redeems or resumes a ticket through
 * the pinned bootstrap listener, verifies the claim, installs the initial
 * release/PKI/config atomically and starts the supervisor.
 *
 * @module @starhive/node/bootstrap
 */
export * from './claim.js'
export * from './client.js'
export * from './errors.js'
export * from './install.js'
export * from './manifest.js'
export * from './release.js'
export * from './state.js'
export * from './transport.js'
