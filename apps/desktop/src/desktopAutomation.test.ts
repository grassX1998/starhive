import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { DesktopIdentityVault } from './identityVault.js'
import type { AttachedLocalBrokerHandle, LocalBrokerProbeResult } from './localBrokerProbe.js'
import {
  buildMacApplyUpdateScript,
  compareSemver,
  createMacSelfUpdater,
  parseLatestMacYml,
  resolveMacAppBundlePath,
} from './macSelfUpdater.js'
import { DesktopPreferencesStore } from './preferences.js'
import { bootstrapDesktopBackend } from './startup.js'
import type { DesktopUpdateState, SafeStorageLike } from './types.js'
import { createDesktopUpdater } from './updater.js'

function makeDummyHandle(): AttachedLocalBrokerHandle {
  return {
    target: {
      port: 8443,
      origin: 'https://127.0.0.1:8443',
      wsOrigin: 'ws://127.0.0.1:9999',
      wsPort: 9999,
      mode: 'attached',
      cookieHeader: 'starhive_session=tok',
      wsCookieHeader: 'starhive_desktop_session=sec',
      backendProtocol: 'https:',
      serverPin: 'sha256//test',
    },
    close: async () => undefined,
  }
}

describe('Desktop auto-attach local broker & macOS unsigned self-updater', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('DesktopPreferencesStore persists preferences atomically and recovers gracefully from corrupt JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-prefs-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const store = new DesktopPreferencesStore(dir)
    expect(store.load()).toEqual({ autoAttachLocalBroker: true })

    const updated = store.update({
      preferredMode: 'attached',
      localBrokerRoot: '/Users/demo/.local/share/starhive-broker2',
    })
    expect(updated).toEqual({
      autoAttachLocalBroker: true,
      preferredMode: 'attached',
      localBrokerRoot: '/Users/demo/.local/share/starhive-broker2',
    })
    expect(store.load()).toEqual(updated)

    writeFileSync(store.filePath, '{corrupt json', 'utf8')
    expect(store.load()).toEqual({ autoAttachLocalBroker: true })
  })

  it('bootstrapDesktopBackend auto-attaches local broker on fresh/reinstalled macOS, retries when previously attached, and respects paired preference', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-startup-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const prefsStore = new DesktopPreferencesStore(dir)

    // 1. Fresh install / reinstall without paired identity -> auto-attach local broker immediately
    const onAttached = vi.fn().mockResolvedValue(undefined)
    const startEmbeddedHost = vi.fn().mockResolvedValue(undefined)
    const attachLocalBroker = vi.fn().mockResolvedValue(makeDummyHandle())
    const probeOnline: LocalBrokerProbeResult = {
      available: true,
      brokerRoot: '/Users/demo/.local/share/starhive-broker2',
      endpoint: '/Users/demo/.local/share/starhive-broker2/state/control.sock',
      deviceId: 'dev_mac_1',
    }

    const res1 = await bootstrapDesktopBackend({
      prefsStore,
      probeLocalBroker: async () => probeOnline,
      attachLocalBroker,
      hasPairedIdentity: () => false,
      startEmbeddedHost,
      onAttached,
      sleep: async () => undefined,
    })
    expect(res1.mode).toBe('attached')
    expect(attachLocalBroker).toHaveBeenCalledTimes(1)
    expect(onAttached).toHaveBeenCalledTimes(1)
    expect(startEmbeddedHost).not.toHaveBeenCalled()
    expect(prefsStore.load().preferredMode).toBe('attached')

    // 2. Previously attached mode retries when broker daemon starts slightly later
    let probeCount = 0
    const res2 = await bootstrapDesktopBackend({
      prefsStore,
      probeLocalBroker: async () => {
        probeCount += 1
        return probeCount >= 3
          ? probeOnline
          : { available: false, brokerRoot: probeOnline.brokerRoot, endpoint: probeOnline.endpoint }
      },
      attachLocalBroker,
      hasPairedIdentity: () => true,
      startEmbeddedHost,
      onAttached,
      sleep: async () => undefined,
    })
    expect(res2.mode).toBe('attached')
    expect(probeCount).toBe(3)

    // 3. Attach failure falls back gracefully to embedded host
    const res3 = await bootstrapDesktopBackend({
      prefsStore,
      probeLocalBroker: async () => probeOnline,
      attachLocalBroker: async () => {
        throw new Error('local broker restarting')
      },
      hasPairedIdentity: () => false,
      startEmbeddedHost,
      onAttached,
      sleep: async () => undefined,
    })
    expect(res3.mode).toBe('host')
    expect(res3.attachError).toContain('local broker restarting')
    expect(startEmbeddedHost).toHaveBeenCalledTimes(1)

    // 4. Respects paired remote client preference when identity is present
    prefsStore.update({ preferredMode: 'paired' })
    startEmbeddedHost.mockClear()
    attachLocalBroker.mockClear()
    const res4 = await bootstrapDesktopBackend({
      prefsStore,
      probeLocalBroker: async () => probeOnline,
      attachLocalBroker,
      hasPairedIdentity: () => true,
      startEmbeddedHost,
      onAttached,
      sleep: async () => undefined,
    })
    expect(res4.mode).toBe('host')
    expect(attachLocalBroker).not.toHaveBeenCalled()
    expect(startEmbeddedHost).toHaveBeenCalledTimes(1)
  })

  it('DesktopIdentityVault.tryLoad swallows Keychain unlock failure after unsigned macOS reinstall', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-vault-tryload-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const failingStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: () => Buffer.from('cipher'),
      decryptString: () => {
        throw new Error('Keychain access denied after re-sign')
      },
    }
    const vault = new DesktopIdentityVault(dir, failingStorage)
    mkdirSync(join(dir, 'workspace'), { recursive: true })
    writeFileSync(vault.encryptedPath, Buffer.from('cipher'))

    const result = vault.tryLoad()
    expect(result.identity).toBeUndefined()
    expect(result.unlockError).toContain('Keychain access denied')
  })

  it('parses latest-mac.yml for arm64/x64, compares SemVer, validates bundle path, and rejects traversal filenames', () => {
    expect(compareSemver('0.26.0', '0.25.1')).toBeGreaterThan(0)
    expect(compareSemver('0.25.1', '0.25.1')).toBe(0)
    expect(compareSemver('0.25.0-rc.1', '0.25.0')).toBeLessThan(0)
    expect(compareSemver('0.25.0', '0.25.0-rc.1')).toBeGreaterThan(0)

    const yml = [
      'version: 0.27.0',
      'files:',
      '  - url: Starhive-0.27.0-mac-arm64.zip',
      '    sha512: ARM64HASH==',
      '    size: 1024',
      '  - url: Starhive-0.27.0-mac-x64.zip',
      '    sha512: X64HASH==',
      '    size: 2048',
      '  - url: Starhive-0.27.0-mac-arm64.dmg',
      '    sha512: DMGHASH==',
      'path: Starhive-0.27.0-mac-x64.zip',
    ].join('\n')

    const arm = parseLatestMacYml(yml, 'arm64')
    expect(arm).toMatchObject({
      version: '0.27.0',
      fileName: 'Starhive-0.27.0-mac-arm64.zip',
      sha512: 'ARM64HASH==',
      downloadUrl:
        'https://github.com/grassX1998/starhive/releases/download/v0.27.0/Starhive-0.27.0-mac-arm64.zip',
    })

    const x64 = parseLatestMacYml(yml, 'x64')
    expect(x64?.fileName).toBe('Starhive-0.27.0-mac-x64.zip')

    const badYml = 'version: 0.27.0\nfiles:\n  - url: ../evil-arm64.zip\n    sha512: ABC==\n'
    expect(parseLatestMacYml(badYml, 'arm64')).toBeNull()

    expect(resolveMacAppBundlePath('/Applications/Starhive.app/Contents/MacOS/Starhive')).toBe(
      '/Applications/Starhive.app',
    )
    expect(resolveMacAppBundlePath('/usr/local/bin/node')).toBeNull()
  })

  it('macSelfUpdater downloads, verifies SHA-512, rejects tampering, and runs atomic ditto + ad-hoc codesign + detached swap script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-mac-upd-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const zipBytes = Buffer.from('PK-FAKE-STARHIVE-MAC-ZIP-PAYLOAD-0.27.0')
    const validSha512 = createHash('sha512').update(zipBytes).digest('base64')
    const yml = [
      'version: 0.27.0',
      'files:',
      '  - url: Starhive-0.27.0-mac-arm64.zip',
      `    sha512: ${validSha512}`,
      `    size: ${String(zipBytes.byteLength)}`,
    ].join('\n')

    const states: DesktopUpdateState[] = []
    const commands: Array<{ file: string; args: string[] }> = []
    let spawnedScript = ''
    let stoppedBeforeExit = false
    let exited = false

    const fakeFetch: typeof fetch = async input => {
      const url = String(input)
      if (url.endsWith('latest-mac.yml')) {
        return new Response(yml, { status: 200 })
      }
      return new Response(zipBytes, {
        status: 200,
        headers: { 'content-length': String(zipBytes.byteLength) },
      })
    }

    const updater = createMacSelfUpdater({
      currentVersion: '0.25.1',
      arch: 'arm64',
      userDataDir: dir,
      execPath: '/Applications/Starhive.app/Contents/MacOS/Starhive',
      onStateChange: s => states.push(s),
      onBeforeInstall: async () => {
        stoppedBeforeExit = true
      },
      exitApp: () => {
        expect(stoppedBeforeExit).toBe(true)
        exited = true
      },
      fetchImpl: fakeFetch,
      isWritableDir: () => true,
      runCommand: async (file, args) => {
        commands.push({ file, args })
        if (file === 'ditto') {
          const stageDir = args[2]!
          mkdirSync(join(stageDir, 'Starhive.app', 'Contents'), { recursive: true })
          writeFileSync(join(stageDir, 'Starhive.app', 'Contents', 'Info.plist'), '<plist/>')
        }
        return { stdout: '', stderr: '' }
      },
      spawnDetached: scriptPath => {
        spawnedScript = scriptPath
      },
    })

    const checked = await updater.checkForUpdates()
    expect(checked).toEqual({ status: 'downloaded', version: '0.27.0', progress: 100 })
    expect(states.map(s => s.status)).toContain('downloading')

    await updater.installAndRestart()
    expect(exited).toBe(true)
    expect(commands.map(c => c.file)).toEqual(['ditto', 'xattr', 'codesign'])
    expect(existsSync(spawnedScript)).toBe(true)
    const scriptText = readFileSync(spawnedScript, 'utf8')
    expect(scriptText).toContain('/Applications/Starhive.app')
    expect(scriptText).toContain('xattr -dr com.apple.quarantine')
    expect(scriptText).toContain('open -n')

    // Rejects SHA-512 mismatch without writing final zip
    const tamperedDir = mkdtempSync(join(tmpdir(), 'starhive-mac-bad-'))
    cleanups.push(() => rmSync(tamperedDir, { recursive: true, force: true }))
    const badUpdater = createMacSelfUpdater({
      currentVersion: '0.25.1',
      arch: 'arm64',
      userDataDir: tamperedDir,
      execPath: '/Applications/Starhive.app/Contents/MacOS/Starhive',
      onStateChange: () => undefined,
      exitApp: () => undefined,
      fetchImpl: async input => {
        const url = String(input)
        if (url.endsWith('latest-mac.yml')) return new Response(yml, { status: 200 })
        return new Response(Buffer.from('TAMPERED-BYTES'), { status: 200 })
      },
    })
    const badState = await badUpdater.checkForUpdates()
    expect(badState.status).toBe('error')
    expect(badState.error).toContain('SHA-512')

    // Rejects read-only DMG mount path
    const dmgUpdater = createMacSelfUpdater({
      currentVersion: '0.25.1',
      arch: 'arm64',
      userDataDir: dir,
      execPath: '/Volumes/Starhive 0.25.1-arm64/Starhive.app/Contents/MacOS/Starhive',
      onStateChange: () => undefined,
      exitApp: () => undefined,
      fetchImpl: fakeFetch,
    })
    await dmgUpdater.checkForUpdates()
    await dmgUpdater.installAndRestart()
    expect(dmgUpdater.getState().status).toBe('error')
    expect(dmgUpdater.getState().error).toContain('/Applications')

    // Sanity check script quoting helper
    const quotedScript = buildMacApplyUpdateScript({
      oldPid: 1234,
      stagedAppPath: "/tmp/it's/Starhive.app",
      targetAppPath: '/Applications/Starhive.app',
      stageDir: '/tmp/stage',
      zipPath: '/tmp/a.zip',
      scriptPath: '/tmp/run.sh',
    })
    expect(quotedScript).toContain("STAGED_APP='/tmp/it'\\''s/Starhive.app'")
  })

  it('createDesktopUpdater selects macSelfUpdater on unsigned darwin and triggers scheduled auto-check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-upd-auto-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const checkMock = vi.fn().mockResolvedValue({ status: 'downloaded', version: '0.28.0', progress: 100 })
    const installMock = vi.fn().mockResolvedValue(undefined)
    let stateCb: ((s: DesktopUpdateState) => void) | null = null

    const updater = createDesktopUpdater({
      isPackaged: true,
      platform: 'darwin',
      arch: 'arm64',
      currentVersion: '0.25.1',
      userDataDir: dir,
      execPath: '/Applications/Starhive.app/Contents/MacOS/Starhive',
      exitApp: () => undefined,
      initialDelayMs: 10,
      checkIntervalMs: 60_000,
      onStateChange: () => undefined,
      isDeveloperIdSigned: async () => false,
      macSelfUpdaterFactory: opts => {
        stateCb = opts.onStateChange
        return {
          getState: () => ({ status: 'downloaded', version: '0.28.0', progress: 100 }),
          checkForUpdates: async () => {
            const st: DesktopUpdateState = { status: 'downloaded', version: '0.28.0', progress: 100 }
            stateCb?.(st)
            return checkMock()
          },
          installAndRestart: installMock,
        }
      },
    })

    updater.startAutoCheck()
    await new Promise(resolve => setTimeout(resolve, 60))
    updater.stopAutoCheck()

    expect(checkMock).toHaveBeenCalledTimes(1)
    expect(updater.getState()).toMatchObject({ status: 'downloaded', version: '0.28.0' })
    await updater.installAndRestart()
    expect(installMock).toHaveBeenCalledTimes(1)
  })
})
