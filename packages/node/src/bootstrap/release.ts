/**
 * Initial-release fetcher seam (WP05).
 *
 * The real operation-scoped mTLS HTTP download is WP07. This module only
 * defines the injection point and a local fixture used by tests; the default
 * production fetcher fails closed rather than inventing a download path.
 *
 * @module @starhive/node/bootstrap/release
 */
import { existsSync, statSync } from 'node:fs'
import type { BootstrapClaimResult, BootstrapPublicDescriptor } from '@starhive/contracts'
import { BootstrapClientError } from './errors.js'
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

export const RELEASE_FIXTURE_ENV = 'STARHIVE_BOOTSTRAP_RELEASE_FIXTURE'

/**
 * Test-only local fixture: `STARHIVE_BOOTSTRAP_RELEASE_FIXTURE` points at a
 * directory shaped like a fetched release. It grants no new privilege (the
 * invoking user can already write those bytes); WP07 replaces this default.
 */
export function createReleaseFetcher(env: NodeJS.ProcessEnv = process.env): ReleaseFetcher {
  const fixture = env[RELEASE_FIXTURE_ENV]
  if (fixture === undefined) {
    return {
      fetch: async () => {
        throw new BootstrapClientError(
          'RELEASE_FETCH_UNAVAILABLE',
          'release download is not wired until WP07',
        )
      },
    }
  }
  return {
    fetch: async () => {
      if (!existsSync(fixture) || !statSync(fixture).isDirectory()) {
        throw new BootstrapClientError('RELEASE_FETCH_UNAVAILABLE', 'release fixture is missing')
      }
      return { rootDir: fixture }
    },
  }
}
