import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { parseCliArgs } from '../cli/args.js'
import {
  applyMemberBundle,
  exportMemberBundleFromRoot,
  exportMemberBundleFromRuntime,
} from './memberBundle.js'
import { WorkspaceRuntime } from './runtime.js'

describe('workspace memberBundle export & apply', () => {
  const temps: string[] = []

  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('exports a self-contained member bundle from root and imports it on a target device', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-mb-root-'))
    const memberDir = mkdtempSync(join(tmpdir(), 'starhive-mb-peer-'))
    temps.push(rootDir, memberDir)

    const { runtime: root } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'root-node',
      webPassphrase: 'dev-password',
    })
    const outPath = join(rootDir, 'member.json')
    const exported = await exportMemberBundleFromRoot({
      brokerRoot: rootDir,
      deviceId: 'dev-peer-1',
      label: 'peer-1',
      role: 'member',
      outPath,
    })
    expect(exported.workspaceId).toBe(root.workspaceId)
    expect(existsSync(outPath)).toBe(true)

    const applied = await applyMemberBundle({
      brokerRoot: memberDir,
      bundlePath: outPath,
      enableWeb: true,
      webBind: 'loopback',
      webPort: 8443,
    })
    expect(applied.workspaceId).toBe(root.workspaceId)
    expect(applied.deviceId).toBe('dev-peer-1')
    expect(applied.role).toBe('member')

    const loaded = WorkspaceRuntime.load({ root: memberDir })
    expect(loaded?.workspaceId).toBe(root.workspaceId)
    expect(loaded?.deviceId).toBe('dev-peer-1')
    const cfg = JSON.parse(readFileSync(join(memberDir, 'state', 'node-config.json'), 'utf8'))
    expect(cfg.web).toEqual({ enabled: true, bind: 'loopback', port: 8443 })
  })

  it('blocks overwriting an existing deviceId unless --force is passed on Root, and converges on replicas', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-mb-rot-root-'))
    const replicaDir = mkdtempSync(join(tmpdir(), 'starhive-mb-rot-replica-'))
    temps.push(rootDir, replicaDir)

    WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'root-node',
      webPassphrase: 'dev-password',
    })
    const replicaBundle = join(rootDir, 'replica.json')
    await exportMemberBundleFromRoot({
      brokerRoot: rootDir,
      deviceId: 'dev-replica',
      label: 'replica',
      role: 'member',
      outPath: replicaBundle,
    })
    const workerBundle1 = join(rootDir, 'worker-1.json')
    await exportMemberBundleFromRoot({
      brokerRoot: rootDir,
      deviceId: 'dev-worker',
      label: 'worker',
      role: 'member',
      outPath: workerBundle1,
    })
    await applyMemberBundle({ brokerRoot: replicaDir, bundlePath: replicaBundle })
    const replica = WorkspaceRuntime.load({ root: replicaDir })!
    const initialRoot = WorkspaceRuntime.load({ root: rootDir })!
    const initialWorker = initialRoot.store.getNs1().members['dev-worker']!
    expect(replica.store.mergeDelta({ ns1: { members: [initialWorker] } }).rejectedReasons).toEqual([])

    const workerBundle2 = join(rootDir, 'worker-2.json')
    await expect(
      exportMemberBundleFromRoot({
        brokerRoot: rootDir,
        deviceId: 'dev-worker',
        label: 'worker',
        role: 'member',
        outPath: workerBundle2,
      }),
    ).rejects.toThrow(/already exists/i)

    await exportMemberBundleFromRoot({
      brokerRoot: rootDir,
      deviceId: 'dev-worker',
      label: 'worker',
      role: 'member',
      outPath: workerBundle2,
      force: true,
    })
    const rotatedRoot = WorkspaceRuntime.load({ root: rootDir })!
    const rotatedWorker = rotatedRoot.store.getNs1().members['dev-worker']!
    expect(rotatedWorker.data.signPubKey).not.toBe(initialWorker.data.signPubKey)

    const merged = replica.store.mergeDelta({ ns1: { members: [rotatedWorker] } })
    expect(merged.rejectedReasons).toEqual([])
    expect(merged.hasChanges).toBe(true)
    expect(replica.store.getNs1().members['dev-worker']?.data.signPubKey).toBe(
      rotatedWorker.data.signPubKey,
    )
  })

  it('supports dryRun with zero NS1 mutation and rejects revoked deviceIds', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-mb-dry-root-'))
    temps.push(rootDir)

    const { runtime: root } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'root-node',
      webPassphrase: 'dev-password',
    })
    const beforeNs1 = root.store.getNs1()
    const beforeEpoch = beforeNs1.checkpoint.data.epoch
    const dryOut = join(rootDir, 'dry-member.json')

    const res = await exportMemberBundleFromRuntime(root, {
      brokerRoot: rootDir,
      deviceId: 'dev-dry-1',
      label: 'dry-1',
      outPath: dryOut,
      dryRun: true,
    })
    expect(res.deviceId).toBe('dev-dry-1')
    expect(existsSync(dryOut)).toBe(true)
    expect(statSync(dryOut).mode & 0o777).toBe(0o600)
    const afterNs1 = root.store.getNs1()
    expect(afterNs1.members['dev-dry-1']).toBeUndefined()
    expect(afterNs1.revoked['dev-dry-1']).toBeUndefined()
    expect(afterNs1.checkpoint.data.epoch).toBe(beforeEpoch)

    await exportMemberBundleFromRuntime(root, {
      brokerRoot: rootDir,
      deviceId: 'dev-revoked-1',
      label: 'revoked-1',
      outPath: join(rootDir, 'revoked-1.json'),
    })
    await root.revokeDevice('dev-revoked-1', 'test_revoke')

    await expect(
      exportMemberBundleFromRuntime(root, {
        brokerRoot: rootDir,
        deviceId: 'dev-revoked-1',
        label: 'revoked-1',
        outPath: join(rootDir, 'revoked-dry.json'),
        dryRun: true,
      }),
    ).rejects.toThrow(/revoked/i)
  })

  it('rejects legacy trusted/untrusted roles in CLI export-member args and applyMemberBundle', async () => {
    expect(
      parseCliArgs(['workspace', 'export-member', 'dev-1', '--out', 'bundle.json', '--role', 'member'])
        .workspaceRole,
    ).toBe('member')
    expect(() =>
      parseCliArgs(['workspace', 'export-member', 'dev-1', '--out', 'bundle.json', '--role', 'trusted']),
    ).toThrow(/--role must be member/)
    expect(() =>
      parseCliArgs(['workspace', 'export-member', 'dev-1', '--out', 'bundle.json', '--role', 'untrusted']),
    ).toThrow(/--role must be member/)

    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-mb-legacy-root-'))
    const targetDir = mkdtempSync(join(tmpdir(), 'starhive-mb-legacy-target-'))
    temps.push(rootDir, targetDir)

    WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'root-node',
      webPassphrase: 'dev-password',
    })
    const bundlePath = join(rootDir, 'member.json')
    await exportMemberBundleFromRoot({
      brokerRoot: rootDir,
      deviceId: 'dev-legacy-role',
      label: 'legacy-role',
      outPath: bundlePath,
    })

    for (const legacyRole of ['trusted', 'untrusted'] as const) {
      const parsed = JSON.parse(readFileSync(bundlePath, 'utf8')) as Record<string, unknown>
      parsed.role = legacyRole
      const legacyPath = join(rootDir, `legacy-${legacyRole}.json`)
      writeFileSync(legacyPath, JSON.stringify(parsed), 'utf8')
      await expect(
        applyMemberBundle({ brokerRoot: targetDir, bundlePath: legacyPath }),
      ).rejects.toThrow(/invalid workspace member bundle/i)
    }
  })
})
