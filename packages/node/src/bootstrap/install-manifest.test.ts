/**
 * The published release manifest is part of the atomic install (gateway-plan
 * §7.3 bootstrap/OTA parity). Failure injection covers the write/rename/fsync
 * windows and existing-release backfill; a corrupt manifest is never treated
 * as "missing".
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson } from '@starhive/contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BootstrapClientError } from './errors.js'
import { installRelease, readInstalledReleaseManifest } from './install.js'
import {
  computeReleaseDigest,
  parseReleaseManifest,
  serializeReleaseManifest,
  type FileRecord,
  type ReleaseManifest,
} from './manifest.js'

const faults = vi.hoisted(() => ({
  fsync: false,
  rename: false as false | 'stage' | 'manifest',
}))

function enospc(): NodeJS.ErrnoException {
  const error = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException
  error.code = 'ENOSPC'
  return error
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      if (faults.fsync) throw enospc()
      return actual.fsyncSync(fd)
    },
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      const source = String(from)
      if (
        (faults.rename === 'stage' && source.includes('.staging-')) ||
        (faults.rename === 'manifest' && source.includes('manifest.json.tmp-'))
      ) {
        throw enospc()
      }
      return actual.renameSync(from, to)
    },
  }
})

const roots: string[] = []

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

afterEach(() => {
  faults.fsync = false
  faults.rename = false
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function digest(data: string): string {
  return createHash('sha256').update(data).digest('hex')
}

function writeMode(path: string, data: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { mode })
  chmodSync(path, mode)
}

function buildRelease(root: string, marker = 'old'): ReleaseManifest {
  const contents: Record<string, [string, number]> = {
    'runtime/node/node': ['#!/bin/sh\necho node\n', 0o755],
    'runtime/supervisor/supervisor.mjs': ['// supervisor\n', 0o644],
    [`fixture/${marker}.txt`]: [marker, 0o644],
  }
  const files: FileRecord[] = []
  for (const [path, [content, mode]] of Object.entries(contents)) {
    writeMode(join(root, path), content, mode)
    files.push({
      mode: `0${mode.toString(8).padStart(3, '0')}`,
      path,
      sha256: digest(content),
      size: Buffer.byteLength(content),
    })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const body = {
    schemaVersion: 1 as const,
    target: {
      os: 'linux' as const,
      arch: 'x64' as const,
      libc: 'glibc' as const,
      minimumGlibc: '2.28',
    },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    files,
  }
  const manifest: ReleaseManifest = { ...body, releaseDigest: computeReleaseDigest(body) }
  writeFileSync(join(root, 'manifest.json'), serializeReleaseManifest(manifest), { mode: 0o600 })
  return manifest
}

function manifestPath(dataDir: string, manifest: ReleaseManifest): string {
  return join(dataDir, 'releases', manifest.releaseDigest, 'manifest.json')
}

function stagingEntries(dataDir: string): string[] {
  const releases = join(dataDir, 'releases')
  if (!existsSync(releases)) return []
  return readdirSync(releases).filter((name) => name.startsWith('.staging-'))
}

describe('release manifest publication', () => {
  it('publishes the canonical manifest inside releases/<digest>', () => {
    const source = makeRoot('starhive-manifest-src-')
    const data = makeRoot('starhive-manifest-data-')
    const manifest = buildRelease(source)

    installRelease(data, source, manifest)

    const path = manifestPath(data, manifest)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, 'utf8')).toBe(canonicalJson(manifest))
    expect(readInstalledReleaseManifest(data, manifest.releaseDigest)).toEqual(manifest)
    // The manifest itself is not a released file record.
    expect(manifest.files.some((file) => file.path === 'manifest.json')).toBe(false)
  })

  it('is idempotent and backfills only a missing manifest', () => {
    const source = makeRoot('starhive-manifest-src-')
    const data = makeRoot('starhive-manifest-data-')
    const manifest = buildRelease(source)

    installRelease(data, source, manifest)
    const first = readFileSync(manifestPath(data, manifest), 'utf8')
    installRelease(data, source, manifest)
    expect(readFileSync(manifestPath(data, manifest), 'utf8')).toBe(first)

    rmSync(manifestPath(data, manifest))
    installRelease(data, source, manifest)
    expect(readFileSync(manifestPath(data, manifest), 'utf8')).toBe(canonicalJson(manifest))
    expect(stagingEntries(data)).toEqual([])
  })

  it('never replaces a corrupt or different stored manifest', () => {
    const source = makeRoot('starhive-manifest-src-')
    const data = makeRoot('starhive-manifest-data-')
    const manifest = buildRelease(source)
    installRelease(data, source, manifest)

    const path = manifestPath(data, manifest)
    writeFileSync(path, '{not json', { mode: 0o600 })
    expect(() => installRelease(data, source, manifest)).toThrow(BootstrapClientError)
    expect(readFileSync(path, 'utf8')).toBe('{not json')
    expect(() => readInstalledReleaseManifest(data, manifest.releaseDigest)).toThrow(
      BootstrapClientError,
    )

    const other = buildRelease(makeRoot('starhive-manifest-other-'), 'other')
    writeFileSync(path, serializeReleaseManifest(other), { mode: 0o600 })
    expect(() => installRelease(data, source, manifest)).toThrow(/does not match/)
    expect(readFileSync(path, 'utf8')).toBe(canonicalJson(other))

    rmSync(path)
    expect(() => readInstalledReleaseManifest(data, manifest.releaseDigest)).toThrow(
      /manifest is missing/,
    )
  })

  it('leaves no published or staging tree when fsync fails during a new install', () => {
    const source = makeRoot('starhive-manifest-src-')
    const data = makeRoot('starhive-manifest-data-')
    const manifest = buildRelease(source)

    faults.fsync = true
    expect(() => installRelease(data, source, manifest)).toThrow(/ENOSPC/)
    faults.fsync = false

    expect(existsSync(join(data, 'releases', manifest.releaseDigest))).toBe(false)
    expect(stagingEntries(data)).toEqual([])
    // Same attempt retries cleanly; nothing was consumed remotely.
    installRelease(data, source, manifest)
    expect(parseReleaseManifest(JSON.parse(readFileSync(manifestPath(data, manifest), 'utf8'))))
      .toEqual(manifest)
  })

  it('leaves no staging tree when the release rename fails', () => {
    const source = makeRoot('starhive-manifest-src-')
    const data = makeRoot('starhive-manifest-data-')
    const manifest = buildRelease(source)

    faults.rename = 'stage'
    expect(() => installRelease(data, source, manifest)).toThrow(/ENOSPC/)
    faults.rename = false

    expect(existsSync(join(data, 'releases', manifest.releaseDigest))).toBe(false)
    expect(stagingEntries(data)).toEqual([])
    installRelease(data, source, manifest)
    expect(readInstalledReleaseManifest(data, manifest.releaseDigest)).toEqual(manifest)
  })

  it('leaves no temporary manifest when its rename fails', () => {
    const source = makeRoot('starhive-manifest-src-')
    const data = makeRoot('starhive-manifest-data-')
    const manifest = buildRelease(source)

    faults.rename = 'manifest'
    expect(() => installRelease(data, source, manifest)).toThrow(/ENOSPC/)
    faults.rename = false

    expect(existsSync(join(data, 'releases', manifest.releaseDigest))).toBe(false)
    expect(stagingEntries(data)).toEqual([])
    installRelease(data, source, manifest)
    expect(readInstalledReleaseManifest(data, manifest.releaseDigest)).toEqual(manifest)
  })

  it('keeps an existing release intact when the manifest backfill fails', () => {
    const source = makeRoot('starhive-manifest-src-')
    const data = makeRoot('starhive-manifest-data-')
    const manifest = buildRelease(source)
    installRelease(data, source, manifest)
    const releaseDir = join(data, 'releases', manifest.releaseDigest)
    const marker = join(releaseDir, 'fixture/old.txt')
    rmSync(manifestPath(data, manifest))

    faults.fsync = true
    expect(() => installRelease(data, source, manifest)).toThrow(/ENOSPC/)
    faults.fsync = false

    expect(readFileSync(marker, 'utf8')).toBe('old')
    expect(existsSync(manifestPath(data, manifest))).toBe(false)
    expect(readdirSync(releaseDir).filter((name) => name.includes('.tmp-'))).toEqual([])

    // The strict tree+digest rebuild fallback still has an intact tree, and a
    // later retry completes the record without touching the release.
    installRelease(data, source, manifest)
    expect(readInstalledReleaseManifest(data, manifest.releaseDigest)).toEqual(manifest)
  })
})
