/**
 * Release fetcher seam types (WP05/WP07).
 *
 * Kept in a leaf module so `bootstrap/release.ts` (runtime default fetcher) and
 * `supervisor/downloads.ts` (implementation) do not form an import cycle.
 *
 * @module @starhive/node/bootstrap/release-types
 */
import type { BootstrapClaimResult, BootstrapPublicDescriptor } from '@starhive/contracts'
import type { BootstrapIdentity } from './state.js'

export interface ReleaseFetchInput {
  readonly descriptor: BootstrapPublicDescriptor
  readonly claim: BootstrapClaimResult
  readonly identity: BootstrapIdentity
  readonly dataDir: string
}

export interface FetchedRelease {
  /** Private staging directory containing `manifest.json` and the release tree. */
  readonly rootDir: string
}

export interface ReleaseFetcher {
  fetch(input: ReleaseFetchInput): Promise<FetchedRelease>
}
