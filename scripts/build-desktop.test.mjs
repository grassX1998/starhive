import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import builderConfig from '../apps/desktop/electron-builder.config.mjs'
import { createMacSelfUpdater } from '../apps/desktop/src/macSelfUpdater.ts'
import { assembleReleaseBundle } from './assemble-release-bundle.mjs'
import {
  DEFAULT_MIN_ANDROID_SHELL_VERSION,
  DEFAULT_MIN_SHELL_VERSION,
  buildDesktopBundleFromDirs,
  parseDesktopBundleArgs,
} from './build-desktop-bundle.mjs'
import {
  SUPPORTED_DESKTOP_TARGETS,
  buildElectronBuilderEnv,
  isAllowedDesktopReleaseFile,
  parseDesktopBuildArgs,
  resolveElectronBuilderArgs,
  stageDesktopBundleTrust,
} from './build-desktop.mjs'
import {
  parseSignDesktopMetadataArgs,
  signDesktopMetadataFile,
  signDesktopMetadataInDir,
} from './sign-desktop-metadata.mjs'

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
      'scripts/build-desktop-bundle.mjs',
      'scripts/sign-desktop-metadata.mjs',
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

    // Empty secret env vars (e.g. CSC_LINK="" from GitHub Actions) and STARHIVE_RELEASE_SIGNING_KEY must be stripped
    const unsignedEnv = buildElectronBuilderEnv(
      {
        PATH: '/usr/bin',
        STARHIVE_RELEASE_SIGNING_KEY: 'secret-ed25519-key',
        CSC_LINK: '',
        CSC_KEY_PASSWORD: '   ',
        APPLE_ID: 'ci@example.com',
        APPLE_TEAM_ID: 'TEAM123',
      },
      true,
    )
    expect(unsignedEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false')
    expect('STARHIVE_RELEASE_SIGNING_KEY' in unsignedEnv).toBe(false)
    expect('CSC_LINK' in unsignedEnv).toBe(false)
    expect('CSC_KEY_PASSWORD' in unsignedEnv).toBe(false)
    expect('APPLE_ID' in unsignedEnv).toBe(false)
    expect('APPLE_TEAM_ID' in unsignedEnv).toBe(false)
    expect(unsignedEnv.PATH).toBe('/usr/bin')

    const signedEnv = buildElectronBuilderEnv(
      {
        STARHIVE_RELEASE_SIGNING_KEY: 'secret-ed25519-key',
        CSC_LINK: 'base64cert',
        CSC_KEY_PASSWORD: '',
        APPLE_ID: '  ',
      },
      false,
    )
    expect('STARHIVE_RELEASE_SIGNING_KEY' in signedEnv).toBe(false)
    expect(signedEnv.CSC_LINK).toBe('base64cert')
    expect('CSC_KEY_PASSWORD' in signedEnv).toBe(false)
    expect('APPLE_ID' in signedEnv).toBe(false)
  })

  it('assembleReleaseBundle merges POSIX+Windows release-index.json, verifies full 4-platform matrix & index cross-references, and rejects collisions', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-assemble-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const inDir = join(tmp, 'artifacts')
    const outDir = join(tmp, 'bundle')

    const posixDir = join(inDir, 'release-node-posix')
    const winNodeDir = join(inDir, 'release-node-win')
    const macDir = join(inDir, 'release-desktop-mac')
    const winDeskDir = join(inDir, 'release-desktop-win-x64')
    const bundleDir = join(inDir, 'release-desktop-bundle')
    const androidDir = join(inDir, 'release-android-arm64')
    for (const d of [posixDir, winNodeDir, macDir, winDeskDir, bundleDir, androidDir]) {
      mkdirSync(d, { recursive: true })
    }

    const writeTriplet = (dir, kind, version, platform) => {
      const base = `starhive-${kind}-${version}-${platform}`
      writeFileSync(join(dir, `${base}.tgz`), `${kind}-${platform}`)
      writeFileSync(
        join(dir, `${base}.manifest.json`),
        JSON.stringify({ name: `@starhive/${kind}`, version, platform, sha256: 'a'.repeat(64) }),
      )
      writeFileSync(join(dir, `${base}.manifest.sig`), 'sig\n')
      return {
        kind,
        version,
        platform,
        filename: `${base}.tgz`,
        manifestFilename: `${base}.manifest.json`,
        signatureFilename: `${base}.manifest.sig`,
      }
    }

    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    writeFileSync(join(posixDir, 'release-signing.pub.pem'), pubPem)
    writeFileSync(join(winNodeDir, 'release-signing.pub.pem'), pubPem)

    const posixArtifacts = [
      writeTriplet(posixDir, 'broker', '0.27.0', 'linux-x64'),
      writeTriplet(posixDir, 'broker', '0.27.0', 'darwin-arm64'),
      writeTriplet(posixDir, 'broker', '0.27.0', 'darwin-x64'),
      writeTriplet(posixDir, 'runtime', 'node-v22.22.0-linux-x64', 'linux-x64'),
      writeTriplet(posixDir, 'runtime', 'node-v22.22.0-darwin-arm64', 'darwin-arm64'),
      writeTriplet(posixDir, 'runtime', 'node-v22.22.0-darwin-x64', 'darwin-x64'),
      writeTriplet(posixDir, 'launcher', '0.27.0', 'any'),
    ]
    const winArtifacts = [
      writeTriplet(winNodeDir, 'broker', '0.27.0', 'win32-x64'),
      writeTriplet(winNodeDir, 'runtime', 'node-v22.22.0-win32-x64', 'win32-x64'),
    ]

    writeFileSync(
      join(posixDir, 'release-index.json'),
      JSON.stringify({
        schemaVersion: 1,
        releaseVersion: '0.27.0',
        signerFingerprint: 'fp-1',
        artifacts: posixArtifacts,
      }),
    )
    writeFileSync(
      join(winNodeDir, 'release-index.json'),
      JSON.stringify({
        schemaVersion: 1,
        releaseVersion: '0.27.0',
        signerFingerprint: 'fp-1',
        artifacts: winArtifacts,
      }),
    )

    writeFileSync(join(macDir, 'Starhive-0.27.0-mac-arm64.dmg'), 'm1')
    writeFileSync(join(macDir, 'Starhive-0.27.0-mac-x64.dmg'), 'm2')
    writeFileSync(join(macDir, 'latest-mac.yml'), 'version: 0.27.0\n')
    await signDesktopMetadataInDir({
      dir: macDir,
      files: ['latest-mac.yml'],
      privateKeyPem: privPem,
      writePubKey: true,
    })
    writeFileSync(join(macDir, 'install-desktop-mac.sh'), '#!/usr/bin/env bash\n')
    writeFileSync(join(winDeskDir, 'Starhive-Setup-0.27.0-win-x64.exe'), 'w1')
    writeFileSync(join(winDeskDir, 'latest.yml'), 'version: 0.27.0\n')
    await signDesktopMetadataInDir({
      dir: winDeskDir,
      files: ['latest.yml'],
      privateKeyPem: privPem,
      writePubKey: true,
    })
    writeFileSync(join(bundleDir, 'starhive-desktop-bundle-0.27.0-any.tgz'), 'b1')
    const bundleManifestBytes = Buffer.from('{"version":"0.27.0"}\n', 'utf8')
    writeFileSync(join(bundleDir, 'latest-desktop-bundle.json'), bundleManifestBytes)
    writeFileSync(
      join(bundleDir, 'latest-desktop-bundle.json.sig'),
      `${cryptoSign(null, bundleManifestBytes, privPem).toString('base64')}\n`,
    )
    writeFileSync(join(bundleDir, 'release-signing.pub.pem'), pubPem)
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
    expect(res.files).toContain('install-desktop-mac.sh')
    expect(res.files).toContain('latest-mac.yml.sig')
    expect(res.files).toContain('latest.yml.sig')
    const mergedIndex = JSON.parse(readFileSync(join(outDir, 'release-index.json'), 'utf8'))
    expect(mergedIndex.artifacts).toHaveLength(9)

    // Missing latest-mac.yml.sig or latest.yml.sig must fail full-matrix check
    const savedMacSig = readFileSync(join(macDir, 'latest-mac.yml.sig'), 'utf8')
    rmSync(join(macDir, 'latest-mac.yml.sig'))
    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.27.0', requireFullMatrix: true }),
    ).rejects.toThrow(/latest-mac\.yml\.sig/)
    writeFileSync(join(macDir, 'latest-mac.yml.sig'), savedMacSig)

    const savedWinSig = readFileSync(join(winDeskDir, 'latest.yml.sig'), 'utf8')
    rmSync(join(winDeskDir, 'latest.yml.sig'))
    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.27.0', requireFullMatrix: true }),
    ).rejects.toThrow(/latest\.yml\.sig/)
    writeFileSync(join(winDeskDir, 'latest.yml.sig'), savedWinSig)

    // Tampered latest-mac.yml must fail Ed25519 signature verification during assembly
    writeFileSync(join(macDir, 'latest-mac.yml'), 'version: 9.9.9\n')
    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.27.0', requireFullMatrix: true }),
    ).rejects.toThrow(/Ed25519 signature verification failed for latest-mac\.yml/)
    writeFileSync(join(macDir, 'latest-mac.yml'), 'version: 0.27.0\n')

    // Missing install-desktop-mac.sh must fail full-matrix check
    rmSync(join(macDir, 'install-desktop-mac.sh'))
    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.27.0', requireFullMatrix: true }),
    ).rejects.toThrow(/install-desktop-mac\.sh/)
    writeFileSync(join(macDir, 'install-desktop-mac.sh'), '#!/usr/bin/env bash\n')

    // Missing file referenced by release-index.json must fail cross-check
    rmSync(join(winNodeDir, 'starhive-runtime-node-v22.22.0-win32-x64-win32-x64.manifest.sig'))
    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.27.0', requireFullMatrix: true }),
    ).rejects.toThrow(/references missing file/)
    writeFileSync(
      join(winNodeDir, 'starhive-runtime-node-v22.22.0-win32-x64-win32-x64.manifest.sig'),
      'sig\n',
    )

    // Filename collision (e.g. duplicate latest-mac.yml) must throw immediately
    writeFileSync(join(winDeskDir, 'latest-mac.yml'), 'collision')
    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.27.0', requireFullMatrix: true }),
    ).rejects.toThrow(/Duplicate release asset filename collision: latest-mac\.yml/)
  })

  it('electron-builder config and release/ci workflows enforce macOS+Windows desktop, least privilege & secret isolation policy', () => {
    expect(builderConfig.mac).toBeDefined()
    expect(builderConfig.afterPack).toBe('./scripts/after-pack.mjs')
    expect(builderConfig.win).toBeDefined()
    expect('linux' in builderConfig).toBe(false)
    expect(builderConfig.publish[0].owner).toBe('grassX1998')
    expect(builderConfig.publish[0].repo).toBe('starhive')

    const ciWorkflow = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
    expect(ciWorkflow).toMatch(/permissions:\s*\n\s*contents:\s*read/)

    const workflow = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(workflow).toContain('group: release-publish')
    expect(workflow).toContain('--prerelease=false')
    expect(workflow).toContain('--signing-pub-key')
    expect(workflow).toContain('build-node-linux:')
    expect(workflow).toContain('build-node-win:')
    expect(workflow).toContain('build-desktop-mac:')
    expect(workflow).toContain('install-desktop-mac.sh')
    expect(workflow).toContain('build-desktop-win:')
    expect(workflow).toContain('sign-desktop-metadata.mjs')
    expect(workflow).toContain('--file latest-mac.yml')
    expect(workflow).toContain('--file latest.yml')
    expect(workflow).toContain('build-desktop-bundle:')
    expect(workflow).toContain('build-android:')
    expect(workflow).toContain('publish-release:')
    expect(workflow).toContain('assemble-release-bundle.mjs')
    expect(workflow).not.toContain('build-desktop-linux:')
    expect(workflow).not.toContain('onlyBuiltDependencies')
    expect(workflow).not.toContain('merge-multiple: true')

    // Ensure electron-builder steps never receive STARHIVE_RELEASE_SIGNING_KEY directly
    const macBuildStep = workflow.match(
      /- name: Build macOS Desktop App \(arm64 \+ x64\)[\s\S]*?(?=\n\s+- name:)/,
    )?.[0]
    expect(macBuildStep).toBeTruthy()
    expect(macBuildStep).not.toContain('STARHIVE_RELEASE_SIGNING_KEY')

    const winBuildStep = workflow.match(
      /- name: Build Windows Desktop App[\s\S]*?(?=\n\s+- name:)/,
    )?.[0]
    expect(winBuildStep).toBeTruthy()
    expect(winBuildStep).not.toContain('STARHIVE_RELEASE_SIGNING_KEY')

    const androidBuildStep = workflow.match(
      /- name: Build Android APK[\s\S]*?(?=\n\s+- name:)/,
    )?.[0]
    expect(androidBuildStep).toBeTruthy()
    expect(androidBuildStep).toContain('--signing-pub-key')
    expect(androidBuildStep).not.toContain('STARHIVE_RELEASE_SIGNING_KEY')
  })

  it('signs desktop metadata with Ed25519 so macSelfUpdater verifies latest-mac.yml.sig end-to-end', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-sign-meta-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))

    expect(
      parseSignDesktopMetadataArgs(['--dir', 'dist/desktop-mac', '--file', 'latest-mac.yml', '--write-pub-key']),
    ).toMatchObject({
      dir: 'dist/desktop-mac',
      files: ['latest-mac.yml'],
      writePubKey: true,
    })
    expect(() => parseSignDesktopMetadataArgs(['--dir', 'dist', '--file', 'evil.yml'])).toThrow(
      /unsupported desktop metadata file/,
    )
    expect(() => parseSignDesktopMetadataArgs([])).toThrow(/--dir <dir> is required/)

    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    // Missing metadata file must fail closed
    await expect(
      signDesktopMetadataInDir({ dir: tmp, files: ['latest-mac.yml'], privateKeyPem: privPem }),
    ).rejects.toThrow(/Desktop update metadata file not found/)

    const zipBytes = Buffer.from('PK-RELEASE-MAC-UPDATE-ZIP')
    const sha512 = createHash('sha512').update(zipBytes).digest('base64')
    const macYml = [
      'version: 0.42.1',
      'files:',
      '  - url: Starhive-0.42.1-mac-arm64.zip',
      `    sha512: ${sha512}`,
      `    size: ${String(zipBytes.byteLength)}`,
      '',
    ].join('\n')
    const macYmlPath = join(tmp, 'latest-mac.yml')
    writeFileSync(macYmlPath, macYml, 'utf8')

    const signed = await signDesktopMetadataInDir({
      dir: tmp,
      files: ['latest-mac.yml'],
      privateKeyPem: privPem,
      writePubKey: true,
    })
    expect(signed.signed).toHaveLength(1)
    expect(existsSync(join(tmp, 'latest-mac.yml.sig'))).toBe(true)
    expect(readFileSync(join(tmp, 'release-signing.pub.pem'), 'utf8')).toBe(pubPem)

    const macSigText = readFileSync(join(tmp, 'latest-mac.yml.sig'), 'utf8')
    const updater = createMacSelfUpdater({
      currentVersion: '0.40.5',
      arch: 'arm64',
      userDataDir: join(tmp, 'userdata'),
      execPath: '/Applications/Starhive.app/Contents/MacOS/Starhive',
      trustedPublicKeys: [pubPem],
      onStateChange: () => undefined,
      exitApp: () => undefined,
      fetchImpl: async input => {
        const u = String(input)
        if (u.endsWith('/latest-mac.yml')) return new Response(macYml, { status: 200 })
        if (u.endsWith('/latest-mac.yml.sig')) return new Response(macSigText, { status: 200 })
        if (u.endsWith('/Starhive-0.42.1-mac-arm64.zip')) return new Response(zipBytes, { status: 200 })
        return new Response('Not Found', { status: 404 })
      },
    })
    const state = await updater.checkForUpdates()
    expect(state).toEqual({ status: 'downloaded', version: '0.42.1', progress: 100 })

    // Also verify signDesktopMetadataFile rejects empty files
    const emptyYml = join(tmp, 'latest.yml')
    writeFileSync(emptyYml, '', 'utf8')
    await expect(
      signDesktopMetadataFile({ filePath: emptyYml, privateKeyPem: privPem }),
    ).rejects.toThrow(/Refusing to sign empty metadata file/)
  })

  it('builds Ed25519-signed cross-platform desktop OTA bundle and embeds public key only into bundle-trust.json', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-ota-build-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const webDir = join(tmp, 'web')
    const hostPath = join(tmp, 'desktop-host.mjs')
    const outDir = join(tmp, 'out')
    const resDir = join(tmp, 'resources')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<html><body>v0.29.0</body></html>')
    writeFileSync(hostPath, 'export const ok = true\n')

    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    expect(DEFAULT_MIN_SHELL_VERSION).toBe('0.40.1')
    expect(DEFAULT_MIN_ANDROID_SHELL_VERSION).toBe('0.206.4')
    expect(parseDesktopBundleArgs(['--version', 'v0.29.0', '--shell-api-version', '2'])).toMatchObject({
      version: '0.29.0',
      shellApiVersion: 2,
      minShellVersion: DEFAULT_MIN_SHELL_VERSION,
      minAndroidShellVersion: DEFAULT_MIN_ANDROID_SHELL_VERSION,
    })
    expect(
      parseDesktopBundleArgs([
        '--version',
        'v0.41.0',
        '--min-shell-version',
        '0.35.3',
        '--min-android-shell-version',
        '0.172.0',
      ]),
    ).toMatchObject({
      version: '0.41.0',
      minShellVersion: '0.35.3',
      minAndroidShellVersion: '0.172.0',
    })

    const built = await buildDesktopBundleFromDirs({
      version: '0.29.0',
      webDir,
      hostScriptPath: hostPath,
      outDir,
      privateKeyPem: privPem,
    })
    expect(built.manifest.minShellVersion).toBe(DEFAULT_MIN_SHELL_VERSION)
    expect(built.manifest.minAndroidShellVersion).toBe(DEFAULT_MIN_ANDROID_SHELL_VERSION)
    expect(built.artifactFile).toBe('starhive-desktop-bundle-0.29.0-any.tgz')
    const manifestBytes = readFileSync(built.manifestPath)
    const sigBase64 = readFileSync(built.sigPath, 'utf8').trim()
    const pubPem = readFileSync(built.pubKeyPath, 'utf8')
    expect(cryptoVerify(null, manifestBytes, pubPem, Buffer.from(sigBase64, 'base64'))).toBe(true)

    const trustRes = await stageDesktopBundleTrust({
      targetDir: resDir,
      signingKeyEnv: Buffer.from(privPem, 'utf8').toString('base64'),
    })
    expect(trustRes.keyCount).toBe(1)
    const trustText = readFileSync(trustRes.outPath, 'utf8')
    expect(trustText).not.toContain('PRIVATE KEY')
    const trustJson = JSON.parse(trustText)
    expect(trustJson.trustedPublicKeys).toEqual([pubPem])
  }, 30_000)
})
