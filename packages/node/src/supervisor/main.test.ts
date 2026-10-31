import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { SupervisorServiceOptions } from './service.js'
import { createHandshake, writeHandshake } from './launch-state.js'
import {
  liveSupervisor,
  loadSupervisorConfig,
  maintenanceServerUrl,
  releaseDigestFromModuleUrl,
  runSupervisor,
  supervisorServiceOptions,
  type SupervisorServiceLike,
  type SignalSource,
} from './main.js'

const DIGEST = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const SPKI = 'c'.repeat(64)

const roots: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-supervisor-main-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function installTree(options: {
  readonly dataDir?: string
  readonly config?: Record<string, unknown>
  readonly candidate?: string
  readonly lastGood?: string
} = {}): { dataDir: string; supervisorRoot: string } {
  const dataDir = options.dataDir ?? makeRoot()
  const supervisorRoot = join(dataDir, 'supervisor')
  mkdirSync(supervisorRoot, { recursive: true, mode: 0o700 })
  for (const name of ['ca.crt', 'device.crt', 'device.key']) {
    const path = join(dataDir, 'pki', 'current', name)
    mkdirSync(join(dataDir, 'pki', 'current'), { recursive: true, mode: 0o700 })
    writeFileSync(path, `${name}\n`, { mode: 0o600 })
    chmodSync(path, 0o600)
  }
  writeFileSync(
    join(dataDir, 'config.json'),
    JSON.stringify({
      schemaVersion: 1,
      controlInstanceId: 'ci_test',
      installId: 'install1234',
      deviceId: 'dev_test',
      enrollmentId: 'enr_test',
      identityGeneration: 1,
      routeId: 'route_main',
      // Bootstrap-installed shape: the supervisor must accept these names.
      mtlsUrl: 'wss://10.156.217.13:8844/node',
      bootstrapServerSpkiSha256: SPKI,
      pki: { current: 'pki/current' },
      supervisor: { root: 'supervisor' },
      ...options.config,
    }),
    { mode: 0o600 },
  )
  writeFileSync(
    join(supervisorRoot, 'launch-state'),
    `1\n${options.candidate ?? DIGEST}\n${options.lastGood ?? '0'.repeat(64)}\nop-install-1\n`,
    { mode: 0o600 },
  )
  return { dataDir, supervisorRoot }
}

function moduleUrlFor(supervisorRoot: string, digest: string): string {
  return pathToFileURL(
    join(supervisorRoot, 'releases', digest, 'runtime', 'supervisor', 'supervisor.mjs'),
  ).href
}

function fakeService(): SupervisorServiceLike & { readonly calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async start() {
      calls.push('start')
    },
    async stop() {
      calls.push('stop')
    },
  }
}

describe('supervisor production entry', () => {
  it('maps the bootstrap config and derives the running release digest', () => {
    const { dataDir, supervisorRoot } = installTree({ lastGood: OTHER })
    const config = loadSupervisorConfig({
      env: { STARHIVE_SUPERVISOR_ROOT: supervisorRoot, STARHIVE_BOOT_NONCE: 'd'.repeat(32) },
      moduleUrl: moduleUrlFor(supervisorRoot, DIGEST),
    })
    expect(config.serverUrl).toBe('wss://10.156.217.13:8844/maintenance')
    // The bundle's own release directory wins over the launch-state fallback.
    expect(config.releaseDigest).toBe(DIGEST)
    expect(config.controlSpkiSha256).toBe(SPKI)
    expect(config.deviceId).toBe('dev_test')
    expect(config.controlInstanceId).toBe('ci_test')
    expect(config.installId).toBe('install1234')
    expect(config.handshakePath).toBe(join(supervisorRoot, 'run', 'handshake'))
    expect(config.bootNonce).toBe('d'.repeat(32))
    expect(config.tmuxSocket).toBe('starhive')
    expect(config.caPath).toBe(join(dataDir, 'pki', 'current', 'ca.crt'))

    expect(releaseDigestFromModuleUrl(moduleUrlFor(supervisorRoot, DIGEST))).toBe(DIGEST)
    expect(releaseDigestFromModuleUrl('file:///tmp/not-a-release/main.js')).toBeUndefined()
  })

  it('falls back to launch-state when the bundle is not in a release directory', () => {
    const { supervisorRoot } = installTree({ candidate: DIGEST, lastGood: OTHER })
    const config = loadSupervisorConfig({
      env: { STARHIVE_SUPERVISOR_ROOT: supervisorRoot },
      moduleUrl: pathToFileURL(join(supervisorRoot, 'lib', 'supervisor.js')).href,
    })
    expect(config.releaseDigest).toBe(OTHER)
  })

  it('normalizes the maintenance URL and rejects non-ws schemes', () => {
    expect(maintenanceServerUrl('wss://gw:8844/node?x=1#y')).toBe('wss://gw:8844/maintenance')
    expect(() => maintenanceServerUrl('https://gw/node')).toThrow()
  })

  it('refuses to start when a live handshake already owns the root', async () => {
    const { dataDir, supervisorRoot } = installTree()
    const handshakePath = join(supervisorRoot, 'run', 'handshake')
    mkdirSync(join(supervisorRoot, 'run'), { recursive: true, mode: 0o700 })
    writeHandshake(handshakePath, createHandshake({ pid: process.pid, nonce: 'e'.repeat(32) }))
    expect(liveSupervisor(handshakePath)?.pid).toBe(process.pid)

    let created = false
    await expect(
      runSupervisor({
        env: { STARHIVE_SUPERVISOR_ROOT: supervisorRoot },
        dataDir,
        moduleUrl: moduleUrlFor(supervisorRoot, DIGEST),
        logger: { info() {}, warn() {}, error() {} },
        createService: () => {
          created = true
          return fakeService()
        },
      }),
    ).rejects.toThrow(/already running/)
    expect(created).toBe(false)
  })

  it('ignores a stale handshake from a dead process', () => {
    const { supervisorRoot } = installTree()
    const handshakePath = join(supervisorRoot, 'run', 'handshake')
    mkdirSync(join(supervisorRoot, 'run'), { recursive: true, mode: 0o700 })
    writeFileSync(handshakePath, `999999\n12345\n${'e'.repeat(32)}\n`, { mode: 0o600 })
    expect(liveSupervisor(handshakePath)).toBeUndefined()
    expect(existsSync(handshakePath)).toBe(true)
  })

  it('assembles the service options including the broker and maintenance URL', () => {
    const { dataDir, supervisorRoot } = installTree({
      config: { stateHome: '/custom/state', databasePath: '/custom/state/node.db', controlUrl: 'wss://gw.example:8844/node', controlSpkiSha256: SPKI },
    })
    const config = loadSupervisorConfig({
      env: { STARHIVE_SUPERVISOR_ROOT: supervisorRoot, STARHIVE_BOOT_NONCE: 'd'.repeat(32) },
      moduleUrl: moduleUrlFor(supervisorRoot, DIGEST),
    })
    expect(config.stateHome).toBe('/custom/state')
    expect(config.databasePath).toBe('/custom/state/node.db')
    const options: SupervisorServiceOptions = supervisorServiceOptions(config, dataDir, {
      info() {},
      warn() {},
      error() {},
    })
    expect(options.home).toBe(supervisorRoot)
    expect(options.serverUrl).toBe('wss://gw.example:8844/maintenance')
    expect(options.broker?.command).toBe(
      join(dataDir, 'releases', DIGEST, 'runtime', 'launcher', 'run.sh'),
    )
    expect(options.ota?.dataDir).toBe(dataDir)
    expect(options.bootNonce).toBe('d'.repeat(32))
    expect(options.tls?.controlSpkiSha256).toBe(SPKI)
  })

  it('stops the service on TERM and resolves with exit code 0', async () => {
    const { dataDir, supervisorRoot } = installTree()
    const signals = new EventEmitter() as unknown as SignalSource
    const service = fakeService()
    let seen: SupervisorServiceOptions | undefined
    const running = runSupervisor({
      env: { STARHIVE_SUPERVISOR_ROOT: supervisorRoot },
      dataDir,
      moduleUrl: moduleUrlFor(supervisorRoot, DIGEST),
      logger: { info() {}, warn() {}, error() {} },
      signals,
      createService: (options) => {
        seen = options
        return service
      },
    })
    await new Promise((resolveWait) => setImmediate(resolveWait))
    expect(service.calls).toEqual(['start'])
    ;(signals as unknown as EventEmitter).emit('SIGTERM')
    await expect(running).resolves.toBe(0)
    expect(service.calls).toEqual(['start', 'stop'])
    expect(seen?.releaseDigest).toBe(DIGEST)
  })
})
