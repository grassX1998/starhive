import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { DesktopBundleManager } from './bundleManager.js'
import { createMacSelfUpdater, EXPECTED_MAC_BUNDLE_ID } from './macSelfUpdater.js'
import { createDesktopUpdater, type DesktopUpdaterOptions } from './updater.js'
import { inspectZipArchiveSecurity, isSafeZipEntryPath } from './updateUtils.js'

interface ZipSpecEntry {
  name: string
  content: Buffer
  unixMode: number
}

function buildZip(entries: ZipSpecEntry[], options?: { preamble?: Buffer; zip64?: boolean }): Buffer {
  const preamble = options?.preamble ?? Buffer.alloc(0)
  const localRecords: Buffer[] = []
  const cdRecords: Buffer[] = []
  let offset = preamble.byteLength

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(entry.content.byteLength, 18)
    local.writeUInt32LE(entry.content.byteLength, 22)
    local.writeUInt16LE(nameBuf.byteLength, 26)
    const localRec = Buffer.concat([local, nameBuf, entry.content])
    localRecords.push(localRec)

    let extra = Buffer.alloc(0)
    let compSize32 = entry.content.byteLength
    let uncompSize32 = entry.content.byteLength
    let localOffset32 = offset
    if (options?.zip64 === true) {
      compSize32 = 0xffffffff
      uncompSize32 = 0xffffffff
      localOffset32 = 0xffffffff
      extra = Buffer.alloc(4 + 24)
      extra.writeUInt16LE(0x0001, 0)
      extra.writeUInt16LE(24, 2)
      extra.writeBigUInt64LE(BigInt(entry.content.byteLength), 4)
      extra.writeBigUInt64LE(BigInt(entry.content.byteLength), 12)
      extra.writeBigUInt64LE(BigInt(offset), 20)
    }

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE((3 << 8) | 20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt32LE(compSize32, 20)
    cd.writeUInt32LE(uncompSize32, 24)
    cd.writeUInt16LE(nameBuf.byteLength, 28)
    cd.writeUInt16LE(extra.byteLength, 30)
    cd.writeUInt32LE((entry.unixMode << 16) >>> 0, 38)
    cd.writeUInt32LE(localOffset32, 42)
    cdRecords.push(Buffer.concat([cd, nameBuf, extra]))
    offset += localRec.byteLength
  }

  const cdBuf = Buffer.concat(cdRecords)
  const cdOffset = offset
  if (options?.zip64 === true) {
    const z64EocdOffset = cdOffset + cdBuf.byteLength
    const z64Eocd = Buffer.alloc(56)
    z64Eocd.writeUInt32LE(0x06064b50, 0)
    z64Eocd.writeBigUInt64LE(44n, 4)
    z64Eocd.writeUInt16LE(45, 12)
    z64Eocd.writeUInt16LE(45, 14)
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 24)
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 32)
    z64Eocd.writeBigUInt64LE(BigInt(cdBuf.byteLength), 40)
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48)

    const z64Loc = Buffer.alloc(20)
    z64Loc.writeUInt32LE(0x07064b50, 0)
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8)
    z64Loc.writeUInt32LE(1, 16)

    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0xffff, 8)
    eocd.writeUInt16LE(0xffff, 10)
    eocd.writeUInt32LE(0xffffffff, 12)
    eocd.writeUInt32LE(0xffffffff, 16)
    return Buffer.concat([preamble, ...localRecords, cdBuf, z64Eocd, z64Loc, eocd])
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.byteLength, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  return Buffer.concat([preamble, ...localRecords, cdBuf, eocd])
}

describe('Batch 6 Desktop security & stability fixes', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('P1-33: inspectZipArchiveSecurity fails closed on non-ZIP, leading preamble, dot segments, APFS case-insensitive symlink traversal, and supports ZIP64', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-zip-sec-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    // Reject '.' segments
    expect(isSafeZipEntryPath('./Starhive.app/Contents/Info.plist')).toBe(false)
    expect(isSafeZipEntryPath('Starhive.app/./Contents/Info.plist')).toBe(false)

    // 1. Fail closed on non-ZIP / garbage
    const fakePath = join(dir, 'not-a-zip.zip')
    writeFileSync(fakePath, Buffer.from('not a real zip archive payload'))
    expect(() => inspectZipArchiveSecurity(fakePath)).toThrow(/格式无效/)

    // 2. Leading preamble bytes before a ZIP archive must NOT bypass central directory checks
    const sfxEvilPath = join(dir, 'sfx-evil.zip')
    writeFileSync(
      sfxEvilPath,
      buildZip(
        [{ name: 'Starhive.app/Contents/evil', content: Buffer.from('/etc/passwd'), unixMode: 0o120777 }],
        { preamble: Buffer.from('#!/bin/sh\necho sfx\n') },
      ),
    )
    expect(() => inspectZipArchiveSecurity(sfxEvilPath)).toThrow(/绝对符号链接/)

    // 3. APFS case-insensitive symlink traversal: Link vs link/payload
    const caseEvilPath = join(dir, 'case-symlink.zip')
    writeFileSync(
      caseEvilPath,
      buildZip([
        { name: 'Starhive.app/Contents/Link', content: Buffer.from('Resources'), unixMode: 0o120777 },
        { name: 'Starhive.app/Contents/link/pwn.txt', content: Buffer.from('x'), unixMode: 0o100644 },
      ]),
    )
    expect(() => inspectZipArchiveSecurity(caseEvilPath)).toThrow(/经由符号链接写入/)

    // 4. ZIP64 safe & unsafe archives
    const zip64SafePath = join(dir, 'zip64-safe.zip')
    writeFileSync(
      zip64SafePath,
      buildZip(
        [{ name: 'Starhive.app/Contents/Info.plist', content: Buffer.from('<plist/>'), unixMode: 0o100644 }],
        { zip64: true },
      ),
    )
    expect(() => inspectZipArchiveSecurity(zip64SafePath)).not.toThrow()

    const zip64EvilPath = join(dir, 'zip64-evil.zip')
    writeFileSync(
      zip64EvilPath,
      buildZip(
        [{ name: 'Starhive.app/Contents/badlink', content: Buffer.from('../../../etc/passwd'), unixMode: 0o120777 }],
        { zip64: true },
      ),
    )
    expect(() => inspectZipArchiveSecurity(zip64EvilPath)).toThrow(/越界/)
  })

  it('P2-19: rollbackActiveBundle(expectedVersion) prevents double rollback from blacklisting previous healthy version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-bundle-rb-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const resourcesDir = join(dir, 'resources')
    mkdirSync(join(resourcesDir, 'web'), { recursive: true })
    mkdirSync(join(resourcesDir, 'host'), { recursive: true })
    writeFileSync(join(resourcesDir, 'host', 'desktop-host.mjs'), '// builtin')

    const mgr = new DesktopBundleManager({
      userDataDir: dir,
      resourcesDir,
      shellVersion: '0.30.0',
    })

    const installVersion = (ver: string) => {
      const verDir = join(dir, 'bundles', 'versions', ver)
      mkdirSync(join(verDir, 'web'), { recursive: true })
      mkdirSync(join(verDir, 'host'), { recursive: true })
      writeFileSync(join(verDir, 'host', 'desktop-host.mjs'), `// ${ver}`)
      writeFileSync(join(verDir, 'web', 'index.html'), '<html></html>')
      writeFileSync(
        join(verDir, 'bundle-meta.json'),
        JSON.stringify({ version: ver, minShellApiVersion: 1, sha256: 'a'.repeat(64), installedAt: new Date().toISOString() }),
      )
    }

    installVersion('0.31.0')

    // Activate healthy 0.31.0 and confirm it
    mgr.beginActivateBundle('0.31.0')
    mgr.confirmActiveBundle()
    expect(mgr.getActiveRuntime().version).toBe('0.31.0')

    // Attempt invalid version does not mutate state
    expect(() => mgr.beginActivateBundle('0.99.0')).toThrow()
    expect(mgr.getActiveRuntime().version).toBe('0.31.0')

    // Install & activate broken 0.32.0, then trigger concurrent double rollback for 0.32.0
    installVersion('0.32.0')
    mgr.beginActivateBundle('0.32.0')
    const first = mgr.rollbackActiveBundle('0.32.0')
    expect(first?.version).toBe('0.31.0')
    const second = mgr.rollbackActiveBundle('0.32.0')
    expect(second).toBeNull()

    // 0.31.0 must remain active and NOT blacklisted
    expect(mgr.getActiveRuntime().version).toBe('0.31.0')
    expect(mgr.isBadVersion('0.32.0')).toBe(true)
    expect(mgr.isBadVersion('0.31.0')).toBe(false)
  })

  it('P2-19: createDesktopUpdater coalesces concurrent ensureInit calls and recovers after transient loader failure', async () => {
    let calls = 0
    let releaseFirst!: () => void
    const fakeAutoUpdater: NonNullable<Awaited<ReturnType<NonNullable<DesktopUpdaterOptions['loadAutoUpdater']>>>> = {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      on: vi.fn(),
      checkForUpdates: vi.fn(async () => ({})),
      quitAndInstall: vi.fn(),
    } as unknown as NonNullable<Awaited<ReturnType<NonNullable<DesktopUpdaterOptions['loadAutoUpdater']>>>>

    const loader = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        await new Promise<void>(r => {
          releaseFirst = r
        })
        throw new Error('transient load failure')
      }
      return fakeAutoUpdater
    })

    const updater = createDesktopUpdater({
      isPackaged: true,
      platform: 'win32',
      onStateChange: () => undefined,
      loadAutoUpdater: loader,
    })

    // Two concurrent checks share the single in-flight init promise
    const p1 = updater.checkForUpdates()
    const p2 = updater.checkForUpdates()
    releaseFirst()
    const [s1, s2] = await Promise.all([p1, p2])
    expect(calls).toBe(1)
    expect(s1.status).toBe('error')
    expect(s2.status).toBe('error')

    // Subsequent check retries initialization instead of staying permanently stuck
    const recovered = await updater.checkForUpdates()
    expect(calls).toBe(2)
    expect(recovered.status).toBe('checking')
    expect(fakeAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('P2-19: macSelfUpdater preserves valid Developer ID signature instead of overwriting with ad-hoc codesign', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-mac-devid-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const zipBytes = buildZip([
      { name: 'Starhive.app/Contents/Info.plist', content: Buffer.from('<plist/>'), unixMode: 0o100644 },
    ])
    const sha512 = createHash('sha512').update(zipBytes).digest('base64')
    const yml = [
      'version: 0.45.0',
      'files:',
      '  - url: Starhive-0.45.0-mac-arm64.zip',
      `    sha512: ${sha512}`,
      `    size: ${String(zipBytes.byteLength)}`,
    ].join('\n')

    const commands: Array<{ file: string; args: string[] }> = []
    let exited = false
    const updater = createMacSelfUpdater({
      currentVersion: '0.44.0',
      arch: 'arm64',
      userDataDir: dir,
      execPath: '/Applications/Starhive.app/Contents/MacOS/Starhive',
      onStateChange: () => undefined,
      exitApp: () => {
        exited = true
      },
      fetchImpl: async input => {
        if (String(input).endsWith('latest-mac.yml')) return new Response(yml, { status: 200 })
        return new Response(new Uint8Array(zipBytes), { status: 200, headers: { 'content-length': String(zipBytes.byteLength) } })
      },
      isWritableDir: () => true,
      runCommand: async (file, args) => {
        commands.push({ file, args })
        if (file === 'unzip') return { stdout: 'Starhive.app/Contents/Info.plist\n', stderr: '' }
        if (file === 'ditto') {
          const stageDir = args[2]!
          mkdirSync(join(stageDir, 'Starhive.app', 'Contents'), { recursive: true })
          writeFileSync(join(stageDir, 'Starhive.app', 'Contents', 'Info.plist'), '<plist/>')
        }
        if (file === 'plutil') return { stdout: `${EXPECTED_MAC_BUNDLE_ID}\n`, stderr: '' }
        if (file === 'codesign' && args[0] === '-dv') {
          return { stdout: '', stderr: 'Authority=Developer ID Application: Starhive Inc (TEAM123456)\n' }
        }
        return { stdout: '', stderr: '' }
      },
      spawnDetached: () => undefined,
    })

    expect((await updater.checkForUpdates()).status).toBe('downloaded')
    await updater.installAndRestart()
    expect(exited).toBe(true)
    const codesignCalls = commands.filter(c => c.file === 'codesign')
    expect(codesignCalls.some(c => c.args.includes('--verify'))).toBe(true)
    expect(codesignCalls.some(c => c.args.includes('--sign'))).toBe(false)
  })
})
