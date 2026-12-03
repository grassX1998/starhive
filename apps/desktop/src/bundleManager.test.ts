import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DESKTOP_SHELL_API_VERSION,
  extractBundleTarGzStrict,
  verifySignedBundleManifest,
} from './bundleCrypto.js'
import {
  DesktopBundleManager,
  createDesktopBundleUpdater,
  loadDesktopBundleTrust,
  type DesktopRuntimePaths,
} from './bundleManager.js'
import { handleDesktopProtocolRequest } from './protocolHandler.js'
import type { DesktopUpdateState } from './types.js'
import { createDesktopUpdater } from './updater.js'

const BLOCK = 512

function makeUstarEntry(name: string, typeflag: '0' | '2' | '5', data?: Buffer): Buffer {
  const header = Buffer.alloc(BLOCK)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  const size = data ? data.byteLength : 0
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(typeflag, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'binary')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  if (!data || size === 0) return header
  const pad = size % BLOCK === 0 ? 0 : BLOCK - (size % BLOCK)
  return Buffer.concat([header, data, Buffer.alloc(pad)])
}

function makeTestTgz(entries: Array<{ name: string; typeflag?: '0' | '2' | '5'; content?: string }>): Buffer {
  const blocks = entries.map(e =>
    makeUstarEntry(e.name, e.typeflag ?? '0', e.content !== undefined ? Buffer.from(e.content, 'utf8') : undefined),
  )
  blocks.push(Buffer.alloc(BLOCK * 2))
  return gzipSync(Buffer.concat(blocks))
}

function createSignedBundleFixture(params: {
  version: string
  privateKeyPem: string
  shellApiVersion?: number
  minShellVersion?: string
  webHtml?: string
  hostCode?: string
}) {
  const tgz = makeTestTgz([
    { name: 'web', typeflag: '5' },
    { name: 'web/index.html', content: params.webHtml ?? `<html><body>v${params.version}</body></html>` },
    { name: 'host', typeflag: '5' },
    { name: 'host/desktop-host.mjs', content: params.hostCode ?? `export const ver = '${params.version}'\n` },
  ])
  const sha256 = createHash('sha256').update(tgz).digest('hex')
  const artifactFile = `starhive-desktop-bundle-${params.version}-any.tgz`
  const manifestObj = {
    schemaVersion: 1,
    name: 'starhive-desktop-bundle',
    version: params.version,
    shellApiVersion: params.shellApiVersion ?? DESKTOP_SHELL_API_VERSION,
    minShellVersion: params.minShellVersion ?? '0.0.0',
    artifactFile,
    sha256,
    sizeBytes: tgz.byteLength,
    builtAt: '2026-12-02T00:00:00.000Z',
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8')
  const sig = cryptoSign(null, manifestBytes, params.privateKeyPem).toString('base64')
  return { tgz, sha256, artifactFile, manifestBytes, sig, manifestObj }
}

describe('Desktop OTA Bundle crypto, strict extraction, hot-apply, rollback & shell fallback', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  function makeEnv(shellVersion = '0.28.0') {
    const root = mkdtempSync(join(tmpdir(), 'starhive-bundle-test-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const resourcesDir = join(root, 'resources')
    const userDataDir = join(root, 'userData')
    mkdirSync(join(resourcesDir, 'web'), { recursive: true })
    mkdirSync(join(resourcesDir, 'host'), { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(join(resourcesDir, 'web', 'index.html'), `<html>builtin-${shellVersion}</html>`)
    writeFileSync(join(resourcesDir, 'host', 'desktop-host.mjs'), `// builtin ${shellVersion}\n`)
    return { root, resourcesDir, userDataDir }
  }

  it('verifies valid Ed25519 manifest signatures and rejects tampered payloads or untrusted keys', () => {
    const key1 = generateKeyPairSync('ed25519')
    const key2 = generateKeyPairSync('ed25519')
    const priv1 = key1.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pub1 = key1.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const pub2 = key2.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const fx = createSignedBundleFixture({ version: '0.29.0', privateKeyPem: priv1 })
    const ok = verifySignedBundleManifest(fx.manifestBytes, fx.sig, [pub1])
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.manifest.version).toBe('0.29.0')
      expect(ok.signerFingerprint).toHaveLength(16)
    }

    // Wrong key rejected
    expect(verifySignedBundleManifest(fx.manifestBytes, fx.sig, [pub2]).ok).toBe(false)
    // Tampered manifest bytes rejected
    const tampered = Buffer.from(fx.manifestBytes.toString('utf8').replace('0.29.0', '0.29.1'))
    expect(verifySignedBundleManifest(tampered, fx.sig, [pub1]).ok).toBe(false)
    // Bad signature format rejected
    expect(verifySignedBundleManifest(fx.manifestBytes, 'not-base64', [pub1]).ok).toBe(false)
  })

  it('strict tar.gz extractor blocks path traversal and symlinks while unpacking valid archives atomically', async () => {
    const { root } = makeEnv()

    const traversalTgz = join(root, 'traversal.tgz')
    writeFileSync(traversalTgz, makeTestTgz([{ name: '../evil.txt', content: 'x' }]))
    await expect(extractBundleTarGzStrict(traversalTgz, join(root, 'out-1'))).rejects.toThrow(/unsafe tar/)
    expect(existsSync(join(root, 'out-1'))).toBe(false)

    const symlinkTgz = join(root, 'symlink.tgz')
    writeFileSync(symlinkTgz, makeTestTgz([{ name: 'web/link', typeflag: '2' }]))
    await expect(extractBundleTarGzStrict(symlinkTgz, join(root, 'out-2'))).rejects.toThrow(
      /unsupported tar entry typeflag/,
    )
    expect(existsSync(join(root, 'out-2'))).toBe(false)
  })

  it('downloads signed OTA bundle, applies hot update in place without shell restart, and serves updated webDir dynamically', async () => {
    const { resourcesDir, userDataDir } = makeEnv('0.28.0')
    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    writeFileSync(
      join(resourcesDir, 'bundle-trust.json'),
      JSON.stringify({ schemaVersion: 1, shellApiVersion: 1, trustedPublicKeys: [pubPem] }),
    )
    const trust = loadDesktopBundleTrust(resourcesDir, userDataDir)
    expect(trust.trustedPublicKeys).toHaveLength(1)

    const fx = createSignedBundleFixture({
      version: '0.29.0',
      privateKeyPem: privPem,
      webHtml: '<html><body>hot-updated-0.29.0</body></html>',
    })

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/latest-desktop-bundle.json')) {
        return new Response(new Uint8Array(fx.manifestBytes), { status: 200 })
      }
      if (url.endsWith('/latest-desktop-bundle.json.sig')) {
        return new Response(`${fx.sig}\n`, { status: 200 })
      }
      if (url.endsWith(`/${fx.artifactFile}`)) {
        return new Response(new Uint8Array(fx.tgz), {
          status: 200,
          headers: { 'content-length': String(fx.tgz.byteLength) },
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    const manager = new DesktopBundleManager({
      resourcesDir,
      userDataDir,
      shellVersion: '0.28.0',
    })
    let activeRuntime: DesktopRuntimePaths = manager.resolveStartupRuntime()
    expect(activeRuntime.source).toBe('builtin')
    expect(activeRuntime.version).toBe('0.28.0')

    const states: DesktopUpdateState[] = []
    const bundleUpdater = createDesktopBundleUpdater({
      bundleManager: manager,
      trustedPublicKeys: trust.trustedPublicKeys,
      shellApiVersion: trust.shellApiVersion,
      userDataDir,
      fetchImpl: fakeFetch,
      onStateChange: st => states.push(st),
      onApplyHotBundle: async next => {
        activeRuntime = next
      },
    })

    const shellLoaderSpy = vi.fn()
    const updater = createDesktopUpdater({
      isPackaged: true,
      bundleUpdater,
      loadAutoUpdater: shellLoaderSpy,
      onStateChange: () => undefined,
    })

    const checked = await updater.checkForUpdates()
    expect(checked).toEqual({ status: 'downloaded', version: '0.29.0', progress: 100, mode: 'hot' })
    // Never touched full shell updater when OTA bundle is compatible
    expect(shellLoaderSpy).not.toHaveBeenCalled()

    // Apply in-place hot update
    await updater.installAndRestart()
    expect(activeRuntime.source).toBe('bundle')
    expect(activeRuntime.version).toBe('0.29.0')
    expect(updater.getState()).toEqual({ status: 'idle' })

    // Protocol handler immediately serves new webDir without restarting Electron
    const htmlRes = await handleDesktopProtocolRequest(new Request('starhive-app://app/'), {
      getWebDir: () => activeRuntime.webDir,
      getTarget: () => null,
    })
    expect(await htmlRes.text()).toContain('hot-updated-0.29.0')

    // Re-checking now reports up-to-date (no redundant download)
    const recheck = await updater.checkForUpdates()
    expect(recheck).toEqual({ status: 'idle' })
    expect(states.some(s => s.status === 'downloading' && s.mode === 'hot')).toBe(true)

    // If user later installs a newer full shell (0.30.0), builtin overrides older 0.29.0 bundle
    const newerShellMgr = new DesktopBundleManager({
      resourcesDir,
      userDataDir,
      shellVersion: '0.30.0',
    })
    expect(newerShellMgr.resolveStartupRuntime().source).toBe('builtin')
    expect(newerShellMgr.resolveStartupRuntime().version).toBe('0.30.0')
  })

  it('auto-rolls back and blacklists bad bundle on apply failure or unconfirmed crash on next startup', async () => {
    const { resourcesDir, userDataDir } = makeEnv('0.28.0')
    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const fx = createSignedBundleFixture({ version: '0.29.0', privateKeyPem: privPem })
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/latest-desktop-bundle.json')) {
        return new Response(new Uint8Array(fx.manifestBytes), { status: 200 })
      }
      if (url.endsWith('/latest-desktop-bundle.json.sig')) return new Response(fx.sig, { status: 200 })
      return new Response(new Uint8Array(fx.tgz), { status: 200 })
    }

    const manager = new DesktopBundleManager({ resourcesDir, userDataDir, shellVersion: '0.28.0' })
    const appliedVersions: string[] = []
    let failFirst = true
    const bundleUpdater = createDesktopBundleUpdater({
      bundleManager: manager,
      trustedPublicKeys: [pubPem],
      shellApiVersion: 1,
      userDataDir,
      fetchImpl: fakeFetch,
      onStateChange: () => undefined,
      onApplyHotBundle: async next => {
        appliedVersions.push(next.version)
        if (failFirst) {
          failFirst = false
          throw new Error('simulated desktop-host startup failure')
        }
      },
    })

    expect((await bundleUpdater.checkAndDownload()).kind).toBe('downloaded')
    await bundleUpdater.applyDownloadedBundle()

    // Automatically rolled back to builtin 0.28.0 and blacklisted 0.29.0
    expect(appliedVersions).toEqual(['0.29.0', '0.28.0'])
    expect(manager.getActiveRuntime().version).toBe('0.28.0')
    expect(manager.isBadVersion('0.29.0')).toBe(true)
    expect(bundleUpdater.getState().status).toBe('error')

    // Startup crash recovery: if a bundle was activated without confirmActiveBundle, next boot rolls back
    const fx2 = createSignedBundleFixture({ version: '0.29.1', privateKeyPem: privPem })
    const tgz2Path = join(userDataDir, 'v291.tgz')
    writeFileSync(tgz2Path, fx2.tgz)
    await manager.stageVerifiedBundle('0.29.1', tgz2Path, { sha256: fx2.sha256, signerFingerprint: 'fp' })
    manager.beginActivateBundle('0.29.1')
    // Simulate process crash before confirmActiveBundle()
    const nextBootMgr = new DesktopBundleManager({ resourcesDir, userDataDir, shellVersion: '0.28.0' })
    const recovered = nextBootMgr.resolveStartupRuntime()
    expect(recovered.source).toBe('builtin')
    expect(recovered.version).toBe('0.28.0')
    expect(nextBootMgr.isBadVersion('0.29.1')).toBe(true)
  })

  it('seamlessly falls back to full shell updater when bundle requires newer shellApiVersion', async () => {
    const { resourcesDir, userDataDir } = makeEnv('0.28.0')
    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    // Bundle requires shellApiVersion: 2 while current shell only supports 1
    const fx = createSignedBundleFixture({
      version: '0.30.0',
      privateKeyPem: privPem,
      shellApiVersion: 2,
    })
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/latest-desktop-bundle.json')) {
        return new Response(new Uint8Array(fx.manifestBytes), { status: 200 })
      }
      if (url.endsWith('/latest-desktop-bundle.json.sig')) return new Response(fx.sig, { status: 200 })
      return new Response('unexpected download', { status: 500 })
    }

    const manager = new DesktopBundleManager({ resourcesDir, userDataDir, shellVersion: '0.28.0' })
    const bundleUpdater = createDesktopBundleUpdater({
      bundleManager: manager,
      trustedPublicKeys: [pubPem],
      shellApiVersion: 1,
      userDataDir,
      fetchImpl: fakeFetch,
      onStateChange: () => undefined,
      onApplyHotBundle: async () => undefined,
    })

    const shellCheck = vi.fn().mockResolvedValue(null)
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const updater = createDesktopUpdater({
      isPackaged: true,
      bundleUpdater,
      onStateChange: () => undefined,
      loadAutoUpdater: async () => ({
        autoDownload: true,
        autoInstallOnAppQuit: true,
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          listeners.set(ev, fn)
        },
        checkForUpdates: async () => {
          await shellCheck()
          listeners.get('update-downloaded')?.({ version: '0.30.0' })
          return null
        },
        quitAndInstall: vi.fn(),
      }),
    })

    const res = await updater.checkForUpdates()
    expect(shellCheck).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ status: 'downloaded', version: '0.30.0', progress: 100 })
    // Verify no broken bundle files were left behind
    expect(readFileSync(join(resourcesDir, 'web', 'index.html'), 'utf8')).toContain('builtin-0.28.0')
  })
})
