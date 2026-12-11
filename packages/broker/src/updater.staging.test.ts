import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setCurrentLink } from '@starhive/launcher/txn'
import { normalizePlatform } from '@starhive/protocol'
import { generateSigningKey, packTarGz, sha256Hex, signManifest } from '@starhive/release'
import { afterEach, describe, expect, it } from 'vitest'

import { addTrustKey } from './trust.js'
import { createUpdater } from './updater.js'
import { HostAgentManager } from './hostAgent/manager.js'
import { DEVICE_HOST_ID } from './hostAgent/store.js'

describe('updater atomic staging & env proxy password redaction', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('extracts into staging dir and leaves zero residue in releases/ when main.mjs is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-updater-stage-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const v1Dir = join(root, 'releases', '1.0.0')
    mkdirSync(v1Dir, { recursive: true })
    writeFileSync(join(v1Dir, 'main.mjs'), 'export {}\n')
    setCurrentLink(root, 'releases/1.0.0')

    const keyPath = join(root, 'signing.key')
    const key = await generateSigningKey(keyPath)
    await addTrustKey(root, key.publicKeyPem)

    const payloadDir = join(root, 'payload')
    mkdirSync(payloadDir, { recursive: true })
    // Intentionally omit main.mjs
    writeFileSync(join(payloadDir, 'README.txt'), 'broken release')

    const platform = normalizePlatform(process.platform, process.arch) ?? 'linux-x64'
    const tgzBytes = await packTarGz({ srcDir: payloadDir })
    const manifestBytes = Buffer.from(
      JSON.stringify({
        name: '@starhive/broker',
        version: '1.1.0',
        platform,
        protocol: { min: 1, max: 3 },
        sha256: sha256Hex(tgzBytes),
        node: '>=22.22.0',
      }),
      'utf8',
    )
    const sig = signManifest(manifestBytes, readFileSync(keyPath, 'utf8'))

    const failedEvents: Array<{ phase: string; detail: string }> = []
    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform,
      send: {
        progress: () => undefined,
        failed: body => failedEvents.push({ phase: body.phase, detail: body.detail ?? '' }),
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(sig)
        return new Response(tgzBytes)
      },
      exit: () => undefined,
    })

    updater.startDirect({
      updateId: 'upd-stage-1',
      version: '1.1.0',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      tgzUrl: 'https://example.invalid/a.tgz',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    const deadline = Date.now() + 5_000
    while (failedEvents.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25))
    }

    expect(failedEvents).toHaveLength(1)
    expect(failedEvents[0]!.phase).toBe('verifying')
    expect(failedEvents[0]!.detail).toContain('no main.mjs')
    // Both releases/1.1.0 and any .staging-* directory must be absent
    expect(existsSync(join(root, 'releases', '1.1.0'))).toBe(false)
    expect(readdirSync(join(root, 'releases'))).toEqual(['1.0.0'])
  })

  it('redacts passwords from process.env.https_proxy in direct download failure messages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-updater-redact-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const v1Dir = join(root, 'releases', '1.0.0')
    mkdirSync(v1Dir, { recursive: true })
    writeFileSync(join(v1Dir, 'main.mjs'), 'export {}\n')
    setCurrentLink(root, 'releases/1.0.0')

    const prevHttpsProxy = process.env.https_proxy
    process.env.https_proxy = 'http://alice:SuperSecretEnvPwd99@127.0.0.1:9999'
    cleanups.push(() => {
      if (prevHttpsProxy === undefined) delete process.env.https_proxy
      else process.env.https_proxy = prevHttpsProxy
    })

    const failedEvents: Array<{ phase: string; detail: string }> = []
    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      send: {
        progress: () => undefined,
        failed: body => failedEvents.push({ phase: body.phase, detail: body.detail ?? '' }),
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: async () => {
        throw new Error('connect failed via http://alice:SuperSecretEnvPwd99@127.0.0.1:9999')
      },
      exit: () => undefined,
    })

    updater.startDirect({
      updateId: 'upd-redact-1',
      version: '1.1.0',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      tgzUrl: 'https://example.invalid/a.tgz',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    const deadline = Date.now() + 5_000
    while (failedEvents.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25))
    }

    expect(failedEvents).toHaveLength(1)
    expect(failedEvents[0]!.detail).not.toContain('SuperSecretEnvPwd99')
    expect(failedEvents[0]!.detail).toContain('***')
  })

  it('drains active Host Agent turn before switching current and exiting 75', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-updater-host-drain-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const v1Dir = join(root, 'releases', '1.0.0')
    mkdirSync(v1Dir, { recursive: true })
    writeFileSync(join(v1Dir, 'main.mjs'), 'export {}\n')
    setCurrentLink(root, 'releases/1.0.0')

    const keyPath = join(root, 'signing.key')
    const key = await generateSigningKey(keyPath)
    await addTrustKey(root, key.publicKeyPem)

    const payloadDir = join(root, 'payload')
    mkdirSync(payloadDir, { recursive: true })
    writeFileSync(join(payloadDir, 'main.mjs'), 'export const version = "1.2.0"\n')

    const platform = normalizePlatform(process.platform, process.arch) ?? 'linux-x64'
    const tgzBytes = await packTarGz({ srcDir: payloadDir })
    const manifestBytes = Buffer.from(
      JSON.stringify({
        name: '@starhive/broker',
        version: '1.2.0',
        platform,
        protocol: { min: 1, max: 3 },
        sha256: sha256Hex(tgzBytes),
        node: '>=22.22.0',
      }),
      'utf8',
    )
    const sig = signManifest(manifestBytes, readFileSync(keyPath, 'utf8'))

    let resolveTurn!: () => void
    let markStarted!: () => void
    const turnStarted = new Promise<void>(r => { markStarted = r })
    const allowFinish = new Promise<void>(r => { resolveTurn = r })

    const scope = { kind: 'project' as const, projectPath: '/workspace/demo' }
    const hostAgent = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/demo'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({
        ok: true,
        route: {
          providerId: 'magpie',
          providerName: 'magpie',
          model: 'group/main',
          protocol: 'anthropic-messages',
          endpointUrl: 'https://magpie.example/v1/messages',
          apiKey: 'sk-test',
        },
      }),
      publishEvent: () => true,
      streamImpl: async () => {
        markStarted()
        await allowFinish
        return {
          text: '热更新前优雅排空完成',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 60, outputTokens: 12 },
        }
      },
    })

    await hostAgent.sendUserMessage(scope, '帮我总结')
    await turnStarted

    const progressEvents: Array<{ phase: string; detail?: string }> = []
    let exitCode: number | null = null

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform,
      send: {
        progress: body => progressEvents.push({ phase: body.phase, ...(body.detail !== undefined ? { detail: body.detail } : {}) }),
        failed: () => undefined,
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      hostAgent: {
        activeCount: () => hostAgent.activeTurnCount(),
        drainAndFreeze: input => hostAgent.drainAndStop(input),
      },
      timeouts: { drainMs: 3_000, pollMs: 15, flushMs: 5 },
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(sig)
        return new Response(tgzBytes)
      },
      exit: code => {
        exitCode = code
      },
    })

    updater.startDirect({
      updateId: 'upd-host-drain-1',
      version: '1.2.0',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      tgzUrl: 'https://example.invalid/a.tgz',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    // 等待进入 draining 并上报等待活跃 Host Agent Turn
    const drainDeadline = Date.now() + 3_000
    while (
      !progressEvents.some(e => e.phase === 'draining' && e.detail?.includes('active Host Agent turn')) &&
      Date.now() < drainDeadline
    ) {
      await new Promise(r => setTimeout(r, 20))
    }
    expect(progressEvents.some(e => e.phase === 'draining' && e.detail?.includes('active Host Agent turn'))).toBe(true)
    // 尚未完成 Turn 时绝不可退出切换
    expect(exitCode).toBeNull()

    resolveTurn()
    const exitDeadline = Date.now() + 3_000
    while (exitCode === null && Date.now() < exitDeadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    expect(exitCode).toBe(75)
    const entries = hostAgent.store.readAllTranscript(DEVICE_HOST_ID)
    expect(entries.map(e => e.kind)).toEqual(['user', 'assistant'])
    expect(entries[1]?.kind === 'assistant' ? entries[1].text : '').toBe('热更新前优雅排空完成')
  })

  it('invokes beforeExit before exit(75) and still exits 75 when beforeExit throws', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-updater-before-exit-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const platform = normalizePlatform(process.platform, process.arch) ?? 'linux-x64'
    const v1Dir = join(root, 'releases', '1.0.0')
    mkdirSync(v1Dir, { recursive: true })
    writeFileSync(join(v1Dir, 'main.mjs'), 'export {}\n')
    setCurrentLink(root, 'releases/1.0.0')

    const keyPath = join(root, 'signing.key')
    const key = await generateSigningKey(keyPath)
    await addTrustKey(root, key.publicKeyPem)

    const payloadDir = join(root, 'payload')
    mkdirSync(payloadDir, { recursive: true })
    writeFileSync(join(payloadDir, 'main.mjs'), 'export const v = 2\n')
    const tgzBytes = await packTarGz({ srcDir: payloadDir })
    const manifestBytes = Buffer.from(
      JSON.stringify({
        name: '@starhive/broker',
        version: '1.1.0',
        platform,
        protocol: { min: 1, max: 3 },
        sha256: sha256Hex(tgzBytes),
        node: '>=22.22.0',
      }),
      'utf8',
    )
    const sig = signManifest(manifestBytes, readFileSync(keyPath, 'utf8'))

    const order: string[] = []
    let exitCode: number | null = null
    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform,
      send: { progress: () => undefined, failed: () => undefined },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      timeouts: { drainMs: 1_000, pollMs: 10, flushMs: 5 },
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(sig)
        return new Response(tgzBytes)
      },
      beforeExit: async () => {
        order.push('beforeExit')
        throw new Error('simulated listener close error')
      },
      exit: code => {
        order.push(`exit:${code}`)
        exitCode = code
      },
    })

    updater.startDirect({
      updateId: 'upd-before-exit-1',
      version: '1.1.0',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      tgzUrl: 'https://example.invalid/a.tgz',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    const deadline = Date.now() + 3_000
    while (exitCode === null && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(order).toEqual(['beforeExit', 'exit:75'])
  })
})
