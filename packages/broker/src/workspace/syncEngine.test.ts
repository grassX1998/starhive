import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  WORKSPACE_DOMAIN_SEP,
  type Ns2Entry,
  type WorkspaceSyncMessage,
} from '@starhive/protocol'

import { generateDeviceIdentity, signCanonical, type DeviceIdentity } from './crypto.js'
import { WorkspaceRuntime } from './runtime.js'
import { WorkspaceStore, WorkspaceStoreError } from './store.js'
import { WorkspaceSyncEngine, type SyncTransport } from './syncEngine.js'

/**
 * 纯内存可编程 Mesh 仿真网络：
 * - 支持全互联/任意拓扑、动态分区与单机休眠；
 * - 支持拦截/丢弃指定消息类型（模拟 Blob 传输中断）；
 * - 记录消息计数、断连事件与安全拒收日志。
 */
class SimulatedMeshNetwork {
  private readonly nodes = new Map<string, WorkspaceSyncEngine>()
  private readonly links = new Map<string, Set<string>>()
  private readonly queue: Array<{ from: string; to: string; msg: WorkspaceSyncMessage }> = []
  readonly kicked: Array<{ by: string; target: string; reason: string }> = []
  readonly rejected: Array<{ node: string; from: string; reasons: readonly string[] }> = []
  readonly snapshotResets: Array<{ node: string; from: string }> = []
  readonly peerFeatures = new Map<string, ReadonlySet<string>>()
  dropFilter: ((from: string, to: string, msg: WorkspaceSyncMessage) => boolean) | null = null
  totalMessagesDelivered = 0

  register(store: WorkspaceStore): WorkspaceSyncEngine {
    const id = store.identity.deviceId
    const transport: SyncTransport = {
      listOnlinePeers: () => [...(this.links.get(id) ?? [])],
      send: (peerId, message) => {
        if (!this.links.get(id)?.has(peerId)) return
        if (this.dropFilter?.(id, peerId, message) === true) return
        this.queue.push({ from: id, to: peerId, msg: structuredClone(message) })
      },
      disconnectPeer: (peerId, reason) => {
        this.kicked.push({ by: id, target: peerId, reason })
        this.disconnect(id, peerId)
      },
      getPeerFeatures: peerId => this.peerFeatures.get(peerId),
    }
    const engine = new WorkspaceSyncEngine({
      store,
      transport,
      callbacks: {
        onRejected: (from, reasons) => this.rejected.push({ node: id, from, reasons }),
        onSnapshotReset: from => this.snapshotResets.push({ node: id, from }),
      },
    })
    this.nodes.set(id, engine)
    if (!this.links.has(id)) this.links.set(id, new Set())
    return engine
  }

  connect(a: string, b: string): void {
    this.links.get(a)?.add(b)
    this.links.get(b)?.add(a)
  }

  disconnect(a: string, b: string): void {
    this.links.get(a)?.delete(b)
    this.links.get(b)?.delete(a)
  }

  setOffline(id: string): void {
    for (const peer of [...(this.links.get(id) ?? [])]) {
      this.disconnect(id, peer)
    }
  }

  connectAll(ids: readonly string[]): void {
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        this.connect(ids[i] as string, ids[j] as string)
      }
    }
  }

  async handshakePair(a: string, b: string): Promise<void> {
    this.connect(a, b)
    await this.nodes.get(a)?.onPeerConnected(b)
    await this.nodes.get(b)?.onPeerConnected(a)
    await this.drain()
  }

  async handshakeAll(ids: readonly string[]): Promise<void> {
    this.connectAll(ids)
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const a = ids[i] as string
        const b = ids[j] as string
        await this.nodes.get(a)?.onPeerConnected(b)
        await this.nodes.get(b)?.onPeerConnected(a)
      }
    }
    await this.drain()
  }

  async drain(maxSteps = 2_000): Promise<number> {
    let steps = 0
    while (this.queue.length > 0) {
      if (steps >= maxSteps) {
        throw new Error(`Simulation did not terminate within ${maxSteps} messages (possible loop)`)
      }
      const next = this.queue.shift()!
      if (!this.links.get(next.from)?.has(next.to)) continue
      steps += 1
      this.totalMessagesDelivered += 1
      await this.nodes.get(next.to)?.handleMessage(next.from, next.msg)
    }
    return steps
  }
}

interface TestCluster {
  net: SimulatedMeshNetwork
  nowMs: { value: number }
  mba: WorkspaceSyncEngine
  glu: WorkspaceSyncEngine
  res: WorkspaceSyncEngine
  recoveryPhrase: string
  mbaId: DeviceIdentity
  gluId: DeviceIdentity
  resId: DeviceIdentity
}

async function createBaseCluster(): Promise<TestCluster> {
  const nowMs = { value: 1_760_000_000_000 }
  const clock = (): number => nowMs.value
  const net = new SimulatedMeshNetwork()

  const mbaId = generateDeviceIdentity('dev_mba')
  const gluId = generateDeviceIdentity('dev_glu')
  const resId = generateDeviceIdentity('dev_res')

  const { store: mbaStore, recoveryPhrase } = WorkspaceStore.initRoot({
    identity: mbaId,
    label: 'MacBook Air',
    webPassphrase: 'web-pass-123',
    now: clock,
  })
  mbaStore.approveDevice({
    deviceId: gluId.deviceId,
    signPubKey: gluId.sign.pubKey,
    boxPubKey: gluId.box.pubKey,
    role: 'member',
    label: 'hub-node',
  })
  mbaStore.approveDevice({
    deviceId: resId.deviceId,
    signPubKey: resId.sign.pubKey,
    boxPubKey: resId.box.pubKey,
    role: 'member',
    label: 'gpu-node',
  })

  const snap = mbaStore.getSnapshot()
  const gluStore = new WorkspaceStore({ identity: gluId, snapshot: snap, now: clock })
  const resStore = new WorkspaceStore({ identity: resId, snapshot: snap, now: clock })

  const mba = net.register(mbaStore)
  const glu = net.register(gluStore)
  const res = net.register(resStore)

  await net.handshakeAll([mbaId.deviceId, gluId.deviceId, resId.deviceId])
  return { net, nowMs, mba, glu, res, recoveryPhrase, mbaId, gluId, resId }
}

describe('Zero-Hub Workspace 12 项同步算法与安全验收矩阵', () => {
  it('1. 多 Trusted 离线并发编辑不同 Key：重连后无损合并', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()
    const mba2Id = generateDeviceIdentity('dev_mba2')
    const { delta: approveDelta } = mba.store.approveDevice({
      deviceId: mba2Id.deviceId,
      signPubKey: mba2Id.sign.pubKey,
      boxPubKey: mba2Id.box.pubKey,
      role: 'member',
      label: 'MacBook Pro',
    })
    await mba.broadcastLocalDelta(approveDelta)
    await net.drain()

    const mba2Store = new WorkspaceStore({
      identity: mba2Id,
      snapshot: mba.store.getSnapshot(),
      now: () => nowMs.value,
    })
    const mba2 = net.register(mba2Store)

    // 两台 Trusted 同时离线，各自编辑不同配置项
    net.setOffline(mba.store.identity.deviceId)
    net.setOffline(mba2.store.identity.deviceId)

    nowMs.value += 1_000
    mba.store.putConfig('mcp:github', { command: 'npx', args: ['-y', '@mcp/github'] })
    mba2.store.putConfig('skill:review', { enabled: true, title: 'Code Review' })

    // 恢复连接并反熵同步
    await net.handshakeAll([
      mba.store.identity.deviceId,
      mba2.store.identity.deviceId,
      glu.store.identity.deviceId,
      res.store.identity.deviceId,
    ])

    for (const node of [mba, mba2, glu, res]) {
      expect(node.store.getConfigValue('mcp:github')).toEqual({
        command: 'npx',
        args: ['-y', '@mcp/github'],
      })
      expect(node.store.getConfigValue('skill:review')).toEqual({
        enabled: true,
        title: 'Code Review',
      })
    }
    expect(mba.store.getDigests()).toEqual(glu.store.getDigests())
    expect(mba2.store.getDigests()).toEqual(res.store.getDigests())
  })

  it('2. 多 Trusted 离线并发编辑同一 Key：按 HLC 严格全序确定性收敛', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()
    const mba2Id = generateDeviceIdentity('dev_mba2')
    mba.store.approveDevice({
      deviceId: mba2Id.deviceId,
      signPubKey: mba2Id.sign.pubKey,
      boxPubKey: mba2Id.box.pubKey,
      role: 'member',
      label: 'MacBook Pro',
    })
    const mba2 = net.register(
      new WorkspaceStore({
        identity: mba2Id,
        snapshot: mba.store.getSnapshot(),
        now: () => nowMs.value,
      }),
    )

    net.setOffline(mba.store.identity.deviceId)
    net.setOffline(mba2.store.identity.deviceId)

    // 同一毫秒并发修改相同 key，按 nodeId 字典序 ('dev_mba2' > 'dev_mba') 确定胜出者
    nowMs.value += 5_000
    mba.store.putConfig('model.provider', { name: 'A-Provider' })
    mba2.store.putConfig('model.provider', { name: 'B-Provider' })

    await net.handshakeAll([
      mba.store.identity.deviceId,
      mba2.store.identity.deviceId,
      glu.store.identity.deviceId,
      res.store.identity.deviceId,
    ])

    for (const node of [mba, mba2, glu, res]) {
      expect(node.store.getConfigValue('model.provider')).toEqual({ name: 'B-Provider' })
    }
  })

  it('3. Untrusted 零信任转发：MacBook 推给 hub-node 后立刻离线，gpu-node 上线完整同步', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()

    // gpu-node 先离线
    net.setOffline(res.store.identity.deviceId)
    nowMs.value += 1_000
    const { delta } = mba.store.putConfig('instructions.text', 'Always use TypeScript strict mode')
    await mba.broadcastLocalDelta(delta)
    await net.drain()

    // MacBook Air 立刻合盖离线
    net.setOffline(mba.store.identity.deviceId)
    expect(glu.store.getConfigValue('instructions.text')).toBe('Always use TypeScript strict mode')

    // gpu-node 醒来仅连接常驻的 Untrusted hub-node
    await net.handshakePair(res.store.identity.deviceId, glu.store.identity.deviceId)

    expect(res.store.getConfigValue('instructions.text')).toBe('Always use TypeScript strict mode')
    expect(res.store.getDigests()).toEqual(glu.store.getDigests())
  })

  it('4. 成员平权写入 & 未知/已吊销设备伪造攻击全被拒绝', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()

    // 活跃成员（glu）平权可写 NS2 配置并收敛到全网
    nowMs.value += 500
    const { delta: memberDelta } = glu.store.putConfig('model.memberNote', { ok: true })
    await glu.broadcastLocalDelta(memberDelta)
    await net.drain()
    expect(mba.store.getConfigValue('model.memberNote')).toEqual({ ok: true })

    // 先由 Root 写入合法配置
    nowMs.value += 1_000
    const { entry: legit, delta } = mba.store.putConfig('model.provider', { name: 'Official' })
    await mba.broadcastLocalDelta(delta)
    await net.drain()

    // 恶意未入域设备构造伪造更高 HLC 并用自己私钥签名的假 NS2 条目注入网络
    const attackerId = generateDeviceIdentity('dev_unknown_attacker')
    const forgedData = {
      ...legit.data,
      hlc: { pt: nowMs.value + 5_000, lc: 99, nodeId: attackerId.deviceId },
      plainValue: { name: 'Evil-Injected' },
    }
    const forgedEntry: Ns2Entry = {
      data: forgedData,
      signerDeviceId: attackerId.deviceId,
      signature: signCanonical(
        WORKSPACE_DOMAIN_SEP.ns2Entry,
        forgedData,
        attackerId.sign.privKey,
      ),
    }

    await res.handleMessage(glu.store.identity.deviceId, {
      type: 'sync.delta',
      workspaceId: mba.store.workspaceId,
      delta: { ns2: [forgedEntry] },
    })

    // 合法值毫发无损，且记录安全拒收原因
    expect(res.store.getConfigValue('model.provider')).toEqual({ name: 'Official' })
    expect(
      net.rejected.some(
        r => r.node === res.store.identity.deviceId && r.reasons.some(s => s.includes('invalid_sig')),
      ),
    ).toBe(true)
  })

  it('5. Untrusted 最小权限隔离：未授权 Secret 可正常经其转发，但本地解密严格返回 undefined', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()

    // 仅授权 hub-node（不包含 gpu-node）
    nowMs.value += 1_000
    const { delta } = mba.store.putSecret('gitlab.prod', 'glpat-only-for-glu', [
      glu.store.identity.deviceId,
    ])
    await mba.broadcastLocalDelta(delta)
    await net.drain()

    // MacBook（Trusted）和 hub-node 可解密，gpu-node 无法解密
    expect(mba.store.readSecret('gitlab.prod')).toBe('glpat-only-for-glu')
    expect(glu.store.readSecret('gitlab.prod')).toBe('glpat-only-for-glu')
    expect(res.store.readSecret('gitlab.prod')).toBeUndefined()

    // 即使 gpu-node 持有该密文并转发给新节点，内容依旧完整可验签
    expect(res.store.getNs2Entry('secret:gitlab.prod')?.data.mode).toBe('sealed')
  })

  it('6. 离线异步审批与自动 Re-wrap Secrets：MacBook 离线收申请，上线审批后新机解开授权 Secret', async () => {
    const { net, nowMs, mba, glu } = await createBaseCluster()

    // 先写入两个 Secrets：anthropic（准备授给新机）与 corp-prod（不授给新机）
    nowMs.value += 1_000
    const s1 = mba.store.putSecret('anthropic', 'sk-ant-shared')
    const s2 = mba.store.putSecret('corp-prod', 'sk-corp-restricted', [glu.store.identity.deviceId])
    await mba.broadcastLocalDelta({ ns2: [s1.entry, s2.entry] })
    await net.drain()

    // MacBook Air 合盖离线
    net.setOffline(mba.store.identity.deviceId)

    // 新设备 dev-workstation 在 MacBook 离线时，凭 hub-node 签发的邀请码提交 JoinRequest
    const { inviteCode } = glu.store.issueInviteCode()
    const wslId = generateDeviceIdentity('dev_wsl')
    const joinReq = WorkspaceStore.createJoinRequest({
      identity: wslId,
      workspaceId: mba.store.workspaceId,
      inviteCode,
      hostname: 'dev-workstation',
      os: 'linux',
      arch: 'x64',
      nowMs: nowMs.value,
    })
    const { delta: reqDelta } = glu.store.acceptJoinRequest(joinReq)
    await glu.broadcastLocalDelta(reqDelta)
    await net.drain()

    // MacBook Air 醒来连接 hub-node，自动通过反熵收到 NS3 待审批申请
    await net.handshakePair(mba.store.identity.deviceId, glu.store.identity.deviceId)
    const pending = mba.store.listPendingJoinRequests()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.data.deviceId).toBe('dev_wsl')
    expect(pending[0]?.data.sasCode).toBe(joinReq.data.sasCode)

    // MacBook Air 审批为工作设备，只授权 anthropic，不授权 corp-prod
    nowMs.value += 1_000
    const { delta: approveDelta } = mba.store.approveDevice({
      deviceId: wslId.deviceId,
      signPubKey: wslId.sign.pubKey,
      boxPubKey: wslId.box.pubKey,
      role: 'member',
      label: 'dev-workstation',
      grantSecretKeys: ['anthropic'],
    })
    await mba.broadcastLocalDelta(approveDelta)
    await net.drain()

    // MacBook 再次离线，新设备从 hub-node 拿到最新快照入域
    net.setOffline(mba.store.identity.deviceId)
    const wslStore = new WorkspaceStore({
      identity: wslId,
      snapshot: glu.store.getSnapshot(),
      now: () => nowMs.value,
    })

    expect(wslStore.verifyPeerTlsIdentity(wslId.deviceId, wslId.sign.pubKey)).toBe(true)
    expect(wslStore.readSecret('anthropic')).toBe('sk-ant-shared')
    expect(wslStore.readSecret('corp-prod')).toBeUndefined()
  })

  it('7. 次级 Trusted 失陷与 Checkpoint 清场：Root 吊销并推进 configEpoch，离线恶意配置全被拒绝且 Secret 轮换前向隔离', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()
    const subId = generateDeviceIdentity('dev_sub_trusted')
    const { delta: addSub } = mba.store.approveDevice({
      deviceId: subId.deviceId,
      signPubKey: subId.sign.pubKey,
      boxPubKey: subId.box.pubKey,
      role: 'member',
      label: 'Secondary Mac',
    })
    const { delta: secDelta } = mba.store.putSecret('openai', 'sk-openai-v1')
    await mba.broadcastLocalDelta({ ...addSub, ns2: secDelta.ns2 })
    await net.drain()

    const subStore = new WorkspaceStore({
      identity: subId,
      snapshot: mba.store.getSnapshot(),
      now: () => nowMs.value,
    })
    const sub = net.register(subStore)
    await net.handshakeAll([
      mba.store.identity.deviceId,
      subId.deviceId,
      glu.store.identity.deviceId,
      res.store.identity.deviceId,
    ])
    expect(sub.store.readSecret('openai')).toBe('sk-openai-v1')

    // 次级 Trusted 试图反杀 Root 必须抛出 ROOT_KEY_REQUIRED
    expect(() => sub.store.revokeDevice({ deviceId: mba.store.identity.deviceId })).toThrow(
      WorkspaceStoreError,
    )

    // 模拟次级 Trusted 离线失陷并写入恶意配置
    net.setOffline(subId.deviceId)
    nowMs.value += 2_000
    const { delta: evilDelta } = sub.store.putConfig('instructions.text', 'EVIL_BACKDOOR')

    // 与此同时，Root 吊销次级 Trusted（自动升 configEpoch=2 并重签 Checkpoint + 轮换 Secret CEK）
    nowMs.value += 1_000
    const { delta: revokeDelta } = mba.store.revokeDevice({
      deviceId: subId.deviceId,
      reason: 'laptop_stolen',
    })
    await mba.broadcastLocalDelta(revokeDelta)
    await net.drain()

    expect(glu.store.isRevoked(subId.deviceId)).toBe(true)
    expect(glu.store.configEpoch).toBe(2)

    // 攻击者尝试向 hub-node 注入失陷期间签发的恶意配置，必须被拒绝
    const resMerge = glu.store.mergeDelta(evilDelta)
    expect(resMerge.hasChanges).toBe(false)
    expect(glu.store.getConfigValue('instructions.text')).toBeUndefined()

    // 新轮换的 Secret 密文已移除 subId 的信封，subId 即使截获也再也解不开
    const rotatedEntry = glu.store.getNs2Entry('secret:openai')
    expect(rotatedEntry?.data.epoch).toBe(2)
    expect(rotatedEntry?.data.sealed?.sealedKeys[subId.deviceId]).toBeUndefined()
    expect(glu.store.readSecret('openai')).toBe('sk-openai-v1')
  })

  it('8. 时钟毒化防护：节点时钟被调快 1 小时后写入，其他节点触发 MAX_CLOCK_DRIFT_MS 熔断拒收', async () => {
    const { net, nowMs, mba, glu } = await createBaseCluster()
    const mba2Id = generateDeviceIdentity('dev_clock_bad')
    const { delta: approveDelta } = mba.store.approveDevice({
      deviceId: mba2Id.deviceId,
      signPubKey: mba2Id.sign.pubKey,
      boxPubKey: mba2Id.box.pubKey,
      role: 'member',
      label: 'Bad Clock Mac',
    })
    await mba.broadcastLocalDelta(approveDelta)
    await net.drain()
    expect(glu.store.isTrusted(mba2Id.deviceId)).toBe(true)

    const badClockStore = new WorkspaceStore({
      identity: mba2Id,
      snapshot: mba.store.getSnapshot(),
      // 时钟超前正常网络 1 小时
      now: () => nowMs.value + 3_600_000,
    })

    const { delta: poisonedDelta } = badClockStore.putConfig('model.provider', {
      name: 'Future-Lock',
    })
    const mergeRes = glu.store.mergeDelta(poisonedDelta)
    expect(mergeRes.hasChanges).toBe(false)
    expect(mergeRes.rejectedReasons.some(r => r.includes('clock_drift'))).toBe(true)
    expect(glu.store.getConfigValue('model.provider')).toBeUndefined()
  })

  it('9. Blob-Before-Commit 原子性：Blob 传输中断时不提交半成品条目，网络恢复后完整拉取并生效', async () => {
    const { net, nowMs, mba, glu } = await createBaseCluster()

    const skillBlob = Buffer.from('# Super Skill\nNever leak secrets.\n', 'utf8')
    nowMs.value += 1_000
    const { entry, delta } = mba.store.putConfig(
      'skill:super',
      { title: 'Super Skill' },
      [skillBlob],
    )
    const expectedSha = entry.data.blobRefs?.[0]?.sha256
    expect(expectedSha).toBeDefined()

    // 模拟传输中断：丢弃 sync.getBlobsRes
    net.dropFilter = (_from, _to, msg) => msg.type === 'sync.getBlobsRes'
    await mba.broadcastLocalDelta(delta)
    await net.drain()

    // Blob 尚未落盘，glu 绝不提交悬空的 skill:super 条目
    expect(glu.store.getConfigValue('skill:super')).toBeUndefined()
    expect(glu.store.blobs.has(expectedSha!)).toBe(false)

    // 网络恢复后重新反熵同步，完整拉齐 Blob 后自动原子提交
    net.dropFilter = null
    await net.handshakePair(mba.store.identity.deviceId, glu.store.identity.deviceId)

    expect(glu.store.getConfigValue('skill:super')).toEqual({ title: 'Super Skill' })
    expect(glu.store.blobs.get(expectedSha!)?.toString('utf8')).toBe(skillBlob.toString('utf8'))
  })

  it('10. 90 天超长离线防僵尸复活：落后于 gcFloorHlc 的节点重连强制 Snapshot Reset', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()

    // T0: 写入临时配置并同步到全网（含 res）
    nowMs.value += 1_000
    const { delta: d1 } = mba.store.putConfig('mcp:legacy', { enabled: true })
    await mba.broadcastLocalDelta(d1)
    await net.drain()
    expect(res.store.getConfigValue('mcp:legacy')).toEqual({ enabled: true })

    // res 进入超长休眠离线
    net.setOffline(res.store.identity.deviceId)

    // T0 + 1 天：删除 mcp:legacy 写入 Tombstone
    nowMs.value += 86_400_000
    const { delta: delDelta } = mba.store.deleteConfig('mcp:legacy')
    await mba.broadcastLocalDelta(delDelta)
    await net.drain()

    // T0 + 95 天：Root 推进 gcFloorHlc 并物理清理 Tombstone
    nowMs.value += 95 * 86_400_000
    const floorHlc = { pt: nowMs.value - 90 * 86_400_000, lc: 0, nodeId: '' }
    const gcDelta = mba.store.advanceGcFloor(floorHlc)
    await mba.broadcastLocalDelta(gcDelta)
    await net.drain()

    // 确认 Tombstone 已被物理清除
    expect(mba.store.getNs2Entry('mcp:legacy')).toBeUndefined()
    expect(glu.store.getNs2Entry('mcp:legacy')).toBeUndefined()

    // res 休眠 96 天后醒来重连：触发 Snapshot Reset，旧条目绝不复活！
    await net.handshakePair(res.store.identity.deviceId, glu.store.identity.deviceId)

    expect(net.snapshotResets.some(s => s.node === res.store.identity.deviceId)).toBe(true)
    expect(res.store.getConfigValue('mcp:legacy')).toBeUndefined()
    expect(glu.store.getConfigValue('mcp:legacy')).toBeUndefined()
    expect(mba.store.getConfigValue('mcp:legacy')).toBeUndefined()
  })

  it('11. 环状网络 Anti-Loop：4 节点全互联推送变更，有限消息即收敛且无广播风暴', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()
    const wslId = generateDeviceIdentity('dev_wsl_ring')
    const { delta: addWsl } = mba.store.approveDevice({
      deviceId: wslId.deviceId,
      signPubKey: wslId.sign.pubKey,
      boxPubKey: wslId.box.pubKey,
      role: 'member',
      label: 'WSL',
    })
    await mba.broadcastLocalDelta(addWsl)
    await net.drain()

    const wsl = net.register(
      new WorkspaceStore({
        identity: wslId,
        snapshot: mba.store.getSnapshot(),
        now: () => nowMs.value,
      }),
    )
    const ids = [
      mba.store.identity.deviceId,
      glu.store.identity.deviceId,
      res.store.identity.deviceId,
      wslId.deviceId,
    ]
    await net.handshakeAll(ids)

    const beforeCount = net.totalMessagesDelivered
    nowMs.value += 1_000
    const { delta } = mba.store.putConfig('release.source', { repo: 'grassX1998/starhive' })
    await mba.broadcastLocalDelta(delta)
    const steps = await net.drain(100)

    // 4 节点全互联单条变更在极少步数内严格收敛停止（绝无无限环路）
    expect(steps).toBeLessThanOrEqual(15)
    expect(net.totalMessagesDelivered - beforeCount).toBe(steps)
    for (const node of [mba, glu, res, wsl]) {
      expect(node.store.getConfigValue('release.source')).toEqual({
        repo: 'grassX1998/starhive',
      })
    }
  })

  it('12. Recovery Key 灾难接管与磁盘持久化：唯一 MacBook 销毁后凭 24 词助记词接管全网并吊销旧机', async () => {
    const { net, nowMs, mba, glu, res, recoveryPhrase } = await createBaseCluster()

    nowMs.value += 1_000
    const { delta: cfgDelta } = mba.store.putConfig('agent:explorer', {
      model: 'claude-sonnet',
    })
    await mba.broadcastLocalDelta(cfgDelta)
    await net.drain()

    // 模拟原 MacBook Air 彻底损毁下线
    const lostMbaId = mba.store.identity.deviceId
    net.setOffline(lostMbaId)

    // 新 MacBook Air 凭 24 词 Recovery Key + 从常驻 hub-node 拉取的快照完成灾难接管
    const tempDir = mkdtempSync(join(tmpdir(), 'starhive-ws-recovery-'))
    try {
      const newMbaId = generateDeviceIdentity('dev_mba_new')
      nowMs.value += 2_000
      const { store: newMbaStore, delta: recoveryDelta } = WorkspaceStore.recoverFromPhrase({
        recoveryPhrase,
        newIdentity: newMbaId,
        label: 'New MacBook Air',
        existingSnapshot: glu.store.getSnapshot(),
        revokeLostDeviceId: lostMbaId,
        stateDir: tempDir,
        now: () => nowMs.value,
      })

      const newMba = net.register(newMbaStore)
      net.connect(newMbaId.deviceId, glu.store.identity.deviceId)
      await newMba.broadcastLocalDelta(recoveryDelta)
      await net.drain()

      // hub-node 与 gpu-node 自动认出新 Root、踢掉旧 MacBook、并无缝保留既有明文配置
      expect(glu.store.isRevoked(lostMbaId)).toBe(true)
      expect(res.store.isRevoked(lostMbaId)).toBe(true)
      expect(glu.store.getRole(newMbaId.deviceId)).toBe('root')
      expect(res.store.getRole(newMbaId.deviceId)).toBe('root')
      expect(glu.store.getConfigValue('agent:explorer')).toEqual({ model: 'claude-sonnet' })
      expect(res.store.getConfigValue('agent:explorer')).toEqual({ model: 'claude-sonnet' })

      // 验证新 Root 的磁盘持久化快照可无损重加载
      const reloaded = WorkspaceStore.loadFromDir({
        identity: newMbaId,
        stateDir: tempDir,
        now: () => nowMs.value,
      })
      expect(reloaded.getRole(newMbaId.deviceId)).toBe('root')
      expect(reloaded.isRevoked(lostMbaId)).toBe(true)
      expect(reloaded.getConfigValue('agent:explorer')).toEqual({ model: 'claude-sonnet' })
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('P0-8: 滚动升级中未知未来特性位在 NS4 Presence 同步与快照重加载时不破坏签名与启动', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()
    nowMs.value += 1_000
    const futureFeatures = ['mesh.v1', 'workspace.v1', 'agentConfig.v7', 'agentConfig.v99']
    const { delta } = mba.store.updateSelfPresence({
      peerPort: 8445,
      hostname: 'mba-next',
      os: 'darwin',
      arch: 'arm64',
      version: '9.9.9',
      webEnabled: true,
      features: futureFeatures,
      caps: ['fs', 'git', 'chat'],
    })
    await mba.broadcastLocalDelta(delta)
    await net.drain()

    expect(glu.store.getSnapshot().ns4[mba.store.identity.deviceId]?.data.features).toEqual(
      futureFeatures,
    )
    expect(res.store.getSnapshot().ns4[mba.store.identity.deviceId]?.data.features).toEqual(
      futureFeatures,
    )

    // 模拟回滚或重启从磁盘快照重加载含未来特性位的 NS4
    const reloaded = new WorkspaceStore({
      identity: glu.store.identity,
      snapshot: glu.store.getSnapshot(),
      now: () => nowMs.value,
    })
    expect(reloaded.getSnapshot().ns4[mba.store.identity.deviceId]?.data.features).toEqual(
      futureFeatures,
    )
  })

  it('P1-11: 时钟偏差下（快时钟旧 epoch vs 正常时钟高 epoch）反熵 KeyIndex 按 (epoch, hlc) 确定性收敛无脑裂无死循环', async () => {
    const baseMs = 1_760_000_000_000
    let rootClock = baseMs
    let fastClock = baseMs + 10_000 // 比 Root 快 10 秒（仍在 60s drift 容差内）

    const net = new SimulatedMeshNetwork()
    const rootId = generateDeviceIdentity('dev_root')
    const fastId = generateDeviceIdentity('dev_fast')
    const doomedId = generateDeviceIdentity('dev_doomed')

    const { store: rootStore } = WorkspaceStore.initRoot({
      identity: rootId,
      label: 'Root',
      webPassphrase: 'pass-v1',
      now: () => rootClock,
    })
    rootStore.approveDevice({
      deviceId: fastId.deviceId,
      signPubKey: fastId.sign.pubKey,
      boxPubKey: fastId.box.pubKey,
      role: 'member',
      label: 'Fast Trusted',
    })
    rootStore.approveDevice({
      deviceId: doomedId.deviceId,
      signPubKey: doomedId.sign.pubKey,
      boxPubKey: doomedId.box.pubKey,
      role: 'member',
      label: 'Doomed Trusted',
    })

    const initialSnap = rootStore.getSnapshot()
    const fastStore = new WorkspaceStore({
      identity: fastId,
      snapshot: initialSnap,
      now: () => fastClock,
    })

    net.register(rootStore)
    net.register(fastStore)

    // 离线期间：
    // 1. fastStore（epoch=1，快时钟 T+10s）修改 shared.cfg
    fastStore.putConfig('shared.cfg', { from: 'fast-epoch1' })

    // 2. rootStore（正常时钟 T+1s < T+10s！）吊销 doomedId 使 checkpoint 升至 epoch=2，
    //    并在 epoch=2 下更新 shared.cfg
    rootClock += 1_000
    rootStore.revokeDevice({ deviceId: doomedId.deviceId, reason: 'compromised' })
    expect(rootStore.configEpoch).toBe(2)
    rootStore.putConfig('shared.cfg', { from: 'root-epoch2' })

    // 验证确实构造出了“低 epoch 高 HLC vs 高 epoch 低 HLC”的时钟偏差条件
    expect(
      rootStore.getSnapshot().ns2['shared.cfg']!.data.hlc.pt,
    ).toBeLessThan(fastStore.getSnapshot().ns2['shared.cfg']!.data.hlc.pt)

    // 重连反熵（新 <-> 新，携带 KeyIndex epochs）：必须收敛到 epoch=2 且无死循环
    await net.handshakePair(rootId.deviceId, fastId.deviceId)
    expect(fastStore.configEpoch).toBe(2)
    expect(fastStore.getConfigValue('shared.cfg')).toEqual({ from: 'root-epoch2' })
    expect(rootStore.getConfigValue('shared.cfg')).toEqual({ from: 'root-epoch2' })
    expect(fastStore.getDigests()).toEqual(rootStore.getDigests())

    // 再次验证混合滚动升级（对端为不带 epochs 的旧节点）：通过 supersededDelta 仍能收敛且不向旧节点发 epochs
    const legacySent: WorkspaceSyncMessage[] = []
    const rootSeenFromLegacy: WorkspaceSyncMessage[] = []
    const legacyNode = new WorkspaceSyncEngine({
      store: new WorkspaceStore({
        identity: fastId,
        snapshot: initialSnap,
        now: () => fastClock,
      }),
      transport: {
        listOnlinePeers: () => [rootId.deviceId],
        send: (_peerId, msg) => {
          // 模拟旧版节点：剥离 keyIndexRes.epochs
          if (msg.type === 'sync.keyIndexRes') {
            const { epochs: _dropped, ...legacyMsg } = msg
            rootSeenFromLegacy.push(legacyMsg)
            return
          }
          rootSeenFromLegacy.push(msg)
        },
        disconnectPeer: () => {},
      },
    })
    // 在 legacyNode 写入快时钟 epoch=1 条目
    legacyNode.store.putConfig('shared.cfg', { from: 'legacy-fast-epoch1' })

    const rootCompat = new WorkspaceSyncEngine({
      store: new WorkspaceStore({
        identity: rootId,
        snapshot: rootStore.getSnapshot(),
        now: () => rootClock,
      }),
      transport: {
        listOnlinePeers: () => [fastId.deviceId],
        send: (_peerId, msg) => {
          legacySent.push(msg)
        },
        disconnectPeer: () => {},
      },
    })

    // 模拟双向投递（首轮收敛 NS1 并识别 legacy 对端，次轮反熵收敛 NS2 并通过 supersededDelta 打破脑裂）
    const pumpLegacy = async (): Promise<void> => {
      for (
        let round = 0;
        round < 20 && (legacySent.length > 0 || rootSeenFromLegacy.length > 0);
        round += 1
      ) {
        while (legacySent.length > 0) {
          const msg = legacySent.shift()!
          if (msg.type === 'sync.keyIndexRes' && msg.epochs !== undefined) continue
          await legacyNode.handleMessage(rootId.deviceId, msg)
        }
        while (rootSeenFromLegacy.length > 0) {
          const msg = rootSeenFromLegacy.shift()!
          await rootCompat.handleMessage(fastId.deviceId, msg)
        }
      }
    }
    await rootCompat.onPeerConnected(fastId.deviceId)
    await legacyNode.onPeerConnected(rootId.deviceId)
    await pumpLegacy()
    expect(legacyNode.store.configEpoch).toBe(2)

    await rootCompat.runAntiEntropyRound()
    await pumpLegacy()
    expect(legacyNode.store.getConfigValue('shared.cfg')).toEqual({ from: 'root-epoch2' })
    expect(legacyNode.store.getDigests()).toEqual(rootCompat.store.getDigests())

    // 一旦 rootCompat 记住了 legacy 对端，后续回应 keyIndexReq 时不再附加 epochs
    legacySent.length = 0
    await rootCompat.handleMessage(fastId.deviceId, {
      type: 'sync.keyIndexReq',
      workspaceId: rootCompat.store.workspaceId,
      namespace: 'ns2',
    })
    expect(legacySent).toHaveLength(1)
    expect(legacySent[0]?.type).toBe('sync.keyIndexRes')
    if (legacySent[0]?.type === 'sync.keyIndexRes') {
      expect(legacySent[0].epochs).toBeUndefined()
    }
  })

  it('13. 跨版本向后兼容：向未声明 tasks.v2 的旧版 0.39.0 节点同步时自动过滤含 tasks.v2 的 NS4，不中断 NS2 同步', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()
    const legacyFeatures = new Set(['mesh.v1', 'workspace.v1', 'tasks.v1'])
    const modernFeatures = new Set(['mesh.v1', 'workspace.v1', 'tasks.v1', 'tasks.v2'])
    net.peerFeatures.set(res.store.identity.deviceId, legacyFeatures)
    net.peerFeatures.set(glu.store.identity.deviceId, modernFeatures)

    const sentToLegacy: WorkspaceSyncMessage[] = []
    net.dropFilter = (_from, to, msg) => {
      if (to === res.store.identity.deviceId) sentToLegacy.push(structuredClone(msg))
      return false
    }

    // 新节点写入带 tasks.v2 的 NS4 presence，旧节点写入仅含旧特性的 NS4 presence
    nowMs.value += 1_000
    const { delta: mbaNs4 } = mba.store.updateSelfPresence({
      peerPort: 8445,
      hostname: 'mba-0.40',
      os: 'darwin',
      arch: 'arm64',
      version: '0.40.1',
      webEnabled: true,
      features: ['mesh.v1', 'workspace.v1', 'tasks.v1', 'tasks.v2'],
      caps: ['fs'],
    })
    await mba.broadcastLocalDelta(mbaNs4)
    const { delta: cfgDelta } = mba.store.putConfig('release.auto_update', {
      gateway: false,
      devices: { [res.store.identity.deviceId]: true },
    })
    await mba.broadcastLocalDelta(cfgDelta)
    await net.drain()

    // 反熵全量对账与显式 getEntriesReq / snapshotReq 都不向旧端发送含 tasks.v2 的 NS4
    await net.handshakePair(mba.store.identity.deviceId, res.store.identity.deviceId)
    await mba.handleMessage(res.store.identity.deviceId, {
      type: 'sync.getEntriesReq',
      workspaceId: mba.store.workspaceId,
      namespace: 'ns4',
      keys: [mba.store.identity.deviceId],
    })
    await mba.handleMessage(res.store.identity.deviceId, {
      type: 'sync.snapshotReq',
      workspaceId: mba.store.workspaceId,
    })
    await net.drain()

    for (const msg of sentToLegacy) {
      if (msg.type === 'sync.delta' || msg.type === 'sync.getEntriesRes') {
        for (const item of msg.delta.ns4 ?? []) {
          expect(item.data.features).not.toContain('tasks.v2')
        }
      } else if (msg.type === 'sync.snapshotRes') {
        for (const item of Object.values(msg.snapshot.ns4)) {
          expect(item.data.features).not.toContain('tasks.v2')
        }
      }
    }

    // 新节点 glu 正常收到带 tasks.v2 的 NS4；旧节点 res 正常收到 NS2 自动更新配置
    expect(glu.store.getSnapshot().ns4[mba.store.identity.deviceId]?.data.features).toContain('tasks.v2')
    expect(res.store.getConfigValue('release.auto_update')).toEqual({
      gateway: false,
      devices: { [res.store.identity.deviceId]: true },
    })
  })

  it('14. 安全对抗：拒绝未请求/超时的 sync.snapshotRes，并拦截旧快照吊销复活与 epoch/gcFloor/webAuth 倒退', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()

    // 拍摄历史快照（此时尚未吊销任何设备、epoch=1、gcFloor=ZERO）
    const oldSnapshotBeforeRevoke = mba.store.getSnapshot()

    // 1. 吊销 res 并写入新配置
    nowMs.value += 1_000
    const { delta: revokeResDelta } = mba.store.revokeDevice({
      deviceId: res.store.identity.deviceId,
      reason: 'compromised_worker',
    })
    const { delta: cfgDelta } = mba.store.putConfig('security.policy', { strict: true })
    await mba.broadcastLocalDelta({ ...revokeResDelta, ns2: cfgDelta.ns2 })
    await net.drain()
    expect(mba.store.isRevoked(res.store.identity.deviceId)).toBe(true)
    expect(glu.store.isRevoked(res.store.identity.deviceId)).toBe(true)

    // 对抗用例 ①：untrusted 节点 glu 未收到 snapshotReq 时主动推送旧快照给 Root -> 必须拒收且状态不变
    const mbaDigestBefore = mba.store.getDigests()
    await mba.handleMessage(glu.store.identity.deviceId, {
      type: 'sync.snapshotRes',
      workspaceId: mba.store.workspaceId,
      snapshot: oldSnapshotBeforeRevoke,
    })
    expect(
      net.rejected.some(
        r =>
          r.node === mba.store.identity.deviceId &&
          r.from === glu.store.identity.deviceId &&
          r.reasons.includes('snapshot_reset:unsolicited'),
      ),
    ).toBe(true)
    expect(mba.store.isRevoked(res.store.identity.deviceId)).toBe(true)
    expect(mba.store.getConfigValue('security.policy')).toEqual({ strict: true })
    expect(mba.store.getDigests()).toEqual(mbaDigestBefore)

    // 对抗用例 ②：pendingSnapshotReqPeers 超时清理验证
    let engineNow = nowMs.value
    const sentMsgs: WorkspaceSyncMessage[] = []
    const timeoutRejected: string[] = []
    const victimEngine = new WorkspaceSyncEngine({
      store: new WorkspaceStore({
        identity: mba.store.identity,
        snapshot: mba.store.getSnapshot(),
        now: () => engineNow,
      }),
      transport: {
        listOnlinePeers: () => [glu.store.identity.deviceId],
        send: (_peerId, msg) => {
          sentMsgs.push(msg)
        },
        disconnectPeer: () => {},
      },
      callbacks: {
        onRejected: (_from, reasons) => timeoutRejected.push(...reasons),
      },
      now: () => engineNow,
      snapshotReqTimeoutMs: 5_000,
    })
    // 通过更高 gcFloor 的 hello 触发本机发出 sync.snapshotReq
    await victimEngine.handleMessage(glu.store.identity.deviceId, {
      ...glu.buildHello(),
      gcFloorHlc: { pt: engineNow + 10_000, lc: 0, nodeId: '' },
    })
    expect(sentMsgs.some(m => m.type === 'sync.snapshotReq')).toBe(true)
    // 超过 snapshotReqTimeoutMs 后再回发 snapshotRes -> 应按未请求拒收
    engineNow += 6_000
    await victimEngine.handleMessage(glu.store.identity.deviceId, {
      type: 'sync.snapshotRes',
      workspaceId: mba.store.workspaceId,
      snapshot: mba.store.getSnapshot(),
    })
    expect(timeoutRejected).toContain('snapshot_reset:unsolicited')

    // 对抗用例 ③：在有效 snapshotReq 窗口内返回缺少已吊销设备的快照 -> 抛错拒绝且本地状态不变
    const snapBeforeResRevoke = oldSnapshotBeforeRevoke
    const gluDigestBefore = glu.store.getDigests()
    expect(() => glu.store.applySnapshotReset(snapBeforeResRevoke)).toThrow(WorkspaceStoreError)
    expect(glu.store.isRevoked(res.store.identity.deviceId)).toBe(true)
    expect(glu.store.getDigests()).toEqual(gluDigestBefore)

    // 通过同步引擎完整路径验证：发出 snapshotReq 后收到缺少吊销记录的 snapshotRes 被拒收
    const revRejected: string[] = []
    const guardedEngine = new WorkspaceSyncEngine({
      store: new WorkspaceStore({
        identity: glu.store.identity,
        snapshot: glu.store.getSnapshot(),
        now: () => engineNow,
      }),
      transport: {
        listOnlinePeers: () => [mba.store.identity.deviceId],
        send: () => {},
        disconnectPeer: () => {},
      },
      callbacks: {
        onRejected: (_from, reasons) => revRejected.push(...reasons),
      },
      now: () => engineNow,
    })
    await guardedEngine.handleMessage(mba.store.identity.deviceId, {
      ...mba.buildHello(),
      gcFloorHlc: { pt: engineNow + 10_000, lc: 0, nodeId: '' },
    })
    await guardedEngine.handleMessage(mba.store.identity.deviceId, {
      type: 'sync.snapshotRes',
      workspaceId: mba.store.workspaceId,
      snapshot: snapBeforeResRevoke,
    })
    expect(revRejected).toContain('snapshot_reset:invalid_integrity')
    expect(guardedEngine.store.isRevoked(res.store.identity.deviceId)).toBe(true)

    // 对抗用例 ④：checkpoint.epoch / webAuth / gcFloor 倒退均抛错拒绝且本地状态不变
    const snapAtEpoch1 = mba.store.getSnapshot()
    const subTrustedId = generateDeviceIdentity('dev_sub_rollback')
    mba.store.approveDevice({
      deviceId: subTrustedId.deviceId,
      signPubKey: subTrustedId.sign.pubKey,
      boxPubKey: subTrustedId.box.pubKey,
      role: 'member',
      label: 'Sub Trusted',
    })
    nowMs.value += 1_000
    const epochBefore = mba.store.configEpoch
    // 吊销成员推进 checkpoint.epoch 且推进 webAuth HLC
    mba.store.revokeDevice({ deviceId: subTrustedId.deviceId, reason: 'epoch_bump' })
    expect(mba.store.configEpoch).toBe(epochBefore + 1)

    const snapBeforeGc = mba.store.getSnapshot()
    // 同 epoch 下构造 webAuth HLC 倒退（用 snapAtEpoch1 的 webAuth 替换当前快照会导致签名仍有效但 HLC 更旧）
    const webAuthRollbackSnap = structuredClone(snapBeforeGc)
    webAuthRollbackSnap.ns1.webAuth = structuredClone(snapAtEpoch1.ns1.webAuth)
    expect(() => mba.store.applySnapshotReset(webAuthRollbackSnap)).toThrow(/webAuth rollback/i)

    // checkpoint.epoch 倒退拒绝
    expect(() => mba.store.applySnapshotReset(snapAtEpoch1)).toThrow(/checkpoint epoch rollback/i)

    // 推进 gcFloor 后，旧 gcFloor 快照被拒绝
    nowMs.value += 1_000
    mba.store.advanceGcFloor({ pt: nowMs.value - 1_000, lc: 0, nodeId: '' })
    const mbaDigestAfterGc = mba.store.getDigests()
    expect(() => mba.store.applySnapshotReset(snapBeforeGc)).toThrow(/gcFloor rollback/i)
    expect(mba.store.getDigests()).toEqual(mbaDigestAfterGc)
  })

  it('15. NS4 Presence 启动空推自愈、NS1 摘要不等不饿死、已吊销节点严格拒收与 schema/runtime 节流告警', async () => {
    const { net, nowMs, mba, glu, res } = await createBaseCluster()

    // ① 启动空推自愈 + NS1 摘要不等不饿死：
    //    glu 离线状态下更新本机自签名 NS4（0.198.5，发往 0 在线节点）；
    //    同时 mba 在 NS1 上新增一名成员导致 mba/glu 的 NS1 摘要不等，且拦截 NS1 keyIndexReq 模拟 NS1 暂未收敛。
    net.setOffline(glu.store.identity.deviceId)
    nowMs.value += 1_000
    const { delta: gluNs4Delta } = glu.store.updateSelfPresence({
      peerPort: 8445,
      hostname: 'hub-node',
      os: 'linux',
      arch: 'x64',
      version: '0.198.5',
      webEnabled: true,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs', 'git'],
    })
    await glu.broadcastLocalDelta(gluNs4Delta) // 发往 0 在线节点

    const extraId = generateDeviceIdentity('dev_extra_ns1_diff')
    mba.store.approveDevice({
      deviceId: extraId.deviceId,
      signPubKey: extraId.sign.pubKey,
      boxPubKey: extraId.box.pubKey,
      role: 'member',
      label: 'extra-node',
    })
    expect(mba.store.getDigests().ns1).not.toBe(glu.store.getDigests().ns1)

    // 阻止 NS1 反熵对账，验证 onPeerConnected 主动补推的 sync.delta({ ns4: [selfPresence] }) 仍直接经 verifyPeerPresence 收敛
    net.dropFilter = (_from, _to, msg) => msg.type === 'sync.keyIndexReq' && msg.namespace === 'ns1'
    await net.handshakePair(glu.store.identity.deviceId, mba.store.identity.deviceId)
    net.dropFilter = null
    expect(mba.store.getPeerPresence(glu.store.identity.deviceId)?.data.version).toBe('0.198.5')

    // ② 安全红线：已吊销设备 res 主动推送自签名 NS4 必须被 verifyPeerPresence 严格拒绝
    nowMs.value += 1_000
    res.store.updateSelfPresence({
      peerPort: 8445,
      hostname: 'gpu-node',
      os: 'linux',
      arch: 'x64',
      version: '0.199.0',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs'],
    })
    const revokedPresence = res.store.getPeerPresence(res.store.identity.deviceId)!
    mba.store.revokeDevice({ deviceId: res.store.identity.deviceId, reason: 'revoked_test' })
    await mba.handleMessage(glu.store.identity.deviceId, {
      type: 'sync.delta',
      workspaceId: mba.store.workspaceId,
      delta: { ns4: [revokedPresence] },
    })
    expect(mba.store.getPeerPresence(res.store.identity.deviceId)?.data.version).not.toBe('0.199.0')
    expect(
      net.rejected.some(
        r =>
          r.node === mba.store.identity.deviceId &&
          r.reasons.includes(`ns4:${res.store.identity.deviceId}:invalid_sig`),
      ),
    ).toBe(true)

    // ③ schema 校验失败上报 onRejected（不再静默丢帧）
    await mba.handleMessage(glu.store.identity.deviceId, { type: 'sync.unknown_bad_frame', broken: true })
    expect(
      net.rejected.some(
        r =>
          r.node === mba.store.identity.deviceId &&
          r.from === glu.store.identity.deviceId &&
          r.reasons.includes('sync_frame:invalid_schema'),
      ),
    ).toBe(true)

    // ④ WorkspaceRuntime 绑定 onRejected 至 KeyedLogThrottler + logger.warn（同因节流不刷屏，新因立即告警）
    const tempDir = mkdtempSync(join(tmpdir(), 'starhive-ws-reject-warn-'))
    try {
      const warns: string[] = []
      const runtime = WorkspaceRuntime.importSnapshot({
        root: tempDir,
        identity: mba.store.identity,
        snapshot: mba.store.getSnapshot(),
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: msg => warns.push(msg),
          error: () => undefined,
        },
        now: () => nowMs.value,
      })
      try {
        // 连续 3 次同类坏帧只输出 1 条节流 warn
        for (let i = 0; i < 3; i += 1) {
          await runtime.syncEngine.handleMessage(glu.store.identity.deviceId, { bad: i })
        }
        expect(warns.filter(m => m.includes('sync_frame:invalid_schema'))).toHaveLength(1)

        // 换一种拒收原因（已吊销 NS4 invalid_sig）立即透出第二条 warn
        await runtime.syncEngine.handleMessage(glu.store.identity.deviceId, {
          type: 'sync.delta',
          workspaceId: runtime.workspaceId,
          delta: { ns4: [revokedPresence] },
        })
        expect(warns.filter(m => m.includes(`ns4:${res.store.identity.deviceId}:invalid_sig`))).toHaveLength(1)
      } finally {
        runtime.close()
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
