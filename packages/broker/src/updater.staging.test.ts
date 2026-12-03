import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { switchCurrent } from '@starhive/launcher/txn'
import { normalizePlatform } from '@starhive/protocol'
import { generateSigningKey, packTarGz, sha256Hex, signManifest } from '@starhive/release'
import { afterEach, describe, expect, it } from 'vitest'

import { addTrustKey } from './trust.js'
import { createUpdater } from './updater.js'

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
    switchCurrent({ root, to: 'releases/1.0.0', txnId: 'init' })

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
    switchCurrent({ root, to: 'releases/1.0.0', txnId: 'init' })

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
})
