/**
 * Initial-release fetcher seam (WP05).
 *
 * WP07 wires the default fetcher to the operation-scoped mTLS artifact HTTP
 * (`supervisor/downloads.ts`). The local fixture env var remains only as a test
 * seam; it grants no new privilege (the invoking user can already write those
 * bytes).
 *
 * @module @starhive/node/bootstrap/release
 */
import { existsSync, statSync } from 'node:fs'
import { BootstrapClientError } from './errors.js'
import type { ReleaseFetcher } from './release-types.js'
import {
  MtlsReleaseFetcher,
  type ReleaseDownloadOptions,
} from '../supervisor/downloads.js'

export type {
  FetchedRelease,
  ReleaseFetcher,
  ReleaseFetchInput,
} from './release-types.js'

export const RELEASE_FIXTURE_ENV = 'STARHIVE_BOOTSTRAP_RELEASE_FIXTURE'

/**
 * Test-only local fixture: `STARHIVE_BOOTSTRAP_RELEASE_FIXTURE` points at a
 * directory shaped like a fetched release. It grants no new privilege (the
 * invoking user can already write those bytes); WP07 replaces this default.
 */
export function createReleaseFetcher(
  env: NodeJS.ProcessEnv = process.env,
  options: ReleaseDownloadOptions = {},
): ReleaseFetcher {
  const fixture = env[RELEASE_FIXTURE_ENV]
  if (fixture === undefined) return new MtlsReleaseFetcher(options)
  return {
    fetch: async () => {
      if (!existsSync(fixture) || !statSync(fixture).isDirectory()) {
        throw new BootstrapClientError('RELEASE_FETCH_UNAVAILABLE', 'release fixture is missing')
      }
      return { rootDir: fixture }
    },
  }
}
