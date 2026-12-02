import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import builderConfig from '../apps/desktop/electron-builder.config.mjs'
import { assembleReleaseBundle } from './assemble-release-bundle.mjs'
import {
  SUPPORTED_DESKTOP_TARGETS,
  buildElectronBuilderEnv,
  isAllowedDesktopReleaseFile,
  parseDesktopBuildArgs,
  resolveElectronBuilderArgs,
} from './build-desktop.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')

describe('M7: Desktop release builder, release-bundle assembler & multi-platform pipeline policy', () => {
  const cleanups = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('real Node ESM CLI entrypoints (--help) link and execute cleanly with zero export errors', () => {
    for (const script of [
      'scripts/build-desktop.mjs',
      'scripts/build-android.mjs',
      'scripts/assemble-release-bundle.mjs',
    ]) {
      const out = execFileSync(process.execPath, [join(repoRoot, script), '--help'], {
        encoding: 'utf8',
      })
      expect(out).toContain('Usage:')
    }
  })

  it('accepts mac/mac-arm64/mac-x64/win-x64, rejects Linux desktop targets, and filters debug yml', () => {
    expect(SUPPORTED_DESKTOP_TARGETS).toEqual(['mac', 'mac-arm64', 'mac-x64', 'win-x64'])

    const macUnified = parseDesktopBuildArgs([
      '--target',
      'mac',
      '--version',
      'v0.27.0',
      '--out',
      'dist/mac',
      '--unsigned',
    ])
    expect(macUnified).toEqual({
      target: 'mac',
      version: '0.27.0',
      out: 'dist/mac',
      unsigned: true,
      skipWebBuild: false,
    })

    expect(() => parseDesktopBuildArgs(['--target', 'linux'])).toThrow(/Linux desktop app is unsupported/)
    expect(() => parseDesktopBuildArgs(['--target', 'linux-x64'])).toThrow(/Linux desktop app is unsupported/)
    expect(() => parseDesktopBuildArgs(['--target', 'android'])).toThrow(/unsupported --target/)
    expect(() => parseDesktopBuildArgs(['--version', '0.27.0'])).toThrow(/--target is required/)
    expect(() => parseDesktopBuildArgs(['--target', 'win-x64', '--version', 'bad'])).toThrow(
      /invalid --version/,
    )

    // Strict installer & update-metadata whitelist (rejects builder-debug.yml)
    expect(isAllowedDesktopReleaseFile('Starhive-0.27.0-mac-arm64.dmg')).toBe(true)
    expect(isAllowedDesktopReleaseFile('latest-mac.yml')).toBe(true)
    expect(isAllowedDesktopReleaseFile('latest.yml')).toBe(true)
    expect(isAllowedDesktopReleaseFile('builder-debug.yml')).toBe(false)
    expect(isAllowedDesktopReleaseFile('builder-effective-config.yaml')).toBe(false)
  })

  it('generates exact electron-builder arguments for unified mac, single-arch mac, and Windows targets', () => {
    const unified = resolveElectronBuilderArgs('mac', '0.27.0')
    expect(unified).toContain('--mac')
    expect(unified).toContain('--arm64')
    expect(unified).toContain('--x64')
    expect(resolveElectronBuilderArgs('mac-arm64', '0.27.0')).toContain('--arm64')
    expect(resolveElectronBuilderArgs('mac-x64', '0.27.0')).toContain('--x64')
    expect(resolveElectronBuilderArgs('win-x64', '0.27.0')).toContain('--win')
    expect(resolveElectronBuilderArgs('win-x64', '0.27.0')).toContain(
      '--config.extraMetadata.version=0.27.0',
    )

    // Empty secret env vars (e.g. CSC_LINK="" from GitHub Actions) must be stripped so electron-builder never resolves "" to cwd
    const unsignedEnv = buildElectronBuilderEnv(
      {
        PATH: '/usr/bin',
        CSC_LINK: '',
        CSC_KEY_PASSWORD: '   ',
        APPLE_ID: 'ci@example.com',
        APPLE_TEAM_ID: 'TEAM123',
      },
      true,
    )
    expect(unsignedEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false')
    expect('CSC_LINK' in unsignedEnv).toBe(false)
    expect('CSC_KEY_PASSWORD' in unsignedEnv).toBe(false)
    expect('APPLE_ID' in unsignedEnv).toBe(false)
    expect('APPLE_TEAM_ID' in unsignedEnv).toBe(false)
    expect(unsignedEnv.PATH).toBe('/usr/bin')

    const signedEnv = buildElectronBuilderEnv(
      { CSC_LINK: 'base64cert', CSC_KEY_PASSWORD: '', APPLE_ID: '  ' },
      false,
    )
    expect(signedEnv.CSC_LINK).toBe('base64cert')
    expect('CSC_KEY_PASSWORD' in signedEnv).toBe(false)
    expect('APPLE_ID' in signedEnv).toBe(false)
  })

  it('assembleReleaseBundle merges POSIX+Windows release-index.json, verifies 4-platform completeness, and rejects filename collisions', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-assemble-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const inDir = join(tmp, 'artifacts')
    const outDir = join(tmp, 'bundle')

    const posixDir = join(inDir, 'release-node-posix')
    const winNodeDir = join(inDir, 'release-node-win')
    const macDir = join(inDir, 'release-desktop-mac')
    const winDeskDir = join(inDir, 'release-desktop-win-x64')
    const androidDir = join(inDir, 'release-android-arm64')
    for (const d of [posixDir, winNodeDir, macDir, winDeskDir, androidDir]) {
      mkdirSync(d, { recursive: true })
    }

    const pubPem = '-----BEGIN PUBLIC KEY-----\nTESTKEY\n-----END PUBLIC KEY-----\n'
    writeFileSync(join(posixDir, 'release-signing.pub.pem'), pubPem)
    writeFileSync(join(winNodeDir, 'release-signing.pub.pem'), pubPem)
    writeFileSync(
      join(posixDir, 'release-index.json'),
      JSON.stringify({
        schemaVersion: 1,
        releaseVersion: '0.27.0',
        signerFingerprint: 'fp-1',
        artifacts: [
          { kind: 'broker', platform: 'linux-x64', version: '0.27.0' },
          { kind: 'launcher', platform: 'any', version: '0.27.0' },
        ],
      }),
    )
    writeFileSync(
      join(winNodeDir, 'release-index.json'),
      JSON.stringify({
        schemaVersion: 1,
        releaseVersion: '0.27.0',
        signerFingerprint: 'fp-1',
        artifacts: [{ kind: 'broker', platform: 'win32-x64', version: '0.27.0' }],
      }),
    )

    writeFileSync(join(posixDir, 'starhive-broker-0.27.0-linux-x64.tgz'), 'lx')
    writeFileSync(join(posixDir, 'starhive-broker-0.27.0-darwin-arm64.tgz'), 'da')
    writeFileSync(join(posixDir, 'starhive-broker-0.27.0-darwin-x64.tgz'), 'dx')
    writeFileSync(join(posixDir, 'starhive-launcher-0.27.0-any.tgz'), 'la')
    writeFileSync(join(winNodeDir, 'starhive-broker-0.27.0-win32-x64.tgz'), 'wx')
    writeFileSync(join(macDir, 'Starhive-0.27.0-mac-arm64.dmg'), 'm1')
    writeFileSync(join(macDir, 'Starhive-0.27.0-mac-x64.dmg'), 'm2')
    writeFileSync(join(macDir, 'latest-mac.yml'), 'version: 0.27.0\n')
    writeFileSync(join(winDeskDir, 'Starhive-Setup-0.27.0-win-x64.exe'), 'w1')
    writeFileSync(join(winDeskDir, 'latest.yml'), 'version: 0.27.0\n')
    writeFileSync(join(androidDir, 'Starhive-0.27.0-android-arm64.apk'), 'a1')
    writeFileSync(join(androidDir, 'Starhive-0.27.0-android-arm64.apk.sha256'), 'abc  apk\n')

    const res = await assembleReleaseBundle({
      inDir,
      outDir,
      version: '0.27.0',
      requireFullMatrix: true,
    })
    expect(res.files).toContain('release-index.json')
    expect(res.files).toContain('release-signing.pub.pem')
    const mergedIndex = JSON.parse(readFileSync(join(outDir, 'release-index.json'), 'utf8'))
    expect(mergedIndex.artifacts).toHaveLength(3)

    // Filename collision (e.g. duplicate latest-mac.yml) must throw immediately
    writeFileSync(join(winDeskDir, 'latest-mac.yml'), 'collision')
    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.27.0', requireFullMatrix: true }),
    ).rejects.toThrow(/Duplicate release asset filename collision: latest-mac\.yml/)
  })

  it('electron-builder config and release workflow enforce macOS+Windows desktop, least privilege & Linux Hub-only policy', () => {
    expect(builderConfig.mac).toBeDefined()
    expect(builderConfig.afterPack).toBe('./scripts/after-pack.mjs')
    expect(builderConfig.win).toBeDefined()
    expect('linux' in builderConfig).toBe(false)
    expect(builderConfig.publish[0].owner).toBe('grassX1998')
    expect(builderConfig.publish[0].repo).toBe('starhive')

    const workflow = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(workflow).toContain('build-node-linux:')
    expect(workflow).toContain('build-node-win:')
    expect(workflow).toContain('build-desktop-mac:')
    expect(workflow).toContain('install-desktop-mac.sh')
    expect(workflow).toContain('build-desktop-win:')
    expect(workflow).toContain('build-android:')
    expect(workflow).toContain('publish-release:')
    expect(workflow).toContain('assemble-release-bundle.mjs')
    expect(workflow).not.toContain('build-desktop-linux:')
    expect(workflow).not.toContain('onlyBuiltDependencies')
    expect(workflow).not.toContain('merge-multiple: true')
  })
})
