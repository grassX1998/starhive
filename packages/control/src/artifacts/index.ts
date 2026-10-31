/**
 * Control artifact domain (oracle-plan §7.2/§9.1, WP07).
 *
 * Owns the locked toolchain manifest/packer/registry, the release transport
 * catalog and the operation-scoped mTLS artifact HTTP routes. Transport never
 * imports the packer; it only accepts routes structurally.
 *
 * @module @starhive/control/artifacts
 */
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import {
  defaultBlobRoot,
  openArtifactsRepository,
  publishRelease,
} from './catalog.js'
import {
  ArtifactService,
  createArtifactHttpRoutes,
  type ArtifactAuthorizationPort,
  type ArtifactLogger,
} from './http.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-artifacts'

/** Artifacts only need the single-writer store and the secure transport. */
export const inject = [STORE_SERVICE, 'starhive.transport']

/** Service exposed to the devices domain (authorization provider seam). */
export const provide = 'starhive.artifacts'

/** Plugin config: releases to publish and transport limits. */
interface Config {
  /** Packed release directories (each contains the device `manifest.json`). */
  releaseDirectories?: string[]
  /** Immutable blob store; defaults to `<store.home>/artifacts/blobs`. */
  blobRoot?: string
  requestsPerMinute?: number
  maxConcurrentDownloads?: number
  maxConcurrentPerDevice?: number
  downloadBytesPerSecond?: number
}

interface TransportMountLike {
  mountHttpRoutes?(routes: ReturnType<typeof createArtifactHttpRoutes>): void
}

/**
 * Publish configured releases, mount the exact artifact routes and expose the
 * service. A broken configured release is logged and skipped so control still
 * starts; the routes then simply 404 that digest.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-artifacts requires the "${STORE_SERVICE}" service`)
  }
  const transport = ctx.get('starhive.transport') as TransportMountLike | undefined
  if (transport === undefined) {
    throw new Error('starhive-artifacts requires the "starhive.transport" service')
  }
  const logger: ArtifactLogger = {
    info: (message, meta) => ctx.logger.info(message, meta),
    warn: (message, meta) => ctx.logger.warn(message, meta),
    error: (message, meta) => ctx.logger.error(message, meta),
  }
  const blobRoot = config.blobRoot ?? defaultBlobRoot(store.home)
  const repo = openArtifactsRepository(store)
  const service = new ArtifactService({
    store,
    blobRoot,
    logger,
    limits: {
      ...(config.requestsPerMinute === undefined
        ? {}
        : { requestsPerMinute: config.requestsPerMinute }),
      ...(config.maxConcurrentDownloads === undefined
        ? {}
        : { maxConcurrentDownloads: config.maxConcurrentDownloads }),
      ...(config.maxConcurrentPerDevice === undefined
        ? {}
        : { maxConcurrentPerDevice: config.maxConcurrentPerDevice }),
      ...(config.downloadBytesPerSecond === undefined
        ? {}
        : { downloadBytesPerSecond: config.downloadBytesPerSecond }),
    },
  })
  // Expose the service before the (async) publish loop so sibling domains that
  // apply concurrently can register authorization/read the catalog instead of
  // racing an `undefined` lookup.
  ctx.provide(provide, service)
  for (const directory of config.releaseDirectories ?? []) {
    try {
      const published = await publishRelease({
        store,
        repo: repo.repo,
        directory: join(directory),
        blobRoot,
      })
      service.addPublished(published)
      logger.info('[starhive-artifacts] release published', {
        releaseDigest: published.releaseDigest,
      })
    } catch (error) {
      logger.warn('[starhive-artifacts] release could not be published', {
        directory,
        error: error instanceof Error ? error.message : 'unknown',
      })
    }
  }
  if (typeof transport.mountHttpRoutes !== 'function') {
    logger.warn('[starhive-artifacts] transport has no restricted HTTP route support')
  } else {
    transport.mountHttpRoutes(createArtifactHttpRoutes(service))
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.artifacts': ArtifactService
  }
}

export type { ArtifactAuthorizationPort }

export * from './catalog.js'
export * from './http.js'
export * from './manifest.js'
export * from './packer.js'
export * from './registry.js'
