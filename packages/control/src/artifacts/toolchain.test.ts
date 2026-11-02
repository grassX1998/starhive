import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  releaseManifestFromToolchain,
  stableJson,
  verifyReleaseDirectory,
  type ToolchainPlan,
} from './index.js'
import { parseReleaseManifest, releaseManifestDigest } from './catalog.js'

function fixture(): {
  root: string
  plan: ToolchainPlan
  runScript: string
  profile: string
} {
  const root = mkdtempSync(join(tmpdir(), 'starhive-toolchain-'))
  const node = join(root, 'source-node')
  writeFileSync(node, '#!/bin/sh\necho v22.22.0\n', { mode: 0o755 })
  chmodSync(node, 0o755)
  const runScript = join(root, 'run.sh')
  writeFileSync(runScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(runScript, 0o755)
  const supervisorFile = join(root, 'supervisor.mjs')
  writeFileSync(supervisorFile, '// supervisor fixture\n', { mode: 0o644 })
  chmodSync(supervisorFile, 0o644)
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
      {
        id: 'supervisor',
        kind: 'broker',
        version: '0.0.0',
        source: 'fixture supervisor entry',
        required: true,
        installPath: 'runtime/supervisor',
        copy: {
          from: supervisorFile,
          kind: 'file',
          to: 'runtime/supervisor/supervisor.mjs',
        },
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
      expect(manifest.items.map((item) => item.id)).toEqual([
        'node',
        'tmux',
        'supervisor',
        'launcher',
      ])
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

  it('converts a packed toolchain tree into the flat device release manifest', () => {
    const { root, plan, runScript, profile } = fixture()
    try {
      const release = join(root, 'release')
      const packed = packToolchainRelease({
        plan,
        directory: release,
        launch: { fixture: true, launcherSource: runScript, runScript, profileDir: profile },
      })
      const device = releaseManifestFromToolchain({ directory: release, manifest: packed })
      expect(device.entry).toEqual({
        node: 'runtime/node/node',
        supervisor: 'runtime/supervisor/supervisor.mjs',
      })
      expect(device.files.map((file) => file.path)).toContain(
        'runtime/supervisor/supervisor.mjs',
      )
      expect(device.files.map((file) => file.path)).toContain('runtime/node/node')
      expect(device.files.every((file) => /^0[0-7]{3}$/.test(file.mode))).toBe(true)
      expect(device.releaseDigest).toBe(releaseManifestDigest(device))
      // The written file is now directly publishable/installable.
      const written = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
      expect(parseReleaseManifest(written)).toEqual(device)
      expect(written.files).toBeDefined()
      expect(written.items).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('carries the packer compatibleUpTo matrix into the device manifest', () => {
    const { root, plan, runScript, profile } = fixture()
    try {
      const previous = 'd'.repeat(64)
      const release = join(root, 'release-compatible')
      const packed = packToolchainRelease({
        plan: { ...plan, compatibleUpTo: [previous] },
        directory: release,
        launch: { fixture: true, launcherSource: runScript, runScript, profileDir: profile },
      })
      expect(packed.compatibleUpTo).toEqual([previous])
      const device = releaseManifestFromToolchain({ directory: release, manifest: packed })
      expect(device.compatibleUpTo).toEqual([previous])
      expect(device.releaseDigest).toBe(releaseManifestDigest(device))
      expect(parseReleaseManifest(JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))))
        .toEqual(device)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses to convert when the supervisor runtime entry is absent', () => {
    const { root, plan, runScript, profile } = fixture()
    try {
      const release = join(root, 'release')
      const packed = packToolchainRelease({
        plan,
        directory: release,
        launch: { fixture: true, launcherSource: runScript, runScript, profileDir: profile },
      })
      const withoutSupervisor = {
        ...packed,
        items: packed.items.filter((item) => item.id !== 'supervisor'),
      }
      expect(() =>
        releaseManifestFromToolchain({ directory: release, manifest: withoutSupervisor }),
      ).toThrow(ToolchainError)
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
