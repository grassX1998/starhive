import { describe, expect, it } from 'vitest'
import {
  artifactsManifestInventory,
  artifactsReleaseCatalog,
  type PublishedReleaseSource,
} from './release-catalog.js'

function source(): PublishedReleaseSource {
  const release = (digest: string, path: string, compatibleUpTo?: readonly string[]) => ({
    releaseDigest: digest,
    manifest: {
      releaseDigest: digest,
      target: { os: 'linux', arch: 'x64', minimumGlibc: '2.28' },
      ...(compatibleUpTo === undefined ? {} : { compatibleUpTo }),
      files: [{ path }],
    },
  })
  return {
    published: [
      release('b'.repeat(64), 'bin/b', ['a'.repeat(64)]),
      release('a'.repeat(64), 'bin/a'),
    ],
  }
}

describe('artifactsManifestInventory', () => {
  it('reports the configured bootstrap initial release as authoritative', () => {
    const initial = 'a'.repeat(64)
    const inventory = artifactsManifestInventory(source(), initial)
    expect(inventory.initialReleaseDigest).toBe(initial)
    expect(inventory.manifests.map((row) => row.id)).toEqual([
      'b'.repeat(64),
      'a'.repeat(64),
    ])
    // The configured target is not necessarily the newest published row.
    expect(inventory.defaultId).toBe('b'.repeat(64))
  })

  it('omits the field when no initial release is configured', () => {
    const inventory = artifactsManifestInventory(source())
    expect(inventory.initialReleaseDigest).toBeUndefined()
    expect(inventory.defaultId).toBe('b'.repeat(64))
  })
})

describe('artifactsReleaseCatalog', () => {
  it('reads the published rollback matrix and keeps a missing field empty', () => {
    const catalog = artifactsReleaseCatalog(source())
    expect(catalog.byReleaseDigest('b'.repeat(64))?.compatibleUpTo).toEqual(['a'.repeat(64)])
    expect(catalog.byReleaseDigest('a'.repeat(64))?.compatibleUpTo).toEqual([])
    expect(catalog.byReleaseDigest('f'.repeat(64))).toBeUndefined()
  })
})
