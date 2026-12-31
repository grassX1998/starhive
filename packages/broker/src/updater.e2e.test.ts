import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { readTxn } from '@starhive/launcher/txn'
import { normalizePlatform } from '@starhive/protocol'
import {
  generateSigningKey,
  type SigningKeyInfo,
} from '@starhive/release'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { enrollDevice } from './enroll.js'
import { FakeConnection, FakeGateway, type FakeArtifact } from './fake-gateway.js'
import {
  disposeTmuxServer,
  isProcessGroupAlive,
  shellQuote,
  waitFor,
} from './test-helpers.js'
import { addTrustKey } from './trust.js'
import {
  buildArtifact,
  cleanupRootProcesses,
  currentRef,
  ensureUpdateBuild,
  findLingeringRootPids,
  makeRoot,
  normalReleaseMain,
  readReleases,
  setCurrent,
  startLauncher,
  unsafeArtifact,
  writeRelease,
  type LauncherHandle,
} from './updater-test-helpers.js'

interface ProgressBody {
  updateId: string
  phase: string
  detail?: string
}

interface FailedBody extends ProgressBody {}

function updateProgressPhases(connection: FakeConnection, updateId: string): string[] {
  return connection.events.flatMap(event =>
    event.op === 'update.progress' && (event.body as ProgressBody).updateId === updateId
      ? [(event.body as ProgressBody).phase]
      : [],
  )
}

function waitForHello(
  gateway: FakeGateway,
  predicate: (hello: { version: string; update?: { updateId: string; phase: string; result: string } }) => boolean,
  label: string,
  timeoutMs = 25_000,
): Promise<FakeConnection> {
  return waitFor(
    () => gateway.connections.find(connection => connection.helloBodies.some(hello => predicate(hello))),
    timeoutMs,
    label,
  )
}

function waitForReceipt(
  gateway: FakeGateway,
  version: string,
  result: string,
  timeoutMs = 25_000,
): Promise<FakeConnection> {
  return waitForHello(
    gateway,
    hello => hello.version === version && hello.update?.result === result,
    `hello ${version} with update.result=${result}`,
    timeoutMs,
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

let root: string
let tmuxSocket: string
let gateway: FakeGateway
let launcher: LauncherHandle | null
let signingKey: SigningKeyInfo
let privateKeyPem: string
let v1Ref: string
let drainMsForV1: number | undefined

async function setup(options: { drainMs?: number; confirmMs?: number } = {}): Promise<FakeConnection> {
  const handle = makeRoot()
  root = handle.root
  tmuxSocket = handle.tmuxSocket
  drainMsForV1 = options.drainMs
  gateway = new FakeGateway()
  await gateway.start()
  await enrollDevice({ gatewayUrl: gateway.url, token: gateway.token, root })

  signingKey = await generateSigningKey(join(root, 'state', 'test-signing.key'))
  privateKeyPem = readFileSync(signingKey.keyPath, 'utf8')
  await addTrustKey(root, signingKey.publicKeyPem)

  v1Ref = writeRelease(
    root,
    'releases/1.0.0',
    normalReleaseMain({ version: '1.0.0', tmuxSocket, ...(drainMsForV1 !== undefined ? { drainMs: drainMsForV1 } : {}) }),
  )
  setCurrent(root, v1Ref)
  launcher = startLauncher(root, { confirmMs: options.confirmMs ?? 8_000 })

  const connection = await gateway.waitForConnection(0, 15_000)
  const hello = await connection.waitForHello(15_000)
  expect(hello.version).toBe('1.0.0')
  expect(hello.update).toBeUndefined()
  return connection
}

function installV2(artifact: FakeArtifact): void {
  // 只登记制品；releases/2.0.0 必须由 updater 校验后解压产生。
  gateway.setArtifact('2.0.0', artifact)
}

async function buildV2(version = '2.0.0'): Promise<FakeArtifact> {
  return buildArtifact({
    version,
    mainSource: normalReleaseMain({ version, tmuxSocket }),
    privateKeyPem,
  })
}

function sendUpdate(connection: FakeConnection, updateId: string, version = '2.0.0'): Promise<unknown> {
  return connection.request('broker.update', { updateId, version })
}

beforeAll(() => {
  ensureUpdateBuild()
}, 180_000)

beforeEach(() => {
  launcher = null
})

afterEach(async () => {
  await launcher?.stop()
  launcher = null
  if (tmuxSocket !== undefined) await disposeTmuxServer(tmuxSocket)
  if (gateway !== undefined) await gateway.stop()
  let lingering: number[] = []
  if (root !== undefined) {
    await cleanupRootProcesses(root)
    lingering = findLingeringRootPids(root)
    rmSync(root, { recursive: true, force: true })
  }
  expect(lingering).toEqual([])
})

afterAll(() => {
  // 每个用例独立 root/socket；没有共享资源需要额外清理。
})

describe('broker updater (real launcher + real broker processes)', () => {
  it(
    'v1→v2：progress 序列、exit75、v2 对账 succeeded、tmux 会话与 pid 不变',
    async () => {
      const connection = await setup()

      const created = await connection.request('session.create', {
        kind: 'shell',
        cwd: root,
        name: 'keep',
      })
      const sessionPid = created.session.pid
      expect(sessionPid).toBeGreaterThan(0)

      const marker = `MARKER-${Date.now()}`
      sendKeys(tmuxSocket, 'keep', `echo ${marker}`)
      await waitFor(() => capturePane(tmuxSocket, 'keep').includes(marker), 3_000, 'shell marker')

      installV2(await buildV2())

      const updateId = 'upd-normal-1'
      await sendUpdate(connection, updateId)
      const switching = await connection.waitForEvent(
        'update.progress',
        event => (event.body as ProgressBody).phase === 'switching',
        12_000,
      )
      expect((switching.body as ProgressBody).updateId).toBe(updateId)

      const v2Connection = await waitForReceipt(gateway, '2.0.0', 'succeeded')
      const phases = updateProgressPhases(connection, updateId)
      expect(phases).toEqual(['downloading', 'verifying', 'draining', 'switching'])

      const receipt = v2Connection.helloBodies.find(hello => hello.version === '2.0.0')?.update
      expect(receipt?.updateId).toBe(updateId)
      expect(receipt?.result).toBe('succeeded')

      // 先取 manifest 定版本；三个下载都带本机平台。
      const localPlatform = normalizePlatform(process.platform, process.arch)
      expect(localPlatform).toBeDefined()
      expect(gateway.artifactRequests[0]?.path).toMatch(/\/manifest$/)
      expect(gateway.artifactRequests.every(request => request.platform === localPlatform)).toBe(
        true,
      )
      expect(gateway.artifactRequests.every(request => request.authorized)).toBe(true)

      const sessions = await v2Connection.request('session.list', {})
      const kept = sessions.sessions.find(session => session.name === 'keep')
      expect(kept?.pid).toBe(sessionPid)
      expect(capturePane(tmuxSocket, 'keep')).toContain(marker)

      await waitFor(() => readTxn(root)?.phase === 'committed', 5_000, 'txn committed')
      expect(currentRef(root)).toBe('releases/2.0.0')
    },
    40_000,
  )

  it(
    'drain：等待进行中 exec 结束，期间新 exec 返回 BROKER_UPDATING',
    async () => {
      const connection = await setup({ drainMs: 5_000 })
      installV2(await buildV2())

      await connection.request('exec.start', { execId: 'work', cmd: 'sleep 1.2' })
      const updateId = 'upd-drain-wait'
      await sendUpdate(connection, updateId)

      await connection.waitForEvent(
        'update.progress',
        event => (event.body as ProgressBody).phase === 'draining',
        12_000,
      )

      await expect(
        connection.request('exec.start', { execId: 'blocked', cmd: 'echo nope' }),
      ).rejects.toThrow(/BROKER_UPDATING/)

      const exit = await connection.waitForEvent(
        'exec.exit',
        event => (event.body as { execId: string }).execId === 'work',
        12_000,
      )
      expect((exit.body as { reason: string }).reason).toBe('exited')

      await connection.waitForEvent(
        'update.progress',
        event => (event.body as ProgressBody).phase === 'switching',
        12_000,
      )
      await waitForReceipt(gateway, '2.0.0', 'succeeded')

      const events = connection.events
      const exitIndex = events.findIndex(
        event => event.op === 'exec.exit' && (event.body as { execId: string }).execId === 'work',
      )
      const switchIndex = events.findIndex(
        event =>
          event.op === 'update.progress' &&
          (event.body as ProgressBody).phase === 'switching' &&
          (event.body as ProgressBody).updateId === updateId,
      )
      expect(exitIndex).toBeGreaterThanOrEqual(0)
      expect(switchIndex).toBeGreaterThan(exitIndex)
    },
    40_000,
  )

  it(
    'drain 超时：进行中 exec 被杀后才切换',
    async () => {
      const connection = await setup({ drainMs: 200 })
      installV2(await buildV2())

      const pgidFile = join(root, 'exec.pgid')
      await connection.request('exec.start', {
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
      await sendUpdate(connection, 'upd-drain-timeout')
      const exit = await connection.waitForEvent(
        'exec.exit',
        event => (event.body as { execId: string }).execId === 'long',
        12_000,
      )
      expect((exit.body as { reason: string }).reason).toBe('killed')
      await waitFor(() => !isProcessGroupAlive(pgid), 3_000, 'killed exec group gone')

      await connection.waitForEvent(
        'update.progress',
        event => (event.body as ProgressBody).phase === 'switching',
        15_000,
      )
      // exec sleep 30 应因 200ms drain 超时被杀后迅速切换，而非等到 30s 结束；放宽上限以抗 CI 2 核抖动。
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      await waitForReceipt(gateway, '2.0.0', 'succeeded')
    },
    60_000,
  )

  it(
    'drain 中断线：exec 立即被杀，升级继续完成，v2 hello 对账 succeeded',
    async () => {
      const connection = await setup({ drainMs: 10_000 })
      installV2(await buildV2())

      const pgidFile = join(root, 'exec.pgid')
      await connection.request('exec.start', {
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

      await sendUpdate(connection, 'upd-disconnect')
      await connection.waitForEvent(
        'update.progress',
        event => (event.body as ProgressBody).phase === 'draining',
        12_000,
      )

      connection.terminate()
      await waitFor(() => !isProcessGroupAlive(pgid), 3_000, 'exec killed on disconnect')

      const v2Connection = await waitForReceipt(gateway, '2.0.0', 'succeeded', 25_000)
      expect(v2Connection.helloBodies.find(hello => hello.version === '2.0.0')?.update?.updateId).toBe(
        'upd-disconnect',
      )
    },
    40_000,
  )

  it(
    '幂等/并发：同 updateId 重复 ack，不同 updateId 返回 CONFLICT',
    async () => {
      const connection = await setup({ drainMs: 5_000 })
      installV2(await buildV2())

      await connection.request('exec.start', { execId: 'hold', cmd: 'sleep 1.5' })
      await sendUpdate(connection, 'upd-idem')
      await connection.waitForEvent(
        'update.progress',
        event => (event.body as ProgressBody).phase === 'draining',
        12_000,
      )

      await expect(sendUpdate(connection, 'upd-idem')).resolves.toEqual({})
      await expect(sendUpdate(connection, 'upd-other')).rejects.toThrow(/CONFLICT/)

      await waitForReceipt(gateway, '2.0.0', 'succeeded')
    },
    40_000,
  )

  it(
    '失败：签名错/摘要不符/含 ../x 的制品都被拒，releases 无残留、current 未变、broker 继续服务',
    async () => {
      const cases: Array<{
        name: string
        detail: RegExp
        artifact: () => FakeArtifact | Promise<FakeArtifact>
      }> = [
        {
          name: 'bad signature',
          detail: /BAD_SIGNATURE/,
          artifact: async () => {
            const other = await generateSigningKey(join(root, 'state', 'other-signing.key'))
            const otherPem = readFileSync(other.keyPath, 'utf8')
            return buildArtifact({
              version: '2.0.0',
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket }),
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
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket }),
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
          detail: /platform darwin-arm64 does not match local platform/,
          artifact: () =>
            buildArtifact({
              version: '2.0.0',
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket }),
              privateKeyPem,
              platform: 'darwin-arm64',
            }),
        },
        {
          name: 'kind mismatch',
          detail: /is not a broker artifact/,
          artifact: () =>
            buildArtifact({
              version: '2.0.0',
              mainSource: normalReleaseMain({ version: '2.0.0', tmuxSocket }),
              privateKeyPem,
              name: '@starhive/gateway',
            }),
        },
      ]

      for (const testCase of cases) {
        const connection = await setup()
        installV2(await testCase.artifact())

        const updateId = `upd-fail-${testCase.name.replace(/\s+/g, '-')}`
        await sendUpdate(connection, updateId)
        const failed = await connection.waitForEvent(
          'update.failed',
          event => (event.body as FailedBody).updateId === updateId,
          12_000,
        )
        const body = failed.body as FailedBody
        expect(body.phase).toBe('verifying')
        expect(body.detail).toMatch(testCase.detail)

        expect(readReleases(root)).toEqual(['1.0.0'])
        expect(currentRef(root)).toBe('releases/1.0.0')
        expect(readTxn(root)).toBeNull()

        // 失败后恢复服务：新 exec 正常执行。
        await connection.request('exec.start', { execId: 'alive', cmd: 'echo still-alive' })
        await connection.waitForEvent(
          'exec.output',
          event =>
            (event.body as { execId: string }).execId === 'alive' &&
            (event.body as { data: string }).data.includes('still-alive'),
          5_000,
        )

        await launcher?.stop()
        launcher = null
        await disposeTmuxServer(tmuxSocket)
        await gateway.stop()
        await cleanupRootProcesses(root)
        expect(findLingeringRootPids(root)).toEqual([])
        rmSync(root, { recursive: true, force: true })
      }
    },
    60_000,
  )

  it(
    '回滚：v2 收到 PROTOCOL_UNSUPPORTED 不 ready，launcher 回滚，v1 hello 对账 rolled_back',
    async () => {
      const connection = await setup()
      gateway.helloHandler = (hello, attempt) =>
        hello.version === '2.0.0'
          ? { ok: false, error: { code: 'PROTOCOL_UNSUPPORTED', message: 'protocol out of range' } }
          : { ok: true, response: { connGen: attempt, config: gateway.helloConfig } }

      installV2(await buildV2())
      const updateId = 'upd-rollback'
      await sendUpdate(connection, updateId)

      const v2Connection = await waitForHello(
        gateway,
        hello => hello.version === '2.0.0',
        '2.0.0 hello attempt',
      )
      expect(v2Connection.helloBodies[0]?.version).toBe('2.0.0')

      const rolledBack = await waitForReceipt(gateway, '1.0.0', 'rolled_back', 25_000)
      const receipt = rolledBack.helloBodies.find(hello => hello.update?.result === 'rolled_back')
        ?.update
      expect(receipt).toEqual({ updateId, phase: 'rolled_back', result: 'rolled_back' })

      await waitFor(
        () => readTxn(root)?.phase === 'rolled_back',
        5_000,
        'launcher wrote rolled_back',
      )
      expect(currentRef(root)).toBe('releases/1.0.0')
    },
    60_000,
  )
})
