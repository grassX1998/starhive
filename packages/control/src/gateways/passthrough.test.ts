/**
 * Real-process passthrough acceptance: control bootstrap + mTLS listeners, a
 * locally deployed gateway, and a device client that reaches both services
 * through the gateway's public ports.
 *
 * The device obtains its certificate via the bootstrap claim over gateway
 * :bootstrapPort and then registers over mTLS via gateway :mtlsPort. This is the
 * stage-1 "穿透证明" — no direct fallback is used by the client.
 */
import { createHash, generateKeyPairSync, sign, X509Certificate, type KeyObject } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NODE_PLUGIN_NAMES, canonicalJson } from '@starhive/contracts'
import { NodeSecureClient } from '@starhive/node'
import { afterEach, describe, expect, it } from 'vitest'
import { StoreService } from '../core/store/service.js'
import { ControlTransportServer } from '../transport/control/server.js'
import { ControlInstanceRepository, openGatewaysRepository } from './instance.js'
import { DEVICES_MIGRATIONS, DEVICES_REPOSITORY, DEVICES_STATEMENTS } from '../devices/repository.js'
import { DeviceEnrollmentSlots } from '../devices/enrollment.js'
import { ensureControlPki, spkiSha256, type ControlPki } from '../transport/pki.js'
import { BootstrapEnrollmentService } from '../transport/bootstrap/enrollment.js'
import { BootstrapServer } from '../transport/bootstrap/server.js'
import { LocalGatewayProvisioner } from './provisioning.js'
import { GatewayService } from './service.js'
import { resolveGatewaysConfig } from './config.js'
import { packGatewayRelease } from './release-installer.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '../../../..')
const GATEWAY_DIR = join(REPO, 'packages', 'gateway')
const ROUTE = 'route_main'

const roots: string[] = []
const servers: Server[] = []
const stops: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) {
    try {
      await stop()
    } catch {
      // best effort
    }
  }
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-pass-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('no port'))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

interface DeviceKey {
  readonly privateKey: KeyObject
  readonly spkiDer: Buffer
  readonly spkiBase64: string
  readonly spkiSha256: string
}

function makeDeviceKey(): DeviceKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  return {
    privateKey,
    spkiDer,
    spkiBase64: spkiDer.toString('base64'),
    spkiSha256: createHash('sha256').update(spkiDer).digest('hex'),
  }
}

function proof(
  key: KeyObject,
  input: {
    controlInstanceId: string
    routeId: string
    attemptId: string
    installId: string
    spkiSha256: string
    challengeId: string
  },
): { algorithm: 'ecdsa-p256-sha256'; signatureBase64: string } {
  const message = Buffer.from(`starhive-enrollment-v1\n${canonicalJson(input)}`, 'utf8')
  return {
    algorithm: 'ecdsa-p256-sha256',
    signatureBase64: sign('sha256', message, { key, dsaEncoding: 'der' }).toString('base64'),
  }
}

function post(
  port: number,
  path: string,
  ca: string,
  payload?: unknown,
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload)
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: payload === undefined ? 'GET' : 'POST',
        ca,
        headers:
          body === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          text += chunk
        })
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            json: text.length === 0 ? undefined : JSON.parse(text),
          })
        })
      },
    )
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

describe('local gateway TCP passthrough (real control + real gateway process)', () => {
  it('completes bootstrap claim and mTLS register through the gateway ports', async () => {
    const root = tempRoot()
    const controlHome = join(root, 'control')
    const gatewayHome = join(root, 'gateway-home')
    mkdirSync(gatewayHome, { recursive: true, mode: 0o700 })

    const store = new StoreService({ home: controlHome })
    stops.push(() => store.close())
    const gatewaysRepo = openGatewaysRepository(store)
    const instanceRepo = new ControlInstanceRepository(gatewaysRepo)
    const rawPki = ensureControlPki({ home: controlHome, serverHost: '127.0.0.1', instances: instanceRepo })
    if (rawPki.controlInstanceId === undefined || rawPki.caFingerprintSha256 === undefined) {
      throw new Error('control instance was not persisted')
    }
    const pki: ControlPki & { controlInstanceId: string; caFingerprintSha256: string } = {
      ...rawPki,
      controlInstanceId: rawPki.controlInstanceId,
      caFingerprintSha256: rawPki.caFingerprintSha256,
    }
    const devicesRepo = store.registerRepository(DEVICES_REPOSITORY, {
      migrations: DEVICES_MIGRATIONS,
      statements: DEVICES_STATEMENTS,
    })
    const slots = new DeviceEnrollmentSlots(devicesRepo)

    const transport = new ControlTransportServer({
      store,
      pki,
      host: '127.0.0.1',
      port: 0,
      path: '/node',
      drainIntervalMs: 0,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      admission: {
        getAdmission: (deviceId) => {
          const view = slots.readAdmission(deviceId)
          return view === undefined ? undefined : { deviceId, ...view }
        },
      },
    })
    await transport.start()
    stops.push(() => transport.stop())
    transport.markConsumersReady()

    const enrollment = new BootstrapEnrollmentService({
      store,
      repo: gatewaysRepo,
      pki,
      routeId: ROUTE,
      bootstrapHost: '127.0.0.1',
      bootstrapPort: 1,
      mtlsUrl: `wss://127.0.0.1:${String(transport.port)}/node`,
      initialReleaseDigest: 'a'.repeat(64),
    })
    enrollment.setDeviceSlots(slots)
    const bootstrap = new BootstrapServer({
      pki,
      host: '127.0.0.1',
      port: 0,
      service: enrollment,
    })
    await bootstrap.start()
    stops.push(() => bootstrap.stop())

    // The gateway row targets the real loopback backends; its public ports are
    // freshly allocated and reached only through the relay.
    const gatewayBootstrapPort = await freePort()
    const gatewayMtlsPort = await freePort()
    const release = packGatewayRelease({
      directory: join(root, 'release'),
      gatewayDir: GATEWAY_DIR,
      nodePath: process.execPath,
      id: 'gateway-passthrough',
    })
    const resolved = resolveGatewaysConfig(
      {
        gatewayHome,
        releaseDirectories: [join(root, 'release')],
        bindHost: '127.0.0.1',
        bootstrapPort: gatewayBootstrapPort,
        mtlsPort: gatewayMtlsPort,
        controlBootstrapPort: bootstrap.port,
        controlMtlsPort: transport.port,
        serviceManager: 'nohup',
        healthTimeoutMs: 20_000,
      },
      { storeHome: controlHome, envHome: gatewayHome },
    )
    const provisioner = new LocalGatewayProvisioner({
      home: gatewayHome,
      serviceManager: 'nohup',
      healthTimeoutMs: 20_000,
    })
    stops.push(() => provisioner.stop())
    const gateways = new GatewayService({
      store,
      repo: gatewaysRepo,
      config: resolved,
      principal: { kind: 'web_user', userId: 'web' },
      provisioners: { 'local-managed': provisioner },
    })
    gateways.create({
      requestKey: 'create-gateway',
      gatewayId: 'gw_local',
      deploymentMode: 'local-managed',
      routeId: ROUTE,
    })
    const deployed = await gateways.deploy({ requestKey: 'deploy-gateway', gatewayId: 'gw_local' })
    expect(deployed.gateway.state, JSON.stringify(deployed.operation)).toBe('ready')
    expect(deployed.gateway.currentReleaseDigest).toBe(release.releaseDigest)

    const caPem = readFileSync(pki.caCertPath, 'utf8')
    const device = makeDeviceKey()
    const ticket = enrollment.createTicket()
    const challenge = await post(
      gatewayBootstrapPort,
      '/bootstrap/v1/challenges',
      caPem,
      {},
    )
    expect(challenge.status, JSON.stringify(challenge.json)).toBe(200)
    const challengeId = (challenge.json as { challengeId: string }).challengeId
    const attemptId = 'a'.repeat(16)
    const installId = 'i'.repeat(16)
    const [, ticketId, ticketSecret] = ticket.token.split('.')
    const claim = await post(gatewayBootstrapPort, '/bootstrap/v1/claims', caPem, {
      attemptId,
      installId,
      spkiDer: device.spkiBase64,
      challengeId,
      proof: proof(device.privateKey, {
        controlInstanceId: enrollment.controlInstanceId,
        routeId: ROUTE,
        attemptId,
        installId,
        spkiSha256: device.spkiSha256,
        challengeId,
      }),
      ticketId,
      ticketSecret,
    })
    expect(claim.status, JSON.stringify(claim.json)).toBe(200)
    const claimed = claim.json as {
      deviceId: string
      enrollmentId: string
      certificate: string
    }
    expect(claimed.certificate).toContain('BEGIN CERTIFICATE')
    expect(claimed.deviceId).toMatch(/^dev_/)

    // Approve before the mTLS client reconnects (admission is re-evaluated).
    const row = devicesRepo.get('get_enrollment', claimed.enrollmentId)
    const decidedAt = new Date().toISOString()
    devicesRepo.run(
      'update_enrollment_state',
      'approved',
      Number(row?.revision ?? 0) + 1,
      decidedAt,
      null,
      decidedAt,
      claimed.enrollmentId,
    )

    const tlsDir = join(root, 'device-tls')
    mkdirSync(tlsDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(tlsDir, 'ca.crt'), caPem, { mode: 0o600 })
    writeFileSync(join(tlsDir, 'device.crt'), claimed.certificate, { mode: 0o600 })
    writeFileSync(
      join(tlsDir, 'device.key'),
      device.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      { mode: 0o600 },
    )
    const controlSpki = spkiSha256(new X509Certificate(readFileSync(pki.serverCertPath)))
    const client = new NodeSecureClient({
      serverUrl: `wss://127.0.0.1:${String(gatewayMtlsPort)}/node`,
      deviceId: claimed.deviceId,
      enrollmentId: claimed.enrollmentId,
      releaseDigest: release.releaseDigest,
      hostname: 'passthrough-fixture',
      platform: 'linux',
      arch: process.arch,
      capabilities: {},
      tls: {
        caPath: join(tlsDir, 'ca.crt'),
        certPath: join(tlsDir, 'device.crt'),
        keyPath: join(tlsDir, 'device.key'),
        controlSpkiSha256: controlSpki,
      },
      home: join(root, 'node-home'),
      heartbeatIntervalMs: 0,
      reconnectDelayMs: 50,
      reconnectJitterMs: 0,
      plugins: NODE_PLUGIN_NAMES.map((name) => ({ name, version: '0.1.0' })),
      checksPassed: true,
    })
    stops.push(() => client.stop())
    client.start()

    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && transport.getConnectionPhase(claimed.deviceId) !== 'active') {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(transport.getConnectionPhase(claimed.deviceId)).toBe('active')
    expect(transport.getConnection(claimed.deviceId)?.enrollmentId).toBe(claimed.enrollmentId)

    // The client reached control only through the gateway ports: its only URL
    // was wss://127.0.0.1:<gatewayMtlsPort>/node and the bootstrap claim went
    // through :<gatewayBootstrapPort>.
    expect(gatewayMtlsPort).not.toBe(transport.port)
    expect(gatewayBootstrapPort).not.toBe(bootstrap.port)
  }, 120_000)
})
