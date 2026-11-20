import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { credentialsPath, enrollDevice } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'
import { downloadToFile } from './http.js'
import { createBroker, type Broker } from './index.js'
import { silentLogger } from './log.js'
import { delay, disposeTmuxServer, uniqueTmuxSocket } from './test-helpers.js'
import { createTestPki, type TestPki } from './tls-test-helpers.js'
import { gatewayCaPath } from './tls.js'
import { main } from './main.js'

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []
const brokers: Broker[] = []
const pkis: TestPki[] = []

function newPki(): TestPki {
  const pki = createTestPki()
  pkis.push(pki)
  return pki
}

function newGateway(pki: TestPki): FakeGateway {
  const gateway = new FakeGateway({
    tls: { key: pki.serverKeyPem, cert: pki.serverCertPem },
  })
  gateways.push(gateway)
  return gateway
}

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-tls-'))
  roots.push(root)
  return root
}

async function runCli(args: string[], stdin?: string): Promise<CliResult> {
  let stdout = ''
  let stderr = ''
  const code = await main(args, {
    ...(stdin !== undefined ? { stdin: Readable.from([stdin]) } : {}),
    stdout: {
      write: (chunk: string) => {
        stdout += chunk
        return true
      },
    },
    logger: {
      debug() {},
      info: message => {
        stderr += `${message}\n`
      },
      warn: message => {
        stderr += `${message}\n`
      },
      error: message => {
        stderr += `${message}\n`
      },
    },
  })
  return { code, stdout, stderr }
}

function trackBroker(broker: Broker): Broker {
  brokers.push(broker)
  return broker
}

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  for (const pki of pkis.splice(0)) pki.dispose()
})

describe('enroll --token-stdin --ca（https）', () => {
  it('用 stdin 令牌 enroll，凭据与 gateway-ca.pem 一起落盘且均为 0600', async () => {
    const pki = newPki()
    const gateway = newGateway(pki)
    const url = await gateway.start()
    const root = await newRoot()

    const result = await runCli(
      [
        'enroll',
        '--gateway',
        url,
        '--ca',
        pki.caPath,
        '--token-stdin',
        '--root',
        root,
      ],
      `  ${gateway.token}\n`,
    )

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`enrolled ${gateway.deviceId}`)
    // token / deviceSecret 不出现在任何输出里。
    expect(`${result.stdout}${result.stderr}`).not.toContain(gateway.token)
    expect(`${result.stdout}${result.stderr}`).not.toContain(gateway.deviceSecret)
    expect(gateway.enrollRequests).toHaveLength(1)
    expect(gateway.enrollRequests[0]?.token).toBe(gateway.token)

    const credentials = JSON.parse(await readFile(credentialsPath(root), 'utf8')) as {
      gatewayUrl: string
      deviceId: string
      deviceSecret: string
    }
    expect(credentials).toEqual({
      gatewayUrl: url,
      deviceId: gateway.deviceId,
      deviceSecret: gateway.deviceSecret,
    })
    expect(await readFile(gatewayCaPath(root), 'utf8')).toBe(pki.caPem)

    expect((await stat(credentialsPath(root))).mode & 0o777).toBe(0o600)
    expect((await stat(gatewayCaPath(root))).mode & 0o777).toBe(0o600)
    expect((await stat(join(root, 'state'))).mode & 0o777).toBe(0o700)
  })

  it('CA 不匹配时 enroll 失败，且不留任何凭据/CA 文件', async () => {
    const pki = newPki()
    const gateway = newGateway(pki)
    const url = await gateway.start()
    const root = await newRoot()

    const result = await runCli(
      [
        'enroll',
        '--gateway',
        url,
        '--ca',
        pki.wrongCaPath,
        '--token-stdin',
        '--root',
        root,
      ],
      `${gateway.token}\n`,
    )

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('enroll failed')
    await expect(stat(credentialsPath(root))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(gatewayCaPath(root))).rejects.toMatchObject({ code: 'ENOENT' })
    // TLS 校验在 HTTP 层之前失败，gateway 没收到 enroll 请求。
    expect(gateway.enrollRequests).toHaveLength(0)
  })

  it('https 网关缺少 --ca 时拒绝执行（不降级）', async () => {
    const pki = newPki()
    const gateway = newGateway(pki)
    const url = await gateway.start()
    const root = await newRoot()

    const result = await runCli(
      ['enroll', '--gateway', url, '--token', gateway.token, '--root', root],
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('requires --ca')
    await expect(stat(credentialsPath(root))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('保留 --token 方式（http 开发网关）', async () => {
    const gateway = new FakeGateway()
    gateways.push(gateway)
    const url = await gateway.start()
    const root = await newRoot()

    const result = await runCli([
      'enroll',
      '--gateway',
      url,
      '--token',
      gateway.token,
      '--root',
      root,
    ])
    expect(result.code).toBe(0)
    expect((await stat(credentialsPath(root))).mode & 0o777).toBe(0o600)
    await expect(stat(gatewayCaPath(root))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('run over wss', () => {
  it('从 root/state/gateway-ca.pem 取 CA 严格校验并完成 hello', async () => {
    const pki = newPki()
    const gateway = newGateway(pki)
    const url = await gateway.start()
    const root = await newRoot()
    const socket = uniqueTmuxSocket()
    sockets.push(socket)

    await enrollDevice({ gatewayUrl: url, token: gateway.token, root, ca: pki.caPem })

    const broker = trackBroker(
      createBroker({
        root,
        tmuxSocket: socket,
        logger: silentLogger,
        toolsDetector: async () => ({ codex: false, claude: false }),
      }),
    )
    await broker.start()

    const connection = await gateway.waitForConnection(0, 5_000)
    const hello = await connection.waitForHello(5_000)
    expect(hello.tools).toEqual({ codex: false, claude: false })
  })

  it('gateway-ca.pem 换成错误 CA 后连接失败，不降级为不校验', async () => {
    const pki = newPki()
    const gateway = newGateway(pki)
    const url = await gateway.start()
    const root = await newRoot()
    const socket = uniqueTmuxSocket()
    sockets.push(socket)

    await enrollDevice({ gatewayUrl: url, token: gateway.token, root, ca: pki.caPem })
    await writeFile(gatewayCaPath(root), pki.wrongCaPem, 'utf8')

    const broker = trackBroker(
      createBroker({
        root,
        tmuxSocket: socket,
        logger: silentLogger,
        timeouts: { reconnectMinMs: 50, reconnectMaxMs: 100 },
        toolsDetector: async () => ({ codex: false, claude: false }),
      }),
    )
    await broker.start()

    await delay(1_000)
    expect(gateway.connections).toHaveLength(0)
  })
})

describe('制品下载（https）', () => {
  it('使用钉扎 CA 下载成功，错误 CA 不落盘', async () => {
    const pki = newPki()
    const gateway = newGateway(pki)
    const url = await gateway.start()
    const root = await newRoot()
    const tgz = Buffer.from('fake-artifact-bytes')
    gateway.setArtifact('v1', { tgz, manifest: Buffer.from('{}'), sig: 'sig' })

    const artifactUrl = `${url}/api/artifacts/broker/v1`
    const dest = join(root, 'artifact.tgz')
    await downloadToFile(artifactUrl, dest, {
      headers: { authorization: `Bearer ${gateway.deviceId}.${gateway.deviceSecret}` },
      ca: pki.caPem,
      maxBytes: 1024,
    })
    expect(await readFile(dest)).toEqual(tgz)
    expect(gateway.artifactRequests[0]).toEqual({
      path: '/api/artifacts/broker/v1',
      platform: null,
      authorized: true,
    })

    const wrongDest = join(root, 'artifact-wrong.tgz')
    await expect(
      downloadToFile(artifactUrl, wrongDest, {
        headers: { authorization: `Bearer ${gateway.deviceId}.${gateway.deviceSecret}` },
        ca: pki.wrongCaPem,
        maxBytes: 1024,
      }),
    ).rejects.toThrow()
    await expect(stat(wrongDest)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
