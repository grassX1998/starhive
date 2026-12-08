import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { applyMemberBundle, exportMemberBundleFromRoot } from './memberBundle.js'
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
      role: 'trusted',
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
    expect(applied.role).toBe('trusted')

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
      role: 'trusted',
      outPath: replicaBundle,
    })
    const workerBundle1 = join(rootDir, 'worker-1.json')
    await exportMemberBundleFromRoot({
      brokerRoot: rootDir,
      deviceId: 'dev-worker',
      label: 'worker',
      role: 'untrusted',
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
        role: 'untrusted',
        outPath: workerBundle2,
      }),
    ).rejects.toThrow(/already exists/i)

    await exportMemberBundleFromRoot({
      brokerRoot: rootDir,
      deviceId: 'dev-worker',
      label: 'worker',
      role: 'untrusted',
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
})
