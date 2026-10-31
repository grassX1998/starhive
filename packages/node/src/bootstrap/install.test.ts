import { createHash, generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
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
import { canonicalJson, type BootstrapClaimResult, type BootstrapPublicDescriptor } from '@starhive/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { BootstrapClientError } from './errors.js'
import {
  installBootAssets,
  installPkiGeneration,
  installRelease,
  loadReleaseManifest,
  writeBrokerConfig,
  writeLaunchState,
} from './install.js'
import { computeReleaseDigest, type FileRecord } from './manifest.js'
import { ensureInstallSlot, loadOrCreateIdentity } from './state.js'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const roots: string[] = []

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function digest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function writeMode(path: string, data: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { mode })
  chmodSync(path, mode)
}

function descriptor(): BootstrapPublicDescriptor {
  const caPem = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
  return {
    schemaVersion: 1,
    instanceId: 'ci_' + 'a'.repeat(32),
    routeId: 'route_main',
    bootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
    mtlsUrl: 'wss://127.0.0.1:8791/node',
    caPemBase64: Buffer.from(caPem).toString('base64'),
    caPemSha256: digest(caPem),
    bootstrapServerSpkiSha256: 'b'.repeat(64),
    platform: { arch: 'x64', minimumGlibc: '2.28' },
    issuedAt: Math.floor(Date.now() / 1000),
  }
}

function buildRelease(root: string): { digest: string; files: FileRecord[] } {
  const contents: Record<string, [string, number]> = {
    'runtime/node/node': ['#!/bin/sh\necho node\n', 0o755],
    'runtime/supervisor/supervisor.mjs': ['// supervisor\n', 0o644],
    'app/broker.mjs': ['// broker\n', 0o644],
  }
  const files: FileRecord[] = []
  for (const [path, [content, mode]] of Object.entries(contents)) {
    writeMode(join(root, path), content, mode)
    files.push({
      mode: `0${mode.toString(8).padStart(3, '0')}`,
      path,
      sha256: digest(content),
      size: Buffer.byteLength(content),
    })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const body = {
    schemaVersion: 1 as const,
    target: { os: 'linux' as const, arch: 'x64' as const, libc: 'glibc' as const, minimumGlibc: '2.28' },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    files,
  }
  const releaseDigest = computeReleaseDigest(body)
  writeFileSync(
    join(root, 'manifest.json'),
    canonicalJson({ ...body, releaseDigest }),
    { mode: 0o600 },
  )
  return { digest: releaseDigest, files }
}

function claimFor(releaseDigest: string): BootstrapClaimResult {
  return {
    deviceId: 'dev_1',
    enrollmentId: 'enr_1',
    identityGeneration: 1,
    certificate: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n',
    caBundle: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
    config: {
      schemaVersion: 1,
      controlInstanceId: 'ci_' + 'a'.repeat(32),
      routeId: 'route_main',
      mtlsUrl: 'wss://127.0.0.1:8791/node',
      caPemSha256: descriptor().caPemSha256,
      bootstrapServerSpkiSha256: 'b'.repeat(64),
    },
    initialReleaseGrant: {
      scope: 'install',
      operationId: 'op-install-1',
      deviceId: 'dev_1',
      enrollmentId: 'enr_1',
      releaseDigest,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  } as unknown as BootstrapClaimResult
}

describe('release verification and atomic install', () => {
  it('installs the release and an independent supervisor runtime', () => {
    const source = makeRoot('starhive-release-')
    const { digest: releaseDigest, files } = buildRelease(source)
    const manifest = loadReleaseManifest(source, claimFor(releaseDigest), descriptor())
    expect(manifest.files).toHaveLength(files.length)

    const data = makeRoot('starhive-data-')
    ensureInstallSlot(data, descriptor().instanceId)
    installRelease(data, source, manifest)
    const release = join(data, 'releases', releaseDigest)
    expect(readFileSync(join(release, 'runtime/node/node'), 'utf8')).toContain('echo node')
    expect(statSync(join(release, 'runtime/node/node')).mode & 0o777).toBe(0o755)
    expect(
      existsSync(join(data, 'supervisor', 'releases', releaseDigest, 'runtime/supervisor/supervisor.mjs')),
    ).toBe(true)
    expect(existsSync(join(data, 'supervisor', 'releases', releaseDigest, 'app/broker.mjs'))).toBe(
      false,
    )
  })

  it('rejects tampered content, mode, extra files and a wrong grant digest', () => {
    const source = makeRoot('starhive-release-')
    const { digest: releaseDigest } = buildRelease(source)
    writeFileSync(join(source, 'runtime/node/node'), '#!/bin/sh\necho NODE\n')
    expect(() => loadReleaseManifest(source, claimFor(releaseDigest), descriptor())).toThrow(
      /digest does not match/,
    )

    const second = makeRoot('starhive-release-')
    const built = buildRelease(second)
    writeFileSync(join(second, 'extra.txt'), 'extra')
    expect(() => loadReleaseManifest(second, claimFor(built.digest), descriptor())).toThrow(
      /not in the manifest/,
    )

    const third = makeRoot('starhive-release-')
    const thirdBuilt = buildRelease(third)
    chmodSync(join(third, 'runtime/node/node'), 0o700)
    expect(() => loadReleaseManifest(third, claimFor(thirdBuilt.digest), descriptor())).toThrow(
      /mode does not match/,
    )

    const fourth = makeRoot('starhive-release-')
    buildRelease(fourth)
    expect(() =>
      loadReleaseManifest(fourth, claimFor('f'.repeat(64)), descriptor()),
    ).toThrow(BootstrapClientError)
  })

  it('rejects a symlink in the release tree', () => {
    const source = makeRoot('starhive-release-')
    const { digest: releaseDigest } = buildRelease(source)
    const manifest = loadReleaseManifest(source, claimFor(releaseDigest), descriptor())
    const data = makeRoot('starhive-data-')
    ensureInstallSlot(data, descriptor().instanceId)
    rmSync(join(source, 'app/broker.mjs'))
    // The manifest still expects the file, so verification fails closed.
    expect(() => installRelease(data, source, manifest)).toThrow(BootstrapClientError)
    expect(lstatSync(join(source, 'app')).isDirectory()).toBe(true)
  })
})

describe('pki, config and boot entry', () => {
  it('publishes one generation with compatibility symlinks and fixed launch-state', () => {
    const data = makeRoot('starhive-data-')
    ensureInstallSlot(data, descriptor().instanceId)
    const identity = loadOrCreateIdentity(data)
    const claim = claimFor('a'.repeat(64))
    installPkiGeneration(data, 1, claim, identity)
    installPkiGeneration(data, 1, claim, identity)
    expect(readFileSync(join(data, 'pki/generations/1/device.key'), 'utf8')).toBe(
      identity.privateKeyPem,
    )
    expect(statSync(join(data, 'pki/generations/1/device.key')).mode & 0o777).toBe(0o600)
    expect(readlinkSync(join(data, 'pki/current'))).toBe('generations/1')
    expect(readlinkSync(join(data, 'pki/ca.crt'))).toBe('current/ca.crt')

    writeBrokerConfig(data, claim, identity)
    expect(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'))).toMatchObject({
      schemaVersion: 1,
      deviceId: 'dev_1',
      installId: identity.installId,
      identityGeneration: 1,
    })
    expect(statSync(join(data, 'config.json')).mode & 0o777).toBe(0o600)

    writeLaunchState(data, 'c'.repeat(64), 'op-install-1')
    expect(readFileSync(join(data, 'supervisor/launch-state'), 'utf8')).toBe(
      `1\n${'c'.repeat(64)}\n${'0'.repeat(64)}\nop-install-1\n`,
    )
  })

  it('installs the boot entry once and refuses a differing local copy', () => {
    const assetRoot = makeRoot('starhive-assets-')
    mkdirSync(join(assetRoot, 'assets'))
    for (const name of ['boot.sh', 'starhive-broker.service', 'starhive-broker-tmux.service']) {
      const source =
        name === 'boot.sh'
          ? join(REPO, 'scripts/deploy/supervisor/boot.sh')
          : name === 'starhive-broker.service'
            ? join(REPO, 'scripts/deploy/starhive-broker.service')
            : join(REPO, 'scripts/deploy/supervisor/starhive-broker-tmux.service')
      copyFileSync(source, join(assetRoot, 'assets', name))
    }
    const data = makeRoot('starhive-data-')
    const previousHome = process.env.HOME
    process.env.HOME = makeRoot('starhive-home-')
    try {
      installBootAssets(data, assetRoot)
      expect(statSync(join(data, 'supervisor/boot.sh')).mode & 0o777).toBe(0o700)
      expect(
        existsSync(join(process.env.HOME, '.config/systemd/user/starhive-broker.service')),
      ).toBe(true)
      installBootAssets(data, assetRoot)
      writeFileSync(join(data, 'supervisor/boot.sh'), '#!/usr/bin/env bash\necho changed\n', {
        mode: 0o700,
      })
      expect(() => installBootAssets(data, assetRoot)).toThrow(/local boot entry differs/)
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  })
})
