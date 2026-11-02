/**
 * Published-release inventory for the devices domain (WP14a).
 *
 * The artifact domain owns publishing; the devices domain only reads the
 * published set to validate upgrade targets and to feed the web upgrade picker.
 * The retired SSH bootstrap directory is no longer a release source.
 *
 * A device release manifest carries no rollback compatibility matrix, so the
 * catalog is deliberately conservative: only forward upgrades are offered and
 * `compatibleUpTo` stays empty.
 *
 * @module @starhive/control/devices/release-catalog
 */
import type { OtaReleaseCatalogPort } from './deployment.js'

/** The slice of `ArtifactService` this module needs. */
export interface PublishedReleaseSource {
  readonly published: readonly {
    readonly releaseDigest: string
    readonly manifest: {
      readonly releaseDigest: string
      readonly target: {
        readonly os: string
        readonly arch: string
        readonly minimumGlibc: string
      }
      readonly files: readonly { readonly path: string }[]
    }
  }[]
}

/** Public manifest picker row consumed by `devices/manifests`. */
export interface PublishedManifestView {
  readonly id: string
  readonly releaseDigest: string
  readonly target: { readonly os: string; readonly arch: string }
  readonly itemCount: number
}

export interface PublishedManifestInventory {
  readonly manifests: readonly PublishedManifestView[]
  readonly defaultId: string
  /**
   * Authoritative first-install target from the bootstrap config. Absent when
   * the deployment has no configured initial release; callers must then fall
   * back to `defaultId` and say so.
   */
  readonly initialReleaseDigest?: string
}

/** Read-only OTA release catalog backed by the published artifact set. */
export function artifactsReleaseCatalog(
  source: PublishedReleaseSource,
): OtaReleaseCatalogPort {
  const byDigest = new Map<string, string>()
  for (const release of source.published) {
    byDigest.set(release.releaseDigest, release.releaseDigest)
    byDigest.set(release.manifest.releaseDigest, release.manifest.releaseDigest)
  }
  const view = (releaseDigest: string): { releaseDigest: string; compatibleUpTo: string[] } | undefined => {
    const resolved = byDigest.get(releaseDigest)
    return resolved === undefined ? undefined : { releaseDigest: resolved, compatibleUpTo: [] }
  }
  return {
    byManifestId: (manifestId) => view(manifestId),
    byReleaseDigest: (releaseDigest) => view(releaseDigest),
  }
}

/** Manifest picker rows in newest-first publication order. */
export function artifactsManifestInventory(
  source: PublishedReleaseSource,
  initialReleaseDigest?: string,
): PublishedManifestInventory {
  const manifests = source.published.map((release) => ({
    // The release digest is the only stable public id; no local directory.
    id: release.releaseDigest,
    releaseDigest: release.releaseDigest,
    target: {
      os: release.manifest.target.os,
      arch: release.manifest.target.arch,
    },
    itemCount: release.manifest.files.length,
  }))
  return {
    manifests,
    defaultId: manifests[0]?.id ?? '',
    ...(initialReleaseDigest === undefined ? {} : { initialReleaseDigest }),
  }
}
