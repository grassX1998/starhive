import { mkdir, readFile, readlink, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { writeGatewayConfigAtomic } from './config.js'
import {
  activateGatewayRelease,
  computeTreeDigest,
  ensureInstallLayout,
  inspectInstallLayout,
  installLayout,
  publishGatewayRelease,
  readGatewayIdentity,
  rollbackGatewayRelease,
  verifyGatewayRelease,
  writeGatewayIdentity,
} from './installLayout.js'
import { makeConfig, makeListener } from './test-helpers.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const digestA = 'a'.repeat(32)
const digestB = 'b'.repeat(32)

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'starhive-gateway-layout-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  return home
}

async function makeReleaseSource(root: string, digest: string): Promise<string> {
  const dir = path.join(root, 'source', digest)
  await mkdir(path.join(dir, 'app'), { recursive: true })
  await mkdir(path.join(dir, 'lib'), { recursive: true })
  await writeFile(path.join(dir, 'app', 'gateway.mjs'), `// release ${digest}\n`, 'utf8')
  await writeFile(path.join(dir, 'lib', 'app.js'), 'export const ready = true\n', 'utf8')
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ releaseDigest: digest }), 'utf8')
  return dir
}

describe('local-managed install layout', () => {
  it('creates the §4 directory tree with private modes', async () => {
    const layout = installLayout({ home: await tempHome() })
    await ensureInstallLayout(layout)

    for (const dir of [layout.root, layout.releasesDir, layout.stateDir, layout.logsDir, layout.tmpDir]) {
      const info = await stat(dir)
      expect(info.isDirectory()).toBe(true)
      expect(info.mode & 0o777).toBe(0o700)
    }
    expect(layout.operationsDbPath).toBe(path.join(layout.stateDir, 'operations.db'))
  })

  it('writes a 0600 identity record and validates it', async () => {
    const layout = installLayout({ home: await tempHome() })
    const written = await writeGatewayIdentity(layout, {
      gatewayId: 'gw_local',
      deploymentMode: 'local-managed',
      ownerControlInstanceId: `ci_${'1'.repeat(24)}`,
      createdAt: '2026-10-31T00:00:00.000Z',
    })
    const info = await stat(layout.identityPath)
    expect(info.mode & 0o777).toBe(0o600)
    expect(await readGatewayIdentity(layout)).toEqual(written)
    await expect(
      writeGatewayIdentity(layout, { gatewayId: 'not-a-gateway', deploymentMode: 'local-managed' }),
    ).rejects.toMatchObject({ code: 'IDENTITY_INVALID' })
  })

  it('publishes, atomically activates and rolls back releases', async () => {
    const home = await tempHome()
    const layout = installLayout({ home })
    const sourceA = await makeReleaseSource(home, digestA)
    const sourceB = await makeReleaseSource(home, digestB)

    const treeA = await computeTreeDigest(sourceA)
    const publishedA = await publishGatewayRelease(layout, {
      digest: digestA,
      sourceDir: sourceA,
      expectedTreeDigest: treeA,
    })
    expect(publishedA).toMatchObject({ digest: digestA, treeDigest: treeA, created: true })
    expect(await publishGatewayRelease(layout, { digest: digestA, sourceDir: sourceA })).toMatchObject({
      created: false,
    })

    const activatedA = await activateGatewayRelease(layout, digestA)
    expect(activatedA.current).toBe(`releases/${digestA}`)
    expect(await readlink(layout.currentLink)).toBe(`releases/${digestA}`)

    await publishGatewayRelease(layout, { digest: digestB, sourceDir: sourceB })
    const activatedB = await activateGatewayRelease(layout, digestB)
    expect(activatedB.previous).toBe(`releases/${digestA}`)
    expect(await readlink(layout.previousLink)).toBe(`releases/${digestA}`)

    const rolledBack = await rollbackGatewayRelease(layout)
    expect(rolledBack.current).toBe(`releases/${digestA}`)
    expect(await readlink(layout.currentLink)).toBe(`releases/${digestA}`)
    expect(await readlink(layout.previousLink)).toBe(`releases/${digestB}`)

    const verified = await verifyGatewayRelease(layout, digestA, treeA)
    expect(verified.manifest).toEqual({ releaseDigest: digestA })
  })

  it('rejects unsafe digests, symlinked trees and manifest mismatches', async () => {
    const home = await tempHome()
    const layout = installLayout({ home })
    const source = await makeReleaseSource(home, digestA)

    await expect(
      publishGatewayRelease(layout, { digest: '../escape', sourceDir: source }),
    ).rejects.toMatchObject({ code: 'INVALID_DIGEST' })
    await expect(
      publishGatewayRelease(layout, { digest: digestA, sourceDir: source, expectedTreeDigest: 'c'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'RELEASE_DIGEST_MISMATCH' })

    await symlink('/etc/passwd', path.join(source, 'escape-link'))
    await expect(computeTreeDigest(source)).rejects.toMatchObject({ code: 'RELEASE_SYMLINK' })

    const badManifest = path.join(home, 'source', 'bad')
    await mkdir(badManifest, { recursive: true })
    await writeFile(path.join(badManifest, 'manifest.json'), JSON.stringify({ releaseDigest: digestB }), 'utf8')
    await publishGatewayRelease(layout, { digest: digestA, sourceDir: badManifest })
    await expect(activateGatewayRelease(layout, digestA)).rejects.toMatchObject({
      code: 'RELEASE_DIGEST_MISMATCH',
    })
    await expect(rollbackGatewayRelease(layout)).rejects.toMatchObject({ code: 'NO_PREVIOUS_RELEASE' })
  })

  it('inspects modes and current link without changing the layout', async () => {
    const home = await tempHome()
    const layout = installLayout({ home })
    await ensureInstallLayout(layout)
    await writeGatewayIdentity(layout, { gatewayId: 'gw_local', deploymentMode: 'local-managed' })
    await writeGatewayConfigAtomic(
      layout.configPath,
      makeConfig([makeListener({ port: 8843, target: { host: '127.0.0.1', port: 8791 } })]),
    )
    const source = await makeReleaseSource(home, digestA)
    await publishGatewayRelease(layout, { digest: digestA, sourceDir: source })
    await activateGatewayRelease(layout, digestA)

    const inspection = await inspectInstallLayout(layout)
    expect(inspection.ok).toBe(true)
    expect(inspection.checks.every((check) => check.ok)).toBe(true)

    const before = await stat(layout.root)
    await inspectInstallLayout(layout)
    const after = await stat(layout.root)
    expect(after.mode).toBe(before.mode)
  })

  it('ships the standard user unit with the required hardening directives', async () => {
    const unit = await readFile(
      new URL('../assets/starhive-gateway.service', import.meta.url),
      'utf8',
    )
    expect(unit).toContain(
      'ExecStart=%h/.local/share/starhive-gateway/current/runtime/node/bin/node %h/.local/share/starhive-gateway/current/app/gateway.mjs --config %h/.local/share/starhive-gateway/config.json',
    )
    expect(unit).toContain('Restart=on-failure')
    expect(unit).toContain('RestartSec=2')
    expect(unit).toContain('UMask=0077')
    expect(unit).toContain('NoNewPrivileges=true')
    expect(unit).toContain('WantedBy=default.target')
  })
})
