import { createHash } from 'node:crypto'
import { canonicalJson } from '@starhive/contracts'
import { describe, expect, it } from 'vitest'
import {
  MAX_MANIFEST_BYTES,
  MAX_RELEASE_FILES,
  computeReleaseDigest,
  isManifestSizeAllowed,
  isSafeRelativePath,
  parseArtifactManifest,
  parseReleaseManifest,
  serializeReleaseManifest,
  type ReleaseManifest,
} from './manifest.js'

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function release(files = [
  { mode: '0755', path: 'runtime/node/node', sha256: sha('node'), size: 4 },
  {
    mode: '0644',
    path: 'runtime/supervisor/supervisor.mjs',
    sha256: sha('supervisor'),
    size: 10,
  },
]): Omit<ReleaseManifest, 'releaseDigest'> {
  return {
    schemaVersion: 1,
    target: { os: 'linux', arch: 'x64', libc: 'glibc', minimumGlibc: '2.28' },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    files,
  }
}

describe('bootstrap artifact manifest', () => {
  it('accepts the canonical shape and rejects unsafe paths', () => {
    const manifest = {
      schemaVersion: 1,
      arch: 'x64',
      minimumGlibc: '2.28',
      entry: 'bootstrap/bootstrap.mjs',
      node: 'runtime/node/node',
      files: [
        { mode: '0755', path: 'runtime/node/node', sha256: sha('a'), size: 1 },
        {
          mode: '0644',
          path: 'bootstrap/bootstrap.mjs',
          sha256: sha('b'),
          size: 1,
        },
      ],
    }
    expect(parseArtifactManifest(manifest).files).toHaveLength(2)
    for (const path of ['/etc/passwd', '../x', 'a/../../b', 'a//b', 'a\\b', './a']) {
      expect(isSafeRelativePath(path)).toBe(false)
      expect(() =>
        parseArtifactManifest({
          ...manifest,
          files: [...manifest.files, { mode: '0644', path, sha256: sha(path), size: 1 }],
        }),
      ).toThrow(/unsafe/)
    }
    expect(() =>
      parseArtifactManifest({ ...manifest, files: [manifest.files[0], manifest.files[0]] }),
    ).toThrow(/duplicate/)
    expect(() =>
      parseArtifactManifest({ ...manifest, files: [manifest.files[0]] }),
    ).toThrow(/entry/)
    expect(() => parseArtifactManifest({ ...manifest, extra: true })).toThrow(/unexpected/)
  })
})

describe('initial release manifest', () => {
  it('binds releaseDigest to the canonical manifest contents', () => {
    const body = release()
    const manifest: ReleaseManifest = {
      ...body,
      releaseDigest: computeReleaseDigest(body),
    }
    expect(parseReleaseManifest(manifest).releaseDigest).toBe(manifest.releaseDigest)
    expect(() =>
      parseReleaseManifest({ ...manifest, releaseDigest: 'f'.repeat(64) }),
    ).toThrow(/digest/)
    expect(() =>
      parseReleaseManifest({
        ...manifest,
        target: { ...manifest.target, arch: 'arm64' },
      }),
    ).toThrow(/digest/)
  })

  it('rejects executable modes outside 0755 and unsafe file sets', () => {
    const body = release([
      { mode: '4755', path: 'runtime/node/node', sha256: sha('node'), size: 4 },
    ])
    expect(() =>
      parseReleaseManifest({ ...body, releaseDigest: computeReleaseDigest(body) }),
    ).toThrow(/mode/)
  })

  it('accepts the real DSH file count up to the shared 131072 bound', () => {
    const files = (count: number) => {
      const records = Array.from({ length: count }, (_, index) => ({
        mode: '0644',
        path: `f/${String(index)}`,
        sha256: 'a'.repeat(64),
        size: 1,
      }))
      records[0] = { mode: '0755', path: 'runtime/node/node', sha256: sha('node'), size: 1 }
      records[1] = {
        mode: '0644',
        path: 'runtime/supervisor/supervisor.mjs',
        sha256: sha('supervisor'),
        size: 1,
      }
      return records
    }
    // 5000 was already over the retired 4096 cap; the real release has ~72k.
    for (const count of [4097, 5000]) {
      const body = release(files(count))
      expect(
        parseReleaseManifest({ ...body, releaseDigest: computeReleaseDigest(body) }).files,
      ).toHaveLength(count)
    }
    const atBound = release(files(MAX_RELEASE_FILES))
    expect(
      parseReleaseManifest({ ...atBound, releaseDigest: computeReleaseDigest(atBound) }).files,
    ).toHaveLength(MAX_RELEASE_FILES)
    const overBound = release(files(MAX_RELEASE_FILES + 1))
    expect(() =>
      parseReleaseManifest({ ...overBound, releaseDigest: 'f'.repeat(64) }),
    ).toThrow(/files must be/)
  })

  it('keeps the shared manifest byte bound at 1 GiB', () => {
    expect(MAX_MANIFEST_BYTES).toBe(1024 * 1024 * 1024)
    expect(isManifestSizeAllowed(MAX_MANIFEST_BYTES)).toBe(true)
    expect(isManifestSizeAllowed(MAX_MANIFEST_BYTES + 1)).toBe(false)
    expect(isManifestSizeAllowed(0)).toBe(false)
    expect(isManifestSizeAllowed(Number.NaN)).toBe(false)
  })

  it('parses a production-size (~15 MB) release manifest', () => {
    // Same file count as the real 1.8 GiB DSH release; 2-space JSON makes the
    // serialized manifest the same ~15 MB the device consumed in the field.
    const count = 71_870
    const records = Array.from({ length: count }, (_, index) => ({
      mode: '0644',
      path: `runtime/broker/host/node_modules/@deepseek-ai/dsh-component-${index}/lib/index.js`,
      sha256: sha(String(index)),
      size: 1,
    }))
    records[0] = { mode: '0755', path: 'runtime/node/node', sha256: sha('node'), size: 4 }
    records[1] = {
      mode: '0644',
      path: 'runtime/supervisor/supervisor.mjs',
      sha256: sha('supervisor'),
      size: 10,
    }
    const body = release(records)
    const manifest: ReleaseManifest = { ...body, releaseDigest: computeReleaseDigest(body) }
    expect(Buffer.byteLength(JSON.stringify(manifest, null, 2))).toBeGreaterThan(
      15 * 1024 * 1024,
    )
    expect(parseReleaseManifest(manifest).files).toHaveLength(count)
  })

  it('serializes the on-disk manifest canonically and round-trips the digest', () => {
    const body = release()
    const manifest: ReleaseManifest = { ...body, releaseDigest: computeReleaseDigest(body) }
    const serialized = serializeReleaseManifest(manifest)
    expect(serialized).toBe(canonicalJson(manifest))
    expect(parseReleaseManifest(JSON.parse(serialized)).releaseDigest).toBe(manifest.releaseDigest)
  })

  it('accepts an optional rollback matrix and covers it in the digest', () => {
    const previous = sha('previous-release')
    const body = { ...release(), compatibleUpTo: [previous] }
    const manifest: ReleaseManifest = { ...body, releaseDigest: computeReleaseDigest(body) }
    expect(parseReleaseManifest(manifest)).toEqual(manifest)
    expect(computeReleaseDigest(body)).not.toBe(
      computeReleaseDigest(release()),
    )
    expect(() =>
      parseReleaseManifest({ ...manifest, compatibleUpTo: ['not-a-digest'] }),
    ).toThrow(/compatibleUpTo/)
    expect(() =>
      parseReleaseManifest({ ...manifest, compatibleUpTo: [previous, previous] }),
    ).toThrow(/duplicate/)
    expect(() =>
      parseReleaseManifest({ ...manifest, compatibleUpTo: previous }),
    ).toThrow(/compatibleUpTo/)
  })

  it('keeps legacy manifests without the field digest-stable and empty-semantics', () => {
    const legacyBody = release()
    // Digest computed exactly as the pre-field implementation did.
    const legacyDigest = createHash('sha256')
      .update(canonicalJson(legacyBody))
      .digest('hex')
    const legacy = { ...legacyBody, releaseDigest: legacyDigest }
    const parsed = parseReleaseManifest(legacy)
    expect(parsed.releaseDigest).toBe(legacyDigest)
    expect(parsed.compatibleUpTo).toBeUndefined()
    expect(computeReleaseDigest(parsed)).toBe(legacyDigest)
  })
})
