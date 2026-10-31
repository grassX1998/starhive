/**
 * Shared secure mTLS assembly for in-process acceptance scripts.
 *
 * The v1 token/plaintext transport is retired (WP14a). Scripts that need a
 * real control↔node link now provision one device exactly like the product
 * bootstrap path:
 *
 *   ticket → challenge → claim (device generates its own key) → human approval
 *   → NodeSecureClient over TLS 1.3 with the CA + control SPKI pin.
 *
 * Nothing here weakens TLS or re-enables plaintext; scripts may use the
 * returned client directly or attach the node's durable/volatile bridges.
 *
 * @module scripts/lib/secure
 */
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { waitFor } from './wait.mjs'

// Root scripts cannot resolve workspace package names directly (pnpm links live
// under each package). Resolve through packages/node, which depends on
// contracts and exposes the secure client, then import the built entry points.
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const requireFromNode = createRequire(join(REPO, 'packages', 'node', 'package.json'))
const contracts = await import(
  pathToFileURL(requireFromNode.resolve('@starhive/contracts')).href
)
const nodeCore = await import(
  pathToFileURL(requireFromNode.resolve('@starhive/node')).href
)
const requireFromControl = createRequire(join(REPO, 'packages', 'control', 'package.json'))
const controlDevices = await import(
  pathToFileURL(requireFromControl.resolve('@starhive/control/devices')).href
)
const controlTransport = await import(
  pathToFileURL(requireFromControl.resolve('@starhive/control/transport')).href
)
const { canonicalJson, ENROLLMENT_POP_DOMAIN, NODE_PLUGIN_NAMES } = contracts
const { NodeSecureClient } = nodeCore
const { DEVICES_REPOSITORY } = controlDevices
const { issueDeviceCertificateForPublicKey } = controlTransport

/** Zero release digest placeholder for scripts that do not exercise OTA. */
export const DEFAULT_RELEASE_DIGEST = 'a'.repeat(64)

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function makeDeviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  return {
    privateKey,
    spkiBase64: spkiDer.toString('base64'),
    spkiSha256: sha256(spkiDer),
  }
}

function proofOfPossession(key, input) {
  const message = Buffer.from(
    `${ENROLLMENT_POP_DOMAIN}\n${canonicalJson(input)}`,
    'utf8',
  )
  return {
    algorithm: 'ecdsa-p256-sha256',
    signatureBase64: sign('sha256', message, { key: key.privateKey, dsaEncoding: 'der' }).toString(
      'base64',
    ),
  }
}

/** Wait for the secure client's admission phase to reach `active`. */
export async function waitForActive(client, timeoutMs = 20_000, label = 'secure client active') {
  await waitFor(() => client.isActive, timeoutMs, label, 50)
}

/**
 * Provision one approved device identity against an already-mounted secure
 * transport and devices service.
 *
 * `transport` must expose `enrollmentService` and `pki` (the production
 * plugin does). `devices` must expose `getV2`/`approve`.
 *
 * Returns `{ client, deviceId, enrollmentId, tlsDir, close }`.
 */
/** Claim + approve one device and persist its certificate/key material. */
export async function provisionIdentity({ transport, devices, root, label = 'device' }) {
  const enrollment = transport.enrollmentService
  if (enrollment === undefined) {
    throw new Error('secure transport has no enrollment service (enable bootstrap)')
  }
  const pki = transport.pki
  if (pki === undefined) throw new Error('secure transport has no PKI paths')

  const key = makeDeviceKey()
  const ticket = enrollment.createTicket()
  const challenge = enrollment.createChallenge()
  const [, ticketId, ticketSecret] = ticket.token.split('.')
  const attemptId = randomBytes(16).toString('hex')
  const installId = randomBytes(16).toString('hex')
  const claimed = await enrollment.claim({
    attemptId,
    installId,
    spkiDer: key.spkiBase64,
    challengeId: challenge.challengeId,
    proof: proofOfPossession(key, {
      controlInstanceId: enrollment.controlInstanceId,
      routeId: enrollment.routeId,
      attemptId,
      installId,
      spkiSha256: key.spkiSha256,
      challengeId: challenge.challengeId,
    }),
    ticketId,
    ticketSecret,
  })

  const pending = devices.getV2(claimed.deviceId)
  if (pending === undefined) throw new Error(`claimed device ${claimed.deviceId} has no view`)
  const fingerprint = pending.identity.spkiSha256
  if (fingerprint === undefined) throw new Error('pending device has no SPKI fingerprint')
  devices.approve({
    requestKey: `script-approve-${attemptId}`,
    deviceId: claimed.deviceId,
    expectedRevision: pending.approval.revision,
    expectedFingerprint: fingerprint,
  })

  const tlsDir = join(root, `tls-${label}-${claimed.deviceId}`)
  mkdirSync(tlsDir, { recursive: true, mode: 0o700 })
  const caPath = join(tlsDir, 'ca.crt')
  const certPath = join(tlsDir, 'device.crt')
  const keyPath = join(tlsDir, 'device.key')
  writeFileSync(caPath, readFileSync(pki.caCertPath), { mode: 0o600 })
  writeFileSync(certPath, claimed.certificate, { mode: 0o600 })
  writeFileSync(keyPath, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })

  const controlSpkiSha256 = sha256(
    new X509Certificate(readFileSync(pki.serverCertPath)).publicKey.export({
      type: 'spki',
      format: 'der',
    }),
  )
  return {
    deviceId: claimed.deviceId,
    enrollmentId: claimed.enrollmentId,
    tlsDir,
    caPath,
    certPath,
    keyPath,
    controlSpkiSha256,
    serverUrl: transport.url,
    nodeHome: join(root, `node-${label}-${claimed.deviceId}`),
  }
}

/**
 * Seed an already-approved device with a fixed id.
 *
 * Acceptance scripts predate the bootstrap claim and address devices by fixed
 * ids. This writes the same durable facts the claim would (device + approved
 * enrollment with SPKI/serial pins) and issues a client certificate for a key
 * generated here. No password, SSH target or credential row is involved and no
 * TLS check is relaxed.
 */
export function seedDeviceIdentity({ store, transport, root, deviceId, name = deviceId }) {
  const pki = transport.pki
  if (pki === undefined) throw new Error('secure transport has no PKI paths')
  const tlsDir = join(root, `tls-seed-${deviceId}`)
  const keyPath = join(tlsDir, 'device.key')
  const caPath = join(tlsDir, 'ca.crt')
  const repo = store.repo(DEVICES_REPOSITORY)
  const controlSpkiSha256 = sha256(
    new X509Certificate(readFileSync(pki.serverCertPath)).publicKey.export({
      type: 'spki',
      format: 'der',
    }),
  )

  // A control restart reuses the same home: keep the previously issued identity
  // instead of inserting a second revision-1 enrollment (unique per device).
  const existing = repo.get('find_latest_enrollment', deviceId)
  const existingCert = join(tlsDir, 'device.crt')
  if (existing !== undefined && existsSync(existingCert) && existsSync(keyPath)) {
    return {
      deviceId,
      enrollmentId: String(existing.enrollment_id),
      tlsDir,
      caPath,
      certPath: existingCert,
      keyPath,
      controlSpkiSha256,
      serverUrl: transport.url,
      nodeHome: join(root, `node-seed-${deviceId}`),
    }
  }

  const key = makeDeviceKey()
  const serial = randomBytes(16).toString('hex')
  const issued = issueDeviceCertificateForPublicKey({
    pki,
    deviceId,
    spkiDer: Buffer.from(key.spkiBase64, 'base64'),
    serial,
    directory: tlsDir,
    name: deviceId,
  })
  const enrollmentId = `enr_${randomBytes(16).toString('hex')}`
  const at = new Date().toISOString()
  store.withTx(() => {
    repo.run('insert_device', deviceId, name, '{}', at, at)
    repo.run(
      'insert_enrollment',
      enrollmentId,
      deviceId,
      1,
      'approved',
      'bootstrap',
      null,
      null,
      issued.identity.spkiSha256,
      issued.identity.serial,
      issued.identity.notAfter,
      null,
      '[]',
      at,
      at,
      at,
    )
  })
  writeFileSync(keyPath, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  writeFileSync(caPath, readFileSync(pki.caCertPath), { mode: 0o600 })
  // Stable name so a later control restart can reuse this exact identity.
  const certPath = join(tlsDir, 'device.crt')
  writeFileSync(certPath, readFileSync(issued.certPath), { mode: 0o600 })
  return {
    deviceId,
    enrollmentId,
    tlsDir,
    caPath,
    certPath,
    keyPath,
    controlSpkiSha256,
    serverUrl: transport.url,
    nodeHome: join(root, `node-seed-${deviceId}`),
  }
}

/** Build (but do not start) a secure client for a provisioned identity. */export function createSecureClient(
  identity,
  {
    home = identity.nodeHome,
    releaseDigest = DEFAULT_RELEASE_DIGEST,
    hostname = 'passthrough-fixture',
    plugins = NODE_PLUGIN_NAMES,
    checksPassed = true,
    capabilities = {},
  } = {},
) {
  return new NodeSecureClient({
    serverUrl: identity.serverUrl,
    deviceId: identity.deviceId,
    enrollmentId: identity.enrollmentId,
    releaseDigest,
    hostname,
    platform: process.platform,
    arch: process.arch,
    capabilities,
    tls: {
      caPath: identity.caPath,
      certPath: identity.certPath,
      keyPath: identity.keyPath,
      controlSpkiSha256: identity.controlSpkiSha256,
    },
    home,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 50,
    reconnectJitterMs: 0,
    plugins: plugins.map((name) => ({ name, version: '0.1.0' })),
    checksPassed,
  })
}

/**
 * Provision one approved device and start its secure client.
 *
 * `transport` must expose `enrollmentService` and `pki` (the production
 * plugin does). `devices` must expose `getV2`/`approve`.
 */
export async function provisionDevice({ transport, devices, root, deviceName, ...clientOptions }) {
  const identity = await provisionIdentity({ transport, devices, root, label: deviceName ?? 'device' })
  const client = createSecureClient(identity, {
    capabilities: deviceName === undefined ? {} : { name: deviceName },
    ...clientOptions,
  })
  client.start()
  try {
    await waitForActive(client, 20_000, `${identity.deviceId} active`)
  } catch (error) {
    client.stop()
    throw error
  }
  return {
    client,
    identity,
    deviceId: identity.deviceId,
    enrollmentId: identity.enrollmentId,
    tlsDir: identity.tlsDir,
    close() {
      client.stop()
    },
  }
}
