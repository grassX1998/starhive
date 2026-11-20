import './ensure-build.js'

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildGatewayV1,
  deriveArtifactVersion,
  freePort,
  materializeRelease,
  prepareLauncherRoot,
  queryDb,
  readCurrentTarget,
  startLauncher,
  uploadArtifact,
  waitHttp,
  waitUpdateStatus,
  writeTrust,
  type BundleBuild,
  type LauncherHandle,
  type TestArtifact,
} from './release-test-utils.js'
import {
  ADMIN_TOKEN,
  api,
  enrollDevice,
  loginCookie,
  waitFor,
  type DeviceCredentials,
  type TestGateway,
} from './test-utils.js'

let baseDir: string
let built: BundleBuild

beforeAll(async () => {
  baseDir = mkdtempSync(join(tmpdir(), 'starhive-gw-selfup-'))
  built = await buildGatewayV1(baseDir)
}, 180000)

afterAll(() => {
  rmSync(baseDir, { recursive: true, force: true })
})

interface RunningGateway {
  root: string
  url: string
  port: number
  launcher: LauncherHandle
  gatewayLike: TestGateway['gateway']
  fakeTest: TestGateway
  cookie: string
  device: DeviceCredentials
  schemaVersion: number
}

async function startV1(): Promise<RunningGateway> {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gw-selfup-run-'))
  await materializeRelease(root, built.artifact)
  prepareLauncherRoot(root, built.artifact.version)
  writeTrust(root, built.publicKeyPem, built.signing.fingerprint)
  const port = await freePort()
  const launcher = startLauncher(root, port, { STARHIVE_ADMIN_TOKEN: ADMIN_TOKEN })
  const url = `http://127.0.0.1:${port}`
  try {
    await waitHttp(url)
    const gatewayLike = { url } as unknown as TestGateway['gateway']
    const fakeTest = { root, gateway: gatewayLike, cleanup: async () => {} } satisfies TestGateway
    const cookie = await loginCookie(gatewayLike)
    const device = await enrollDevice(gatewayLike, cookie)
    const schemaVersion = queryDb<{ version: number }>(
      join(root, 'state', 'gateway.db'),
      'SELECT version FROM schema_version ORDER BY version DESC LIMIT 1',
    )[0]?.version
    if (schemaVersion === undefined) throw new Error('v1 schema_version is missing')
    return {
      root,
      url,
      port,
      launcher,
      gatewayLike,
      fakeTest,
      cookie,
      device,
      schemaVersion,
    }
  } catch (error) {
    await launcher.stop()
    const logs = launcher.logs.join('')
    rmSync(root, { recursive: true, force: true })
    throw new Error(`${(error as Error).message}\nlauncher logs:\n${logs}`)
  }
}

async function triggerUpdate(
  running: RunningGateway,
  target: string,
  version: string,
): Promise<string> {
  const response = await api(running.gatewayLike, '/api/updates', {
    method: 'POST',
    cookie: running.cookie,
    body: { target, version },
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { update: { updateId: string } }
  return body.update.updateId
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function childPid(root: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'state', 'launcher-child.json'), 'utf8')) as {
      pid?: unknown
    }
    return typeof parsed.pid === 'number' ? parsed.pid : undefined
  } catch {
    return undefined
  }
}

async function stopChildAndLauncher(running: RunningGateway): Promise<void> {
  const pid = await childPid(running.root)
  await running.launcher.stop()
  if (pid !== undefined) {
    await waitFor(() => (isPidAlive(pid) ? undefined : true), {
      timeoutMs: 5000,
      intervalMs: 50,
      label: `child ${pid} exited`,
    })
  }
}

async function finish(running: RunningGateway): Promise<void> {
  await stopChildAndLauncher(running)
  rmSync(running.root, { recursive: true, force: true })
}

describe('gateway self-upgrade under the real launcher', () => {
  it('switches v1 -> v2, keeps DB rows, and records succeeded', async () => {
    const running = await startV1()
    let v2: TestArtifact | undefined
    try {
      v2 = await deriveArtifactVersion(built.artifact, built.signing, `${built.artifact.version}-v2`)
      expect((await uploadArtifact(running.fakeTest, running.cookie, v2)).status).toBe(200)

      const updateId = await triggerUpdate(running, 'gateway', v2.version)
      const update = await waitUpdateStatus(
        running.url,
        running.cookie,
        updateId,
        ['succeeded'],
        30000,
      )
      expect(update).toMatchObject({
        target: 'gateway',
        from: built.artifact.version,
        to: v2.version,
        status: 'succeeded',
      })

      // v2 进程已在同一端口 ready，DB 中的设备行仍在。
      const devices = await api(running.gatewayLike, '/api/devices', { cookie: running.cookie })
      expect(devices.status).toBe(200)
      const list = (await devices.json()) as { devices: Array<{ deviceId: string }> }
      expect(list.devices.map(item => item.deviceId)).toContain(running.device.deviceId)

      expect(readCurrentTarget(running.root)).toBe(`releases/${v2.version}`)
      expect(existsSync(join(running.root, 'state', `db.pre-${updateId}.sqlite`))).toBe(true)
      expect(existsSync(join(running.root, 'state', `db.selfcheck-${updateId}.sqlite`))).toBe(false)
      const txn = JSON.parse(
        readFileSync(join(running.root, 'state', 'update-txn.json'), 'utf8'),
      ) as { phase: string; txnId: string }
      expect(txn).toMatchObject({ phase: 'committed', txnId: updateId })

      await stopChildAndLauncher(running)
      const rows = queryDb<{ id: string }>(
        join(running.root, 'state', 'gateway.db'),
        'SELECT id FROM devices',
      )
      expect(rows.map(row => row.id)).toContain(running.device.deviceId)
    } finally {
      await finish(running)
    }
  }, 120000)

  it('rolls back a v2 that selfchecks but never gets ready, restoring the DB snapshot', async () => {
    const running = await startV1()
    try {
      const badMain = `import { DatabaseSync } from 'node:sqlite'
const args = process.argv.slice(2)
if (args.includes('--selfcheck')) process.exit(0)
const db = new DatabaseSync(process.env.STARHIVE_ROOT + '/state/gateway.db')
db.exec('PRAGMA journal_mode = WAL')
db.exec('CREATE TABLE IF NOT EXISTS v2_only (id INTEGER)')
db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(99)
db.close()
process.exit(1)
`
      const bad = await deriveArtifactVersion(built.artifact, built.signing, `${built.artifact.version}-bad`)
      // deriveArtifactVersion 复用 v1 内容；替换 main.mjs 后重新打包/签名。
      const badArtifact = await makeBadArtifact(bad, badMain)
      expect((await uploadArtifact(running.fakeTest, running.cookie, badArtifact)).status).toBe(200)

      const updateId = await triggerUpdate(running, 'gateway', badArtifact.version)
      const update = await waitUpdateStatus(
        running.url,
        running.cookie,
        updateId,
        ['rolled_back'],
        30000,
      )
      expect(update).toMatchObject({ target: 'gateway', status: 'rolled_back' })

      // 旧版本已重新拉起，current 指回 v1。
      expect(readCurrentTarget(running.root)).toBe(`releases/${built.artifact.version}`)
      await waitHttp(running.url)
      const devices = await api(running.gatewayLike, '/api/devices', { cookie: running.cookie })
      expect(devices.status).toBe(200)
      const list = (await devices.json()) as { devices: Array<{ deviceId: string }> }
      expect(list.devices.map(item => item.deviceId)).toContain(running.device.deviceId)

      await stopChildAndLauncher(running)
      const dbPath = join(running.root, 'state', 'gateway.db')
      const schema = queryDb<{ version: number }>(
        dbPath,
        'SELECT version FROM schema_version ORDER BY version DESC LIMIT 1',
      )
      expect(schema[0]?.version).toBe(running.schemaVersion)
      expect(schema[0]?.version).toBeLessThan(99)
      const tables = queryDb<{ name: string }>(
        dbPath,
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      expect(tables.map(table => table.name)).not.toContain('v2_only')
      const rows = queryDb<{ id: string }>(dbPath, 'SELECT id FROM devices')
      expect(rows.map(row => row.id)).toContain(running.device.deviceId)
    } finally {
      await finish(running)
    }
  }, 120000)
  it('records failed and keeps serving when the candidate selfcheck fails', async () => {
    const running = await startV1()
    try {
      const seed = await deriveArtifactVersion(
        built.artifact,
        built.signing,
        `${built.artifact.version}-badcheck`,
      )
      const artifact = await makeBadArtifact(
        seed,
        `const args = process.argv.slice(2)
if (args.includes('--selfcheck')) {
  console.error('selfcheck rejected')
  process.exit(1)
}
process.exit(0)
`,
      )
      expect((await uploadArtifact(running.fakeTest, running.cookie, artifact)).status).toBe(200)

      const updateId = await triggerUpdate(running, 'gateway', artifact.version)
      const update = await waitUpdateStatus(running.url, running.cookie, updateId, ['failed'], 20000)
      expect(update.status).toBe('failed')
      expect(update.detail).toContain('selfcheck')

      // 未切链：current 不变，原进程仍在服务，事务文件收尾为 rolled_back。
      expect(readCurrentTarget(running.root)).toBe(`releases/${built.artifact.version}`)
      const devices = await api(running.gatewayLike, '/api/devices', { cookie: running.cookie })
      expect(devices.status).toBe(200)
      const txn = JSON.parse(
        readFileSync(join(running.root, 'state', 'update-txn.json'), 'utf8'),
      ) as { phase: string; reason?: string }
      expect(txn.phase).toBe('rolled_back')
      expect(txn.reason).toContain('selfcheck_failed')
    } finally {
      await finish(running)
    }
  }, 60000)

  it('reuses a release directory that already matches the artifact (install-hub pre-extracted)', async () => {
    const running = await startV1()
    try {
      const v2 = await deriveArtifactVersion(
        built.artifact,
        built.signing,
        `${built.artifact.version}-v2-pre`,
      )
      // 模拟 install-hub：先把同版本制品解压到 releases/<version> 并写入 manifest.json。
      await materializeRelease(running.root, v2)
      expect(
        readFileSync(join(running.root, 'releases', v2.version, 'manifest.json')),
      ).toEqual(v2.manifestBytes)
      expect((await uploadArtifact(running.fakeTest, running.cookie, v2)).status).toBe(200)

      const updateId = await triggerUpdate(running, 'gateway', v2.version)
      const update = await waitUpdateStatus(
        running.url,
        running.cookie,
        updateId,
        ['succeeded'],
        30000,
      )
      expect(update).toMatchObject({
        target: 'gateway',
        from: built.artifact.version,
        to: v2.version,
        status: 'succeeded',
      })
      expect(readCurrentTarget(running.root)).toBe(`releases/${v2.version}`)
    } finally {
      await finish(running)
    }
  }, 120000)

  it('refuses a pre-existing release directory whose manifest differs from the artifact', async () => {
    const running = await startV1()
    try {
      const v2 = await deriveArtifactVersion(
        built.artifact,
        built.signing,
        `${built.artifact.version}-v2-mismatch`,
      )
      // 目录已存在但内容不是该制品（例如上一次安装解压到一半或被换过）。
      const dir = join(running.root, 'releases', v2.version)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'manifest.json'), '{"version":"not-the-artifact"}\n')
      expect((await uploadArtifact(running.fakeTest, running.cookie, v2)).status).toBe(200)

      const updateId = await triggerUpdate(running, 'gateway', v2.version)
      const update = await waitUpdateStatus(running.url, running.cookie, updateId, ['failed'], 20000)
      expect(update.status).toBe('failed')
      expect(update.detail).toContain('different contents')

      // 拒绝在切链之前，current 与运行版本保持不变。
      expect(readCurrentTarget(running.root)).toBe(`releases/${built.artifact.version}`)
      const devices = await api(running.gatewayLike, '/api/devices', { cookie: running.cookie })
      expect(devices.status).toBe(200)
    } finally {
      await finish(running)
    }
  }, 60000)
})
async function makeBadArtifact(seed: TestArtifact, main: string): Promise<TestArtifact> {
  const { extractTarGzStrict, packTarGz, sha256Hex, signManifest } = await import('@starhive/release')
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'starhive-bad-'))
  try {
    await extractTarGzStrict({ archive: seed.tgz, destDir: join(dir, 'release') })
    await writeFile(join(dir, 'release', 'main.mjs'), main)
    const tgz = await packTarGz({ srcDir: join(dir, 'release') })
    const manifestBytes = Buffer.from(
      JSON.stringify({ ...seed.manifest, sha256: sha256Hex(tgz) }, null, 2),
    )
    return {
      ...seed,
      manifest: { ...seed.manifest, sha256: sha256Hex(tgz) },
      sha256: sha256Hex(tgz),
      manifestBytes,
      signature: signManifest(manifestBytes, built.signing.privateKeyPem),
      tgz,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
