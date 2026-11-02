/**
 * Published-release inventory for the devices domain (WP14a).
 *
 * The artifact domain owns publishing; the devices domain only reads the
 * published set to validate upgrade targets and to feed the web upgrade picker.
 * The retired SSH bootstrap directory is no longer a release source.
 *
 * A device release manifest declares its rollback matrix (`compatibleUpTo`)
 * when the packer was given `--compatible`. The catalog forwards exactly what
 * the published manifest says; a manifest without the field yields an empty
 * matrix, which the rollback gate keeps refusing rather than exempting.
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
      readonly compatibleUpTo?: readonly string[]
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
  const byDigest = new Map<string, { releaseDigest: string; compatibleUpTo: string[] }>()
  for (const release of source.published) {
    const view = {
      releaseDigest: release.releaseDigest,
      compatibleUpTo: [...(release.manifest.compatibleUpTo ?? [])],
    }
    byDigest.set(release.releaseDigest, view)
    byDigest.set(release.manifest.releaseDigest, view)
  }
  const view = (
    releaseDigest: string,
  ): { releaseDigest: string; compatibleUpTo: string[] } | undefined => byDigest.get(releaseDigest)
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
