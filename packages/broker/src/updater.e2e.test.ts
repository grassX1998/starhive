import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readTxn } from '@starhive/launcher/txn'
import {
  normalizePlatform,
  type BrokerEvtBody,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
} from '@starhive/protocol'
import { generateSigningKey, type SigningKeyInfo } from '@starhive/release'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { silentLogger } from './log.js'
import { MtlsPeerPool } from './mesh/peerPool.js'
import { createNoopPeerPoolCallbacks } from './mesh/subtaskTransport.js'
import {
  disposeTmuxServer,
  isProcessGroupAlive,
  shellQuote,
  waitFor,
} from './test-helpers.js'
import { addTrustKey } from './trust.js'
import { loadPendingUpdateReceipt } from './update-receipt.js'
import {
  DirectReleaseServer,
  buildArtifact,
  cleanupRootProcesses,
  currentRef,
  ensureUpdateBuild,
  findLingeringRootPids,
  hangingReleaseMain,
  makeRoot,
  normalReleaseMain,
  readReleases,
  reserveFreePort,
  setCurrent,
  startLauncher,
  unsafeArtifact,
  writeRelease,
  type DirectReleaseArtifact,
  type LauncherHandle,
} from './updater-test-helpers.js'
import { generateDeviceIdentity } from './workspace/crypto.js'
import { WorkspaceRuntime } from './workspace/runtime.js'

const TARGET_DEVICE_ID = 'dev-upd-target'
const CONTROLLER_DEVICE_ID = 'dev-upd-ctrl'

type TrackedEvent =
  | { op: 'update.progress'; body: BrokerEvtBody<'update.progress'> }
  | { op: 'update.failed'; body: BrokerEvtBody<'update.failed'> }
  | { op: 'exec.output'; body: BrokerEvtBody<'exec.output'> }
  | { op: 'exec.exit'; body: BrokerEvtBody<'exec.exit'> }

interface PeerController {
  readonly pool: MtlsPeerPool
  readonly events: TrackedEvent[]
  readonly refreshed: Array<{ version: string; gen: number }>
  request<K extends BrokerReqOp>(op: K, body: BrokerReqBody<K>, timeoutMs?: number): Promise<BrokerResBody<K>>
  waitForEvent<Op extends TrackedEvent['op']>(
    op: Op,
    predicate: (event: Extract<TrackedEvent, { op: Op }>) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<TrackedEvent, { op: Op }>>
  waitForVersion(version: string, minGen?: number, timeoutMs?: number): Promise<number>
  currentGen(): number
  disconnectAndReconnect(): void
  close(): void
}

function updateProgressPhases(ctrl: PeerController, updateId: string): string[] {
  return ctrl.events.flatMap(event =>
    event.op === 'update.progress' && event.body.updateId === updateId ? [event.body.phase] : [],
  )
}

function capturePane(socket: string, session: string): string {
  return execFileSync(
    'tmux',
    ['-L', socket, '-f', '/dev/null', 'capture-pane', '-p', '-t', session],
    { encoding: 'utf8' },
  )
}

function sendKeys(socket: string, session: string, text: string): void {
  execFileSync(
    'tmux',
    ['-L', socket, '-f', '/dev/null', 'send-keys', '-t', session, text, 'Enter'],
    { encoding: 'utf8' },
  )
}

let root: string | undefined
let controllerRoot: string | undefined
let tmuxSocket: string | undefined
let peerPort: number
let releaseServer: DirectReleaseServer | null
let launcher: LauncherHandle | null
let controller: PeerController | null
let signingKey: SigningKeyInfo
let privateKeyPem: string

async function teardownCase(): Promise<void> {
  controller?.close()
  controller = null
  await launcher?.stop()
  launcher = null
  if (tmuxSocket !== undefined) {
    await disposeTmuxServer(tmuxSocket)
    tmuxSocket = undefined
  }
  if (releaseServer !== null) {
    await releaseServer.stop()
    releaseServer = null
  }
  let lingering: number[] = []
  if (root !== undefined) {
    await cleanupRootProcesses(root)
    lingering = findLingeringRootPids(root)
    rmSync(root, { recursive: true, force: true })
    root = undefined
  }
  if (controllerRoot !== undefined) {
    rmSync(controllerRoot, { recursive: true, force: true })
    controllerRoot = undefined
  }
  expect(lingering).toEqual([])
}

async function setup(options: { drainMs?: number; confirmMs?: number } = {}): Promise<PeerController> {
  const handle = makeRoot()
  root = handle.root
  tmuxSocket = handle.tmuxSocket
  controllerRoot = mkdtempSync(join(tmpdir(), 'starhive-broker-update-ctrl-'))
  peerPort = await reserveFreePort()

  releaseServer = new DirectReleaseServer()
  await releaseServer.start()

  const { runtime: targetWs } = WorkspaceRuntime.initRoot({
    root,
    label: 'updater-target',
    webPassphrase: 'passphrase-strong-1234',
    deviceId: TARGET_DEVICE_ID,
    logger: silentLogger,
  })
  const ctrlIdentity = generateDeviceIdentity(CONTROLLER_DEVICE_ID)
  const { snapshot } = await targetWs.approveDevice({
    deviceId: ctrlIdentity.deviceId,
    signPubKey: ctrlIdentity.sign.pubKey,
    boxPubKey: ctrlIdentity.box.pubKey,
    role: 'member',
    label: 'updater-controller',
  })
  targetWs.close()

  const ctrlWs = WorkspaceRuntime.importSnapshot({
    root: controllerRoot,
    identity: ctrlIdentity,
    snapshot,
    logger: silentLogger,
  })
  ctrlWs.ensureTlsMaterial()

  signingKey = await generateSigningKey(join(root, 'state', 'test-signing.key'))
  privateKeyPem = readFileSync(signingKey.keyPath, 'utf8')
  await addTrustKey(root, signingKey.publicKeyPem)

  const v1Ref = writeRelease(
    root,
    'releases/1.0.0',
    normalReleaseMain({
      version: '1.0.0',
      tmuxSocket,
      peerPort,
      ...(options.drainMs !== undefined ? { drainMs: options.drainMs } : {}),
    }),
  )
  setCurrent(root, v1Ref)
  launcher = startLauncher(root, { confirmMs: options.confirmMs ?? 8_000 })

  const events: TrackedEvent[] = []
  const refreshed: Array<{ version: string; gen: number }> = []
  const callbacks = createNoopPeerPoolCallbacks()
  callbacks.onUpdateProgress = (_deviceId, body) => {
    events.push({ op: 'update.progress', body })
  }
  callbacks.onUpdateFailed = (_deviceId, body) => {
    events.push({ op: 'update.failed', body })
  }
  callbacks.onExecOutput = (_deviceId, body) => {
    events.push({ op: 'exec.output', body })
  }
  callbacks.onExecExit = (_deviceId, body) => {
    events.push({ op: 'exec.exit', body })
  }
  callbacks.onPeerInfoRefreshed = summary => {
    refreshed.push({ version: summary.version, gen: pool.currentGen(TARGET_DEVICE_ID) ?? 0 })
  }

  const pool = new MtlsPeerPool({
    selfDeviceId: CONTROLLER_DEVICE_ID,
    getTls: () => ctrlWs.tlsMaterial,
    isRevoked: id => ctrlWs.isRevoked(id),
    verifyServerCert: (expectedDeviceId, cert) =>
      ctrlWs.verifyPeerCert(cert, expectedDeviceId) !== undefined,
    resolveEndpoint: () => ({ host: '127.0.0.1', port: peerPort }),
    reconnectMinMs: 80,
    reconnectMaxMs: 250,
    peerInfoRetryDelaysMs: [100, 200, 400],
    callbacks,
    logger: silentLogger,
  })
  pool.syncDirectory(ctrlWs.toPeerDirectoryDocument())
  pool.setActive(true)

  const ctrl: PeerController = {
    pool,
    events,
    refreshed,
    request: (op, body, timeoutMs = 10_000) => pool.request(TARGET_DEVICE_ID, op, body, timeoutMs),
    waitForEvent: (op, predicate, timeoutMs = 12_000) =>
      waitFor(
        () =>
          events.find(
            (event): event is Extract<TrackedEvent, { op: typeof op }> =>
              event.op === op && predicate(event as Extract<TrackedEvent, { op: typeof op }>),
          ),
        timeoutMs,
        `peer event ${op}`,
      ),
    waitForVersion: (version, minGen = 0, timeoutMs = 25_000) =>
      waitFor(
        () => {
          const hit = refreshed.find(item => item.version === version && item.gen > minGen)
          return hit !== undefined && pool.isOnline(TARGET_DEVICE_ID) ? hit.gen : undefined
        },
        timeoutMs,
        `peer version ${version} (gen > ${minGen})`,
      ),
    currentGen: () => pool.currentGen(TARGET_DEVICE_ID) ?? 0,
    disconnectAndReconnect: () => {
      pool.disconnectPeer(TARGET_DEVICE_ID)
      pool.nudgeReconnect()
    },
    close: () => {
      pool.close()
      ctrlWs.close()
    },
  }
  controller = ctrl

  await ctrl.waitForVersion('1.0.0', 0, 15_000)
  return ctrl
}

function installV2(artifact: DirectReleaseArtifact): void {
  // 只登记制品；releases/2.0.0 必须由 updater 校验后解压产生。
  releaseServer!.setArtifact('2.0.0', artifact)
}

async function buildV2(version = '2.0.0', mainSource?: string): Promise<DirectReleaseArtifact> {
  return buildArtifact({
    version,
    mainSource: mainSource ?? normalReleaseMain({ version, tmuxSocket: tmuxSocket!, peerPort }),
    privateKeyPem,
  })
}

function sendDirectUpdate(ctrl: PeerController, updateId: string, version = '2.0.0'): Promise<unknown> {
  return ctrl.request('broker.directUpdate', {
    updateId,
    version,
    ...releaseServer!.urlsFor(version),
  })
}

beforeAll(() => {
  ensureUpdateBuild()
}, 180_000)

beforeEach(() => {
  launcher = null
  releaseServer = null
  controller = null
  root = undefined
  controllerRoot = undefined
  tmuxSocket = undefined
})

afterEach(async () => {
  await teardownCase()
})

afterAll(() => {
  // 每个用例独立 root/socket；没有共享资源需要额外清理。
})

describe('broker updater (real launcher + real Zero-Hub broker + Direct Release)', () => {
  it(
    'v1→v2：progress 序列、exit75、v2 对账 committed、tmux 会话与 pid 不变',
    async () => {
      const ctrl = await setup()
      const v1Gen = ctrl.currentGen()

      const created = await ctrl.request('session.create', {
        kind: 'shell',
        cwd: root!,
        name: 'keep',
      })
      const sessionPid = created.session.pid
      expect(sessionPid).toBeGreaterThan(0)

      const marker = `MARKER-${Date.now()}`
      sendKeys(tmuxSocket!, 'keep', `echo ${marker}`)
      await waitFor(() => capturePane(tmuxSocket!, 'keep').includes(marker), 3_000, 'shell marker')

      installV2(await buildV2())

      const updateId = 'upd-normal-1'
      await sendDirectUpdate(ctrl, updateId)
      const switching = await ctrl.waitForEvent(
        'update.progress',
        event => event.body.phase === 'switching',
        12_000,
      )
      expect(switching.body.updateId).toBe(updateId)

      await ctrl.waitForVersion('2.0.0', v1Gen)
      const phases = updateProgressPhases(ctrl, updateId)
      expect(phases).toEqual(['downloading', 'verifying', 'draining', 'switching'])

      // Direct Release 顺序拉取 manifest → sig → tgz。
      expect(releaseServer!.requests.map(r => r.path)).toEqual([
        '/releases/2.0.0/manifest.json',
        '/releases/2.0.0/manifest.sig',
        '/releases/2.0.0/broker.tgz',
      ])

      const sessions = await ctrl.request('session.list', {})
      const kept = sessions.sessions.find(session => session.name === 'keep')
      expect(kept?.pid).toBe(sessionPid)
      expect(capturePane(tmuxSocket!, 'keep')).toContain(marker)

      await waitFor(() => readTxn(root!)?.phase === 'committed', 5_000, 'txn committed')
      expect(currentRef(root!)).toBe('releases/2.0.0')
      expect(loadPendingUpdateReceipt(root!)?.receipt).toEqual({
        updateId,
        phase: 'committed',
        result: 'succeeded',
      })
    },
    40_000,
  )

  it(
    'drain：等待进行中 exec 结束，期间新 exec 返回 BROKER_UPDATING',
    async () => {
      const ctrl = await setup({ drainMs: 5_000 })
      const v1Gen = ctrl.currentGen()
      installV2(await buildV2())

      await ctrl.request('exec.start', { execId: 'work', cmd: 'sleep 1.2' })
      const updateId = 'upd-drain-wait'
      await sendDirectUpdate(ctrl, updateId)

      await ctrl.waitForEvent('update.progress', event => event.body.phase === 'draining', 12_000)

      await expect(
        ctrl.request('exec.start', { execId: 'blocked', cmd: 'echo nope' }),
      ).rejects.toMatchObject({ code: 'BROKER_UPDATING' })

      const exit = await ctrl.waitForEvent('exec.exit', event => event.body.execId === 'work', 12_000)
      expect(exit.body.reason).toBe('exited')

      await ctrl.waitForEvent('update.progress', event => event.body.phase === 'switching', 12_000)
      await ctrl.waitForVersion('2.0.0', v1Gen)
      await waitFor(() => readTxn(root!)?.phase === 'committed', 5_000, 'txn committed')

      const exitIndex = ctrl.events.findIndex(
        event => event.op === 'exec.exit' && event.body.execId === 'work',
      )
      const switchIndex = ctrl.events.findIndex(
        event =>
          event.op === 'update.progress' &&
          event.body.phase === 'switching' &&
          event.body.updateId === updateId,
      )
      expect(exitIndex).toBeGreaterThanOrEqual(0)
      expect(switchIndex).toBeGreaterThan(exitIndex)
    },
    40_000,
  )

  it(
    'drain 超时：进行中 exec 被杀后才切换',
    async () => {
      const ctrl = await setup({ drainMs: 200 })
      const v1Gen = ctrl.currentGen()
      installV2(await buildV2())

      const pgidFile = join(root!, 'exec.pgid')
      await ctrl.request('exec.start', {
        execId: 'long',
        cmd: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30`,
      })
      const pgid = await waitFor(
        () => {
          try {
            const value = Number.parseInt(readFileSync(pgidFile, 'utf8').trim(), 10)
            return Number.isSafeInteger(value) && value > 0 ? value : undefined
          } catch {
            return undefined
          }
        },
        3_000,
        'exec pgid',
      )

      const startedAt = Date.now()
      await sendDirectUpdate(ctrl, 'upd-drain-timeout')
      const exit = await ctrl.waitForEvent('exec.exit', event => event.body.execId === 'long', 12_000)
      expect(exit.body.reason).toBe('killed')
      await waitFor(() => !isProcessGroupAlive(pgid), 3_000, 'killed exec group gone')

      await ctrl.waitForEvent('update.progress', event => event.body.phase === 'switching', 15_000)
      // exec sleep 30 应因 200ms drain 超时被杀后迅速切换，而非等到 30s 结束；放宽上限以抗 CI 2 核抖动。
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      await ctrl.waitForVersion('2.0.0', v1Gen)
      await waitFor(() => readTxn(root!)?.phase === 'committed', 5_000, 'txn committed')
    },
    60_000,
  )

  it(
    'drain 中断线：exec 立即被杀，升级继续完成，v2 上线并 committed',
    async () => {
      const ctrl = await setup({ drainMs: 10_000 })
      const v1Gen = ctrl.currentGen()
      installV2(await buildV2())

      const pgidFile = join(root!, 'exec.pgid')
      await ctrl.request('exec.start', {
        execId: 'disconnect',
        cmd: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30`,
      })
      const pgid = await waitFor(
        () => {
          try {
            const value = Number.parseInt(readFileSync(pgidFile, 'utf8').trim(), 10)
            return Number.isSafeInteger(value) && value > 0 ? value : undefined
          } catch {
            return undefined
          }
        },
        3_000,
        'exec pgid',
      )

      await sendDirectUpdate(ctrl, 'upd-disconnect')
      await ctrl.waitForEvent('update.progress', event => event.body.phase === 'draining', 12_000)

      ctrl.disconnectAndReconnect()
      await waitFor(() => !isProcessGroupAlive(pgid), 3_000, 'exec killed on disconnect')

      await ctrl.waitForVersion('2.0.0', v1Gen, 25_000)
      await waitFor(() => readTxn(root!)?.phase === 'committed', 5_000, 'txn committed')
      expect(loadPendingUpdateReceipt(root!)?.receipt?.updateId).toBe('upd-disconnect')
    },
    40_000,
  )

  it(
    '幂等/并发：同 updateId 重复 ack，不同 updateId 返回 CONFLICT',
    async () => {
      const ctrl = await setup({ drainMs: 5_000 })
      const v1Gen = ctrl.currentGen()
      installV2(await buildV2())

      await ctrl.request('exec.start', { execId: 'hold', cmd: 'sleep 1.5' })
      await sendDirectUpdate(ctrl, 'upd-idem')
      await ctrl.waitForEvent('update.progress', event => event.body.phase === 'draining', 12_000)

      await expect(sendDirectUpdate(ctrl, 'upd-idem')).resolves.toEqual({})
      await expect(sendDirectUpdate(ctrl, 'upd-other')).rejects.toMatchObject({ code: 'CONFLICT' })

      await ctrl.waitForVersion('2.0.0', v1Gen)
      await waitFor(() => readTxn(root!)?.phase === 'committed', 5_000, 'txn committed')
    },
    40_000,
  )

  it(
    '失败：签名错/摘要不符/含 ../x 的制品都被拒，releases 无残留、current 未变、broker 继续服务',
    async () => {
      const localPlatform = normalizePlatform(process.platform, process.arch) ?? 'linux-x64'
      const wrongPlatform = localPlatform === 'darwin-arm64' ? 'linux-x64' : 'darwin-arm64'
      const cases: Array<{
        name: string
        detail: RegExp
        artifact: () => DirectReleaseArtifact | Promise<DirectReleaseArtifact>
      }> = [
        {
          name: 'bad signature',
          detail: /BAD_SIGNATURE/,
          artifact: async () => {
            const other = await generateSigningKey(join(root!, 'state', 'other-signing.key'))
            const otherPem = readFileSync(other.keyPath, 'utf8')
            return buildArtifact({
              version: '2.0.0',
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket: tmuxSocket!, peerPort }),
              privateKeyPem: otherPem,
            })
          },
        },
        {
          name: 'sha mismatch',
          detail: /DIGEST_MISMATCH/,
          artifact: () =>
            buildArtifact({
              version: '2.0.0',
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket: tmuxSocket!, peerPort }),
              privateKeyPem,
              manifestSha256: '0'.repeat(64),
            }),
        },
        {
          name: 'path traversal',
          detail: /UNSAFE_ENTRY/,
          artifact: async () => unsafeArtifact('2.0.0', privateKeyPem, '../x'),
        },
        {
          name: 'platform mismatch',
          detail: new RegExp(`platform ${wrongPlatform} does not match local platform`),
          artifact: () =>
            buildArtifact({
              version: '2.0.0',
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket: tmuxSocket!, peerPort }),
              privateKeyPem,
              platform: wrongPlatform,
            }),
        },
        {
          name: 'kind mismatch',
          detail: /is not a broker artifact/,
          artifact: () =>
            buildArtifact({
              version: '2.0.0',
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket: tmuxSocket!, peerPort }),
              privateKeyPem,
              name: '@starhive/gateway',
            }),
        },
      ]

      for (const testCase of cases) {
        const ctrl = await setup()
        installV2(await testCase.artifact())

        const updateId = `upd-fail-${testCase.name.replace(/\s+/g, '-')}`
        await sendDirectUpdate(ctrl, updateId)
        const failed = await ctrl.waitForEvent(
          'update.failed',
          event => event.body.updateId === updateId,
          12_000,
        )
        expect(failed.body.phase).toBe('verifying')
        expect(failed.body.detail).toMatch(testCase.detail)

        expect(readReleases(root!)).toEqual(['1.0.0'])
        expect(currentRef(root!)).toBe('releases/1.0.0')
        expect(readTxn(root!)).toBeNull()

        // 失败后恢复服务：新 exec 正常执行。
        await ctrl.request('exec.start', { execId: 'alive', cmd: 'echo still-alive' })
        await ctrl.waitForEvent(
          'exec.output',
          event => event.body.execId === 'alive' && event.body.data.includes('still-alive'),
          5_000,
        )

        await teardownCase()
      }
    },
    60_000,
  )

  it(
    '回滚：v2 启动后未上报 ready，launcher 超时回滚，v1 重新上线且对账 rolled_back',
    async () => {
      const ctrl = await setup({ confirmMs: 1_500 })
      const v1Gen = ctrl.currentGen()

      installV2(await buildV2('2.0.0', hangingReleaseMain()))
      const updateId = 'upd-rollback'
      await sendDirectUpdate(ctrl, updateId)
      await ctrl.waitForEvent('update.progress', event => event.body.phase === 'switching', 12_000)

      await waitFor(
        () => readTxn(root!)?.phase === 'rolled_back',
        12_000,
        'launcher wrote rolled_back',
      )
      expect(currentRef(root!)).toBe('releases/1.0.0')
      expect(loadPendingUpdateReceipt(root!)?.receipt).toEqual({
        updateId,
        phase: 'rolled_back',
        result: 'rolled_back',
      })

      await ctrl.waitForVersion('1.0.0', v1Gen, 15_000)
      await expect(ctrl.request('session.list', {})).resolves.toMatchObject({ sessions: [] })
    },
    60_000,
  )
})
