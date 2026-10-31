import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ToolchainError,
  ToolchainRegistry,
  hashTree,
  manifestDigest,
  packToolchainRelease,
  readToolchainManifest,
  stableJson,
  verifyReleaseDirectory,
  type ToolchainPlan,
} from './index.js'

function fixture(): { root: string; plan: ToolchainPlan; runScript: string; profile: string } {
  const root = mkdtempSync(join(tmpdir(), 'starhive-toolchain-'))
  const node = join(root, 'source-node')
  writeFileSync(node, '#!/bin/sh\necho v22.22.0\n', { mode: 0o755 })
  chmodSync(node, 0o755)
  const runScript = join(root, 'run.sh')
  writeFileSync(runScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(runScript, 0o755)
  const profile = join(root, 'profile')
  mkdirSync(profile, { mode: 0o700 })
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  const plan: ToolchainPlan = {
    id: 'fixture',
    target: { os: 'linux', arch: process.arch, libc: 'glibc', tmuxMinVersion: '3.2' },
    items: [
      {
        id: 'node',
        kind: 'runtime',
        version: '22.22.0',
        source: 'fixture',
        required: true,
        installPath: 'runtime/node',
        copy: { from: node, kind: 'file', to: 'runtime/node/node', executable: true },
      },
      {
        id: 'tmux',
        kind: 'system',
        version: '>=3.2',
        source: 'target system tmux',
        required: true,
        systemCommand: 'tmux',
      },
    ],
    compatibleUpTo: [],
  }
  return { root, plan, runScript, profile }
}

describe('toolchain release manifest', () => {
  it('is deterministic and covers files, modes and the launcher', () => {
    const { root, plan, runScript, profile } = fixture()
    try {
      const release = join(root, 'release')
      const manifest = packToolchainRelease({
        plan,
        directory: release,
        launch: { fixture: true, launcherSource: runScript, runScript, profileDir: profile },
      })
      expect(manifest.releaseDigest).toBe(manifestDigest(manifest))
      expect(manifest.releaseDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(manifest.items.map((item) => item.id)).toEqual(['node', 'tmux', 'launcher'])
      expect(manifest.items.find((item) => item.id === 'node')?.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(manifest.items.find((item) => item.id === 'launcher')?.fileCount).toBeGreaterThan(0)

      const reread = readToolchainManifest(release)
      expect(reread.releaseDigest).toBe(manifest.releaseDigest)
      expect(verifyReleaseDirectory(release, manifest)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps the release digest stable across packer runs after the WP07 move', () => {
    const { root, plan, runScript, profile } = fixture()
    try {
      const first = packToolchainRelease({
        plan,
        directory: join(root, 'first'),
        launch: { fixture: true, launcherSource: runScript, runScript, profileDir: profile },
      })
      const second = packToolchainRelease({
        plan,
        directory: join(root, 'second'),
        launch: { fixture: true, launcherSource: runScript, runScript, profileDir: profile },
      })
      expect(second.releaseDigest).toBe(first.releaseDigest)
      expect(readToolchainManifest(join(root, 'second')).releaseDigest).toBe(first.releaseDigest)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('detects a modified file and a rewritten manifest', () => {
    const { root, plan, runScript, profile } = fixture()
    try {
      const release = join(root, 'release')
      const manifest = packToolchainRelease({
        plan,
        directory: release,
        launch: { fixture: true, launcherSource: runScript, runScript, profileDir: profile },
      })
      const node = join(release, 'runtime', 'node', 'node')
      writeFileSync(node, '#!/bin/sh\necho tampered\n', { mode: 0o755 })
      chmodSync(node, 0o755)
      expect(verifyReleaseDirectory(release, manifest)).toContain('node')

      const manifestPath = join(release, 'manifest.json')
      const body = JSON.parse(JSON.stringify(manifest)) as { releaseDigest: string; id: string }
      body.id = 'rewritten'
      writeFileSync(manifestPath, JSON.stringify(body))
      expect(() => readToolchainManifest(release)).toThrow(ToolchainError)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('hashes paths and permissions exactly as the remote verifier does', () => {
    const { root } = fixture()
    try {
      const dir = join(root, 'tree')
      mkdirSync(dir, { mode: 0o700 })
      writeFileSync(join(dir, 'a'), 'one', { mode: 0o600 })
      writeFileSync(join(dir, 'b'), 'two', { mode: 0o644 })
      const first = hashTree(dir)
      const second = hashTree(dir)
      expect(second).toEqual(first)
      expect(first.files.map((file) => [file.path, file.mode])).toEqual([
        ['./a', '600'],
        ['./b', '644'],
      ])
      chmodSync(join(dir, 'a'), 0o640)
      expect(hashTree(dir).sha256).not.toBe(first.sha256)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('serializes object keys in a stable order', () => {
    expect(stableJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}')
  })

  it('registers packed manifests for the devices inventory', () => {
    const { root } = fixture()
    try {
      const body = {
        schemaVersion: 1,
        id: 'rel-1',
        target: { os: 'linux' as const, arch: process.arch, libc: 'glibc' as const, tmuxMinVersion: '3.2' },
        items: [],
        compatibleUpTo: [],
      }
      const manifest = { ...body, releaseDigest: manifestDigest(body) }
      writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest))

      const registry = new ToolchainRegistry({ directory: root })
      expect(registry.list().map((item) => item.id)).toEqual(['rel-1'])
      expect(registry.get('rel-1')?.releaseDigest).toBe(manifest.releaseDigest)
      expect(registry.defaultId()).toBe('rel-1')
      expect(new ToolchainRegistry().defaultManifest()).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
