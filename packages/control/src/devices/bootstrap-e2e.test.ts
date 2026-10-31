/**
 * WP05/WP07 local end-to-end: real control bootstrap listener + test PKI + the
 * real install.sh and packed bootstrap artifact over real TLS 1.3, followed by
 * the default WP07 mTLS artifact fetcher (no release fixture). No sudo, no
 * systemd, no business readiness.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalJson } from '@starhive/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { StoreService } from '../core/store/service.js'
import { openArtifactsRepository, publishRelease } from '../artifacts/catalog.js'
import { ArtifactService, createArtifactHttpRoutes } from '../artifacts/http.js'
import { ControlTransportServer } from '../transport/control/server.js'
import { ControlInstanceRepository, openGatewaysRepository } from '../gateways/instance.js'
import { DeviceEnrollmentSlots } from './enrollment.js'
import { DEVICES_MIGRATIONS, DEVICES_REPOSITORY, DEVICES_STATEMENTS } from './repository.js'
import { ensureControlPki, spkiSha256, type ControlPki } from '../transport/pki.js'
import { BootstrapEnrollmentService } from '../transport/bootstrap/enrollment.js'
import { BootstrapServer } from '../transport/bootstrap/server.js'
import type { BootstrapAssets } from '../transport/bootstrap/assets.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '../../../..')
const INSTALL_SH = join(REPO, 'scripts/deploy/bootstrap/install.sh')
const PACK = join(REPO, 'scripts/bootstrap-pack.mjs')
const ROUTE = 'route_main'
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeRoot(prefix: string, mode = 0o700): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  chmodSync(root, mode)
  roots.push(root)
  return root
}

function sha(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function arch(): 'x64' | 'arm64' {
  return process.arch === 'arm64' ? 'arm64' : 'x64'
}

function writeMode(path: string, data: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { mode })
  chmodSync(path, mode)
}

function buildRelease(root: string): string {
  const contents: Record<string, [string, number]> = {
    'runtime/node/node': ['#!/bin/sh\nexit 0\n', 0o755],
    'runtime/supervisor/supervisor.mjs': ['// supervisor fixture\n', 0o644],
    'app/broker.mjs': ['// broker fixture\n', 0o644],
  }
  const files = Object.entries(contents).map(([path, [content, mode]]) => {
    writeMode(join(root, path), content, mode)
    return {
      mode: `0${mode.toString(8).padStart(3, '0')}`,
      path,
      sha256: sha(content),
      size: Buffer.byteLength(content),
    }
  })
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const body = {
    schemaVersion: 1,
    target: { os: 'linux', arch: arch(), libc: 'glibc', minimumGlibc: '2.28' },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    files,
  }
  const releaseDigest = sha(canonicalJson(body))
  writeFileSync(join(root, 'manifest.json'), canonicalJson({ ...body, releaseDigest }), {
    mode: 0o600,
  })
  return releaseDigest
}

function packArtifact(outDir: string): { archive: Buffer; sha256: string; size: number } {
  const result = spawnSync(process.execPath, [PACK, '--out', outDir], {
    encoding: 'utf8',
    timeout: 300_000,
  })
  if (result.status !== 0) {
    throw new Error(`bootstrap pack failed: ${result.stderr}`)
  }
  const archive = readFileSync(join(outDir, 'bootstrap.tar.gz'))
  return { archive, sha256: sha(archive), size: archive.length }
}

function descriptor(input: {
  service: { controlInstanceId: string }
  bootstrapUrl: string
  mtlsUrl: string
  caPem: string
  serverSpkiSha256: string
  installScriptSha256: string
  artifactSha256: string
  artifactSize: number
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    instanceId: input.service.controlInstanceId,
    routeId: ROUTE,
    bootstrapUrl: input.bootstrapUrl,
    mtlsUrl: input.mtlsUrl,
    caPemBase64: Buffer.from(input.caPem).toString('base64'),
    caPemSha256: sha(input.caPem),
    bootstrapServerSpkiSha256: input.serverSpkiSha256,
    installScriptSha256: input.installScriptSha256,
    bootstrapArtifactSha256: input.artifactSha256,
    bootstrapArtifactSize: input.artifactSize,
    platform: { arch: arch(), minimumGlibc: '2.28' },
    issuedAt: Math.floor(Date.now() / 1_000),
  }
}

function readIdentity(home: string): { deviceId: string; enrollmentId: string } {
  return JSON.parse(
    readFileSync(join(home, '.local/share/starhive-broker/identity'), 'utf8'),
  ) as { deviceId: string; enrollmentId: string }
}

function runAsync(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ status: -1, stdout, stderr })
    })
  })
}

describe('WP05 local end-to-end enrollment', () => {
  it('installs through install.sh + portable artifact and leaves a pending device', async () => {
    const home = makeRoot('starhive-e2e-home-')
    const releaseRoot = makeRoot('starhive-e2e-release-')
    const releaseDigest = buildRelease(releaseRoot)
    const artifactDir = makeRoot('starhive-e2e-artifact-')
    const artifact = packArtifact(artifactDir)
    const installScript = readFileSync(INSTALL_SH)
    const assets: BootstrapAssets = {
      installScript: {
        bytes: installScript,
        size: installScript.length,
        sha256: sha(installScript),
      },
      bootstrapArtifact: {
        bytes: artifact.archive,
        size: artifact.size,
        sha256: artifact.sha256,
      },
    }

    const controlHome = makeRoot('starhive-e2e-control-')
    const store = new StoreService({ home: controlHome })
    const gateways = openGatewaysRepository(store)
    const instanceRepo = new ControlInstanceRepository(gateways)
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
    const artifacts = new ArtifactService({
      store,
      blobRoot: join(controlHome, 'artifacts', 'blobs'),
      authorization: {
        authorizeArtifactAccess: (deviceId) => slots.readArtifactAuthorization(deviceId),
      },
    })
    const published = await publishRelease({
      store,
      repo: openArtifactsRepository(store).repo,
      directory: releaseRoot,
      blobRoot: join(controlHome, 'artifacts', 'blobs'),
    })
    artifacts.addPublished(published)
    const transport = new ControlTransportServer({
      store,
      pki,
      host: '127.0.0.1',
      port: 0,
      path: '/node',
      drainIntervalMs: 0,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      httpRoutes: createArtifactHttpRoutes(artifacts),
      admission: {
        getAdmission: (deviceId) => {
          const view = slots.readAdmission(deviceId)
          return view === undefined ? undefined : { deviceId, ...view }
        },
      },
    })
    await transport.start()
    const mtlsUrl = `wss://127.0.0.1:${String(transport.port)}/node`
    const service = new BootstrapEnrollmentService({
      store,
      repo: gateways,
      pki,
      routeId: ROUTE,
      bootstrapHost: '127.0.0.1',
      bootstrapPort: 1,
      mtlsUrl,
      initialReleaseDigest: releaseDigest,
      installScriptSha256: assets.installScript?.sha256,
      bootstrapArtifactSha256: assets.bootstrapArtifact?.sha256,
      bootstrapArtifactSize: assets.bootstrapArtifact?.size,
    })
    service.setDeviceSlots(slots)
    const server = new BootstrapServer({
      pki,
      host: '127.0.0.1',
      port: 0,
      service,
      assets,
    })
    await server.start()
    try {
      const caPem = readFileSync(pki.caCertPath, 'utf8')
      const serverSpki = spkiSha256(
        new X509Certificate(readFileSync(pki.serverCertPath)),
      )
      const created = service.createTicket()
      const publicDescriptor = descriptor({
        service,
        bootstrapUrl: `https://127.0.0.1:${server.port}/bootstrap/v1`,
        mtlsUrl,
        caPem,
        serverSpkiSha256: serverSpki,
        installScriptSha256: assets.installScript!.sha256,
        artifactSha256: assets.bootstrapArtifact!.sha256,
        artifactSize: assets.bootstrapArtifact!.size,      })
      const result = await runAsync(
        '/bin/bash',
        [
          INSTALL_SH,
          '--descriptor-base64',
          Buffer.from(JSON.stringify(publicDescriptor)).toString('base64'),
          '--ticket',
          created.token,
          '--no-start',
        ],
        {
          timeoutMs: 120_000,
          env: {
            HOME: home,
            PATH: process.env.PATH,
          },
        },
      )
      expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)

      const dataDir = join(home, '.local/share/starhive-broker')
      const identity = readIdentity(home)
      expect(identity.deviceId).toMatch(/^dev_/)
      expect(identity.enrollmentId).toMatch(/^enr_/)

      const enrollment = devicesRepo.get('get_enrollment', identity.enrollmentId)
      expect(enrollment?.state).toBe('pending')
      expect(enrollment?.spki_sha256).toMatch(/^[0-9a-f]{64}$/)
      // A real WP07 download checkpoint exists; the release tree is complete.
      const downloads = join(
        home,
        '.local/share/starhive-broker/downloads',
        releaseDigest,
        'state.json',
      )
      expect(existsSync(downloads)).toBe(true)
      for (const path of [
        'runtime/node/node',
        'runtime/supervisor/supervisor.mjs',
        'app/broker.mjs',
      ]) {
        expect(existsSync(join(home, '.local/share/starhive-broker/releases', releaseDigest, path))).toBe(true)
      }
      // Approval after install; artifact authorization still resolves.
      const decidedAt = new Date().toISOString()
      devicesRepo.run(
        'update_enrollment_state',
        'approved',
        Number(enrollment?.revision ?? 0) + 1,
        decidedAt,
        null,
        decidedAt,
        identity.enrollmentId,
      )
      expect(devicesRepo.get('get_enrollment', identity.enrollmentId)?.state).toBe('approved')
      expect(devicesRepo.get('get_device', identity.deviceId)?.name).toBe(identity.deviceId)
      expect(gateways.get('get_ticket', created.ticket.ticketId)?.state).toBe('consumed')

      expect(existsSync(join(dataDir, 'releases', releaseDigest, 'app/broker.mjs'))).toBe(true)
      expect(
        existsSync(
          join(dataDir, 'supervisor/releases', releaseDigest, 'runtime/supervisor/supervisor.mjs'),
        ),
      ).toBe(true)
      expect(readlinkSync(join(dataDir, 'pki/current'))).toBe('generations/1')
      expect(statSync(join(dataDir, 'pki/generations/1/device.key')).mode & 0o777).toBe(0o600)
      expect(statSync(join(dataDir, 'config.json')).mode & 0o777).toBe(0o600)
      const launchLines = readFileSync(join(dataDir, 'supervisor/launch-state'), 'utf8').split('\n')
      expect(launchLines[0]).toBe('1')
      expect(launchLines[1]).toBe(releaseDigest)
      expect(launchLines[2]).toBe('0'.repeat(64))
      expect(launchLines[3]).toMatch(/^[A-Za-z0-9._:-]{1,128}$/)
      expect(launchLines[4]).toBe('')
      expect(statSync(join(dataDir, 'supervisor/boot.sh')).mode & 0o777).toBe(0o700)
      expect(
        existsSync(join(home, '.config/systemd/user/starhive-broker.service')),
      ).toBe(true)
      expect(
        existsSync(join(home, '.config/systemd/user/starhive-broker-tmux.service')),
      ).toBe(true)

      const secret = created.token.split('.')[2]
      const keyPem = readFileSync(join(dataDir, 'pki/generations/1/device.key'), 'utf8')
      const keyBody = keyPem.slice(keyPem.indexOf('\n') + 1, keyPem.indexOf('\n') + 41)
      const canaryText = [
        result.stdout,
        result.stderr,
        existsSync(join(dataDir, 'logs/bootstrap.log'))
          ? readFileSync(join(dataDir, 'logs/bootstrap.log'), 'utf8')
          : '',
      ].join('\n')
      expect(canaryText).not.toContain(secret)
      expect(canaryText).not.toContain(created.token)
      expect(canaryText).not.toContain(keyBody)
    } finally {
      await server.stop()
      await transport.stop()
      store.close()
    }
  }, 300_000)
})
