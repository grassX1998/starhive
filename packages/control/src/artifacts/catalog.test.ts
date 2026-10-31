import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { releaseTransportCatalogSchema } from '@starhive/contracts'
import { StoreService } from '../core/store/service.js'
import {
  ARTIFACT_RELEASES_TABLE,
  MAX_RELEASE_FILES,
  buildReleaseCatalog,
  componentFiles,
  componentForPath,
  loadPublishedReleases,
  openArtifactsRepository,
  parseReleaseManifest,
  publishRelease,
  readReleaseManifest,
  releaseManifestDigest,
} from './catalog.js'
import { makeRelease } from './test-helpers.js'

const roots: string[] = []
const stores: StoreService[] = []

function temp(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function store(): StoreService {
  const value = new StoreService({ home: temp('starhive-artifacts-store-') })
  stores.push(value)
  return value
}

describe('release transport catalog', () => {
  it('groups components by the fixed path taxonomy and publishes blobs', async () => {
    const root = temp('starhive-artifacts-catalog-')
    const releaseRoot = join(root, 'release')
    const manifest = makeRelease(releaseRoot, {
      'runtime/broker/host/lib/host.js': ['host', 0o644],
      'runtime/claude/claude': ['claude', 0o755],
      'runtime/codex/codex': ['codex', 0o755],
      'node_modules/@starhive/contracts/lib/index.js': ['contracts', 0o644],
      'runtime/launcher/run.sh': ['run', 0o755],
    })
    expect(componentForPath('runtime/node/node')).toBe('node')
    expect(componentForPath('runtime/claude/claude')).toBe('cli')
    expect(componentForPath('app/broker.mjs')).toBe('dsh-host')
    expect(componentFiles(manifest, 'plugins').map((file) => file.path)).toEqual([
      'node_modules/@starhive/contracts/lib/index.js',
    ])

    const db = store()
    const repo = openArtifactsRepository(db)
    const published = await publishRelease({
      store: db,
      repo: repo.repo,
      directory: releaseRoot,
      blobRoot: join(root, 'blobs'),
    })
    expect(published.releaseDigest).toBe(manifest.releaseDigest)
    expect(published.components).toEqual([
      'node',
      'dsh-host',
      'cli',
      'plugins',
      'launcher',
      'supervisor',
    ])
    const parsed = releaseTransportCatalogSchema.parse(published.catalog)
    const components = parsed.releases[published.releaseDigest] ?? []
    expect(components.map((component) => component.name)).toEqual(published.components)
    for (const component of components) {
      const blob = join(root, 'blobs', component.blobSha256)
      expect(existsSync(blob)).toBe(true)
      expect(statSync(blob).size).toBe(Number(component.size))
      expect(component.chunkSize).toBe(8 * 1024 * 1024)
    }
    const loaded = loadPublishedReleases(repo.repo)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.manifest.releaseDigest).toBe(manifest.releaseDigest)
    expect(loaded[0]?.catalog).toEqual(published.catalog)
  })

  it('deduplicates identical component bytes across releases', async () => {
    const root = temp('starhive-artifacts-dedup-')
    const firstRoot = join(root, 'first')
    const secondRoot = join(root, 'second')
    const shared = '#!/bin/sh\necho shared\n'
    const first = makeRelease(firstRoot, {
      'runtime/node/node': [shared, 0o755],
      'runtime/claude/claude': ['one', 0o755],
    })
    const second = makeRelease(secondRoot, {
      'runtime/node/node': [shared, 0o755],
      'runtime/claude/claude': ['two', 0o755],
    })
    expect(first.releaseDigest).not.toBe(second.releaseDigest)
    const db = store()
    const repo = openArtifactsRepository(db)
    const blobRoot = join(root, 'blobs')
    const a = await publishRelease({ store: db, repo: repo.repo, directory: firstRoot, blobRoot })
    const b = await publishRelease({ store: db, repo: repo.repo, directory: secondRoot, blobRoot })
    const nodeA = a.catalog.releases[a.releaseDigest]?.find((item) => item.name === 'node')
    const nodeB = b.catalog.releases[b.releaseDigest]?.find((item) => item.name === 'node')
    expect(nodeA?.blobSha256).toBe(nodeB?.blobSha256)
    // Only one blob file exists for the shared node component.
    expect(existsSync(join(blobRoot, String(nodeA?.blobSha256)))).toBe(true)
    expect(loadPublishedReleases(repo.repo)).toHaveLength(2)
    expect(repo.repo.all('list_releases')).toHaveLength(2)
  })

  it('keeps the canonical manifest digest stable on re-read', () => {
    const root = temp('starhive-artifacts-digest-')
    const releaseRoot = join(root, 'release')
    const manifest = makeRelease(releaseRoot)
    expect(releaseManifestDigest(manifest)).toBe(manifest.releaseDigest)
    expect(readReleaseManifest(releaseRoot)).toEqual(manifest)
    expect(parseReleaseManifest(JSON.parse(readFileSync(join(releaseRoot, 'manifest.json'), 'utf8')))).toEqual(manifest)
    expect(
      buildReleaseCatalog(
        manifest,
        () => 1,
        () => createHash('sha256').update('x').digest('hex'),
      ).releases[manifest.releaseDigest]?.[0]?.size,
    ).toBe('1')
  })

  it('accepts the real DSH file count up to the shared 131072 bound', () => {
    const records = (count: number) => {
      const files = Array.from({ length: count }, (_, index) => ({
        mode: '0644',
        path: `f/${String(index)}`,
        sha256: 'a'.repeat(64),
        size: 1,
      }))
      files[0] = { mode: '0755', path: 'runtime/node/node', sha256: 'b'.repeat(64), size: 1 }
      files[1] = {
        mode: '0644',
        path: 'runtime/supervisor/supervisor.mjs',
        sha256: 'c'.repeat(64),
        size: 1,
      }
      return files
    }
    const release = (count: number) => {
      const body = {
        schemaVersion: 1 as const,
        target: { os: 'linux' as const, arch: 'x64' as const, libc: 'glibc' as const, minimumGlibc: '2.28' },
        entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
        files: records(count),
      }
      return { ...body, releaseDigest: releaseManifestDigest(body) }
    }
    expect(parseReleaseManifest(release(MAX_RELEASE_FILES)).files).toHaveLength(MAX_RELEASE_FILES)
    expect(() => parseReleaseManifest(release(MAX_RELEASE_FILES + 1))).toThrow(/bounded/)
  })

  it('rejects a tampered manifest before publishing', async () => {
    const root = temp('starhive-artifacts-tamper-')
    const releaseRoot = join(root, 'release')
    makeRelease(releaseRoot)
    const path = join(releaseRoot, 'manifest.json')
    const value = JSON.parse(readFileSync(path, 'utf8')) as { releaseDigest: string }
    value.releaseDigest = 'f'.repeat(64)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(path, JSON.stringify(value))
    expect(() => readReleaseManifest(releaseRoot)).toThrow(/releaseDigest/)
    expect(ARTIFACT_RELEASES_TABLE).toBe('artifact_releases')
  })
})
