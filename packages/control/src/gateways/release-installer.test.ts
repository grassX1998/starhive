import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  activateRelease,
  assertGatewayCompatibleEdge,
  gatewayInstallLayout,
  gatewayReleaseFromToolchainManifest,
  packGatewayRelease,
  publishReleaseToHome,
  readGatewayReleaseManifest,
  readHomeRollbackEvidence,
  rollbackRelease,
  GatewayReleaseError,
} from './release-installer.js'
import { fakeGatewayDir, makeGatewayRelease, writeMode } from './test-helpers.js'

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-release-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('gateway release pack/validate', () => {
  it('packs a deterministic verified release and publishes it immutably', async () => {
    const root = tempRoot()
    const first = makeGatewayRelease(root, { id: 'fixture-v1' })
    expect(first.releaseDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(first.treeDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(first.files.map((file) => file.path)).toContain('runtime/node/bin/node')
    expect(first.files.map((file) => file.path)).toContain('app/gateway.mjs')
    expect(first.files.map((file) => file.path)).toContain('package.json')

    // Same tree and id → same release digest (no timestamps in the manifest).
    const again = packGatewayRelease({
      directory: join(root, 'release-again'),
      gatewayDir: fakeGatewayDir(join(root, 'second')),
      nodePath: join(root, 'fake-node'),
      id: 'fixture-v1',
    })
    expect(again.treeDigest).toBe(first.treeDigest)
    expect(again.releaseDigest).toBe(first.releaseDigest)

    const home = join(root, 'home')
    const published = await publishReleaseToHome({
      home,
      releaseDirectory: join(root, 'release'),
    })
    expect(published.layout.root).toBe(join(home, '.local/share/starhive-gateway'))
    expect(published.created).toBe(true)
    const activated = await activateRelease(published.layout, first.releaseDigest)
    expect(activated.current).toBe(`releases/${first.releaseDigest}`)

    // Publishing the identical tree is idempotent.
    const replay = await publishReleaseToHome({ home, releaseDirectory: join(root, 'release') })
    expect(replay.created).toBe(false)
  })

  it('rejects tampered files, extra files and symlinks', async () => {
    const root = tempRoot()
    makeGatewayRelease(root, { id: 'fixture-v1' })
    const directory = join(root, 'release')
    writeFileSync(join(directory, 'lib', 'index.js'), 'tampered\n')
    expect(() => readGatewayReleaseManifest(directory)).toThrow(GatewayReleaseError)
    expect(() => readGatewayReleaseManifest(directory)).toThrow(/does not match the manifest/)

    const second = join(root, 'second')
    makeGatewayRelease(second, { id: 'fixture-v2' })
    writeFileSync(join(second, 'release', 'lib', 'extra.js'), 'extra\n')
    expect(() => readGatewayReleaseManifest(join(second, 'release'))).toThrow(/files/)

    const third = join(root, 'third')
    makeGatewayRelease(third, { id: 'fixture-v3' })
    const link = join(third, 'release', 'lib', 'link.js')
    symlinkSync('index.js', link)
    expect(() => readGatewayReleaseManifest(join(third, 'release'))).toThrow(/symlink|manifest/)
  })

  it('activates two releases, records previous and rolls back', async () => {
    const root = tempRoot()
    const one = makeGatewayRelease(root, { id: 'fixture-v1' })
    const two = makeGatewayRelease(join(root, 'two'), { id: 'fixture-v2' })
    const home = join(root, 'home')
    const first = await publishReleaseToHome({ home, releaseDirectory: join(root, 'release') })
    await activateRelease(first.layout, one.releaseDigest)
    const second = await publishReleaseToHome({
      home,
      releaseDirectory: join(root, 'two', 'release'),
    })
    const switched = await activateRelease(second.layout, two.releaseDigest)
    expect(switched.current).toBe(`releases/${two.releaseDigest}`)
    expect(switched.previous).toBe(`releases/${one.releaseDigest}`)

    const rolled = await rollbackRelease(gatewayInstallLayout(home))
    expect(rolled.current).toBe(`releases/${one.releaseDigest}`)
    expect(rolled.previous).toBe(`releases/${two.releaseDigest}`)
  })
})

describe('rollback compatibility evidence', () => {
  it('shares one compatibleUpTo decision and never exempts an empty or missing target', () => {
    const root = tempRoot()
    const one = makeGatewayRelease(root, { id: 'fixture-v1' })
    const two = makeGatewayRelease(join(root, 'two'), {
      id: 'fixture-v2',
      compatibleUpTo: [one.releaseDigest],
    })
    expect(
      assertGatewayCompatibleEdge({ fromManifest: two, toDigest: one.releaseDigest }),
    ).toBe(one.releaseDigest)
    expect(() =>
      assertGatewayCompatibleEdge({ fromManifest: one, toDigest: two.releaseDigest }),
    ).toThrow(GatewayReleaseError)
    expect(() =>
      assertGatewayCompatibleEdge({ fromManifest: two, toDigest: undefined }),
    ).toThrow(/missing/)
    expect(() =>
      assertGatewayCompatibleEdge({ fromManifest: undefined, toDigest: one.releaseDigest }),
    ).toThrow(/missing/)
  })

  it('verifies the actual current/previous links, manifests and trees before rollback', async () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const one = makeGatewayRelease(root, { id: 'fixture-v1' })
    const two = makeGatewayRelease(join(root, 'two'), {
      id: 'fixture-v2',
      compatibleUpTo: [one.releaseDigest],
    })
    const first = await publishReleaseToHome({ home, releaseDirectory: join(root, 'release') })
    await activateRelease(first.layout, one.releaseDigest)
    const second = await publishReleaseToHome({
      home,
      releaseDirectory: join(root, 'two', 'release'),
    })
    await activateRelease(second.layout, two.releaseDigest)

    const evidence = await readHomeRollbackEvidence({
      home,
      expectedCurrentDigest: two.releaseDigest,
      expectedTargetDigest: one.releaseDigest,
    })
    expect(evidence.current.releaseDigest).toBe(two.releaseDigest)
    expect(evidence.target.releaseDigest).toBe(one.releaseDigest)

    // Frozen expectation no longer matches the deployed links.
    await expect(
      readHomeRollbackEvidence({
        home,
        expectedCurrentDigest: one.releaseDigest,
        expectedTargetDigest: two.releaseDigest,
      }),
    ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })

    // Tampered tree in the actual current release.
    writeFileSync(join(second.layout.releasesDir, two.releaseDigest, 'lib', 'index.js'), 'x\n')
    await expect(
      readHomeRollbackEvidence({
        home,
        expectedCurrentDigest: two.releaseDigest,
        expectedTargetDigest: one.releaseDigest,
      }),
    ).rejects.toMatchObject({ code: 'ROLLBACK_INCOMPATIBLE' })
  })
})

describe('toolchain manifest → gateway release conversion', () => {  it('validates every item file and rejects non-gateway roots', async () => {
    const root = tempRoot()
    const directory = join(root, 'converted')
    writeMode(join(directory, 'runtime/node/bin/node'), '#!/bin/sh\nexit 0\n', 0o755)
    writeMode(join(directory, 'app/gateway.mjs'), '// gateway\n', 0o755)
    writeMode(join(directory, 'lib/index.js'), 'export {}\n', 0o644)
    writeMode(join(directory, 'assets/starhive-gateway.service'), '[Unit]\n', 0o644)
    const { createHash } = await import('node:crypto')
    const record = (path: string, body: string, mode: string) => ({
      path,
      mode,
      sha256: createHash('sha256').update(body).digest('hex'),
      size: Buffer.byteLength(body),
    })
    const manifest = gatewayReleaseFromToolchainManifest({
      directory,
      manifest: {
        items: [
          {
            id: 'node',
            files: [record('runtime/node/bin/node', '#!/bin/sh\nexit 0\n', '755')],
          },
          {
            id: 'gateway',
            files: [
              record('app/gateway.mjs', '// gateway\n', '755'),
              record('lib/index.js', 'export {}\n', '644'),
              record('assets/starhive-gateway.service', '[Unit]\n', '644'),
            ],
          },
        ],
      },
    })
    expect(manifest.files).toHaveLength(5)
    expect(manifest.files.map((file) => file.path)).toContain('package.json')
    expect(readGatewayReleaseManifest(directory).releaseDigest).toBe(manifest.releaseDigest)

    expect(() =>
      gatewayReleaseFromToolchainManifest({
        directory,
        manifest: { items: [{ id: 'broker', files: [record('node_modules/zod/index.js', 'x', '644')] }] },
      }),
    ).toThrow(/outside the gateway release layout/)
  })
})
