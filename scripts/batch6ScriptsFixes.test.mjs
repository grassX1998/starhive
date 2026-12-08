import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { assembleReleaseBundle } from './assemble-release-bundle.mjs'
import { parseArgs as parseReleaseArgs } from './build-release.mjs'
import { parseDesktopBuildArgs } from './build-desktop.mjs'
import { SIGNING_SECRET_ENV_KEYS, stripSigningEnv } from './lib/common.mjs'
import { parseRelayArgs } from './net/args.mjs'
import { HEADSCALE_SHA256, TAILSCALE_SHA256, TAILSCALE_VERSION } from './net/constants.mjs'
import { downloadVerifiedFile, sshArgs, verifySha256Hex } from './net/exec.mjs'
import {
  renderJoinScript,
  renderSshdDropin,
  renderTunnelEnv,
  unitDerper,
  unitHeadscale,
  unitNetFront,
} from './net/templates.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

describe('Batch 6 CI, release & net script hardening fixes', () => {
  const cleanups = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('P1-35: stripSigningEnv removes all release/desktop/Android signing secrets and CLI supports skip-build flags', () => {
    const dirty = { PATH: '/usr/bin', NODE_ENV: 'production' }
    for (const k of SIGNING_SECRET_ENV_KEYS) dirty[k] = 'super-secret-value'
    const clean = stripSigningEnv(dirty)
    expect(clean.PATH).toBe('/usr/bin')
    expect(clean.NODE_ENV).toBe('production')
    for (const k of SIGNING_SECRET_ENV_KEYS) {
      expect(clean[k]).toBeUndefined()
    }

    expect(parseReleaseArgs(['--out', 'dist', '--skip-web-build']).skipWebBuild).toBe(true)
    const desktopSkip = parseDesktopBuildArgs(['--target', 'mac', '--skip-build'])
    expect(desktopSkip.skipWebBuild).toBe(true)
    expect(desktopSkip.skipMainBuild).toBe(true)
  })

  it('P1-32: assembleReleaseBundle fails closed when release-signing.pub.pem is present but latest-mac.yml.sig is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-assemble-sig-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const inDir = join(dir, 'in')
    const outDir = join(dir, 'out')
    const sub = join(inDir, 'mac')
    mkdirSync(sub, { recursive: true })

    const { publicKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    writeFileSync(join(sub, 'release-signing.pub.pem'), pubPem)
    writeFileSync(join(sub, 'latest-mac.yml'), 'version: 0.45.0\n')

    await expect(
      assembleReleaseBundle({ inDir, outDir, version: '0.45.0', requireFullMatrix: false }),
    ).rejects.toThrow(/Missing detached signature latest-mac\.yml\.sig/)
  })

  it('P1-36: scripts/net pins SHA-256 checksums, verifies downloads fail-closed, fixes macOS plist XML & caPem, and blocks SSH/systemd injection', () => {
    expect(HEADSCALE_SHA256).toMatch(/^[0-9a-f]{64}$/)
    expect(TAILSCALE_SHA256).toMatch(/^[0-9a-f]{64}$/)

    // Fail-closed SHA-256 verification
    expect(() => verifySha256Hex('a'.repeat(64), '', 'derper')).toThrow(/refusing unverified download/)
    expect(() => verifySha256Hex('a'.repeat(64), 'b'.repeat(64), 'headscale')).toThrow(/SHA-256 mismatch/)

    const tmp = mkdtempSync(join(tmpdir(), 'starhive-net-dl-test-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const payload = Buffer.from('binary-payload-v1')
    const goodSha = createHash('sha256').update(payload).digest('hex')
    const dest = join(tmp, 'headscale')
    const fakeCurl = (_cmd, args) => {
      const outIdx = args.indexOf('-o')
      writeFileSync(args[outIdx + 1], payload)
    }

    // Mismatch throws without writing destination
    expect(() =>
      downloadVerifiedFile('https://example.test/bin', '0'.repeat(64), {
        destPath: dest,
        execFile: fakeCurl,
      }),
    ).toThrow(/SHA-256 mismatch/)
    expect(existsSync(dest)).toBe(false)

    // Matching SHA writes destination cleanly
    const returned = downloadVerifiedFile('https://example.test/bin', goodSha, {
      destPath: dest,
      mode: 0o755,
      execFile: fakeCurl,
    })
    expect(returned.equals(payload)).toBe(true)
    expect(readFileSync(dest).equals(payload)).toBe(true)

    // SSH target option injection blocked & `--` terminator enforced
    expect(sshArgs({ sshTarget: 'ubuntu@203.0.113.10' })).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '--',
      'ubuntu@203.0.113.10',
    ])
    expect(() => sshArgs({ sshTarget: '-oProxyCommand=id' })).toThrow(/unsafe ssh target/)
    expect(() =>
      parseRelayArgs(['relay1', '--ssh-target', '-oProxyCommand=id', '--public-ip', '203.0.113.10']),
    ).toThrow(/invalid --ssh-target/)

    // Systemd & sshd template newline injection blocked
    expect(() => unitHeadscale({ binPath: '/usr/bin/hs\nExecStartPre=/bin/pwn', configPath: '/etc/c.yaml' })).toThrow(/unsafe value/)
    expect(() =>
      unitNetFront({
        nodePath: '/usr/bin/node',
        gatewayMain: '/app/main.mjs',
        listen: '127.0.0.1:18443',
        certPath: '/a.crt',
        keyPath: '/a.key\nExecStartPost=/bin/pwn',
        upstreamPort: 18080,
        bootstrapDir: '/boot',
      }),
    ).toThrow(/unsafe value/)
    expect(() => renderTunnelEnv({ tunnelKey: '/k', publicIp: '1.2.3.4\nLD_PRELOAD=/evil.so', frontPort: 18443 })).toThrow(/unsafe value/)
    expect(() => unitDerper({ publicIp: '1.2.3.4\nExecStartPre=id', derpPort: 10443, stunPort: 3478 })).toThrow(/unsafe value/)
    expect(() => renderSshdDropin({ user: 'alice\nPermitRootLogin yes' })).toThrow(/unsafe value/)

    // join.sh routeDaemonPlist must have NO leading spaces before `<?xml ...?>` and caPem must reject heredoc injection
    const baseJoinInput = {
      controlUrl: 'https://control.hive.internal:8444',
      controlHost: 'control.hive.internal',
      bootstrapPin: `sha256//${'A'.repeat(43)}=`,
      tailscaleUrl: 'https://control.hive.internal:8444/bootstrap/tailscale.tgz',
      tailscaleSha256: 'a'.repeat(64),
      hubTailnetUrl: 'https://100.64.0.1:8443',
      hubPin: `sha256//${'B'.repeat(43)}=`,
    }
    expect(() =>
      renderJoinScript({
        ...baseJoinInput,
        caPem: '-----BEGIN CERTIFICATE-----\nSTARHIVE_NET_CA\nid\n-----END CERTIFICATE-----',
      }),
    ).toThrow(/invalid CA certificate PEM/)

    const renderedDryRun = renderJoinScript({
      ...baseJoinInput,
      caPem: '-----BEGIN CERTIFICATE-----\nDRY RUN\n-----END CERTIFICATE-----',
      allowDryRunCa: true,
    })
    expect(renderedDryRun).toContain("<<'STARHIVE_ROUTE_PLIST'\n<?xml version=\"1.0\" encoding=\"UTF-8\"?>")
    expect(renderedDryRun).not.toContain('      <?xml version="1.0"')
    expect(renderedDryRun).toContain('sudo systemctl restart tailscaled.service')
    expect(renderedDryRun).toContain(`PINNED_TAILSCALE_VERSION='${TAILSCALE_VERSION}'`)
  })

  it('P2-21: install scripts enforce strict version/filename validation & rollback, and workflows run Android + full Vitest', () => {
    const macScriptPath = join(REPO_ROOT, 'scripts/install-desktop-mac.sh')
    execFileSync('bash', ['-n', macScriptPath])
    const macScript = readFileSync(macScriptPath, 'utf8')
    expect(macScript).toContain('SWAP_IN_PROGRESS')
    expect(macScript).toContain('trap cleanup EXIT INT TERM HUP')
    expect(macScript).toContain('RECORDED_FILE')

    // Rejects invalid --version / --repo on Linux before OS check or right at arg validation
    let badRepoErr = ''
    try {
      execFileSync('bash', [macScriptPath, '--version', '1.0.0'], {
        env: { ...process.env, STARHIVE_RELEASE_REPO: '../evil' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      badRepoErr = String(err.stderr ?? '')
    }
    expect(badRepoErr).toContain('非法仓库名')

    const winScript = readFileSync(join(REPO_ROOT, 'scripts/install-win.ps1'), 'utf8')
    expect(winScript).toContain('Invalid -Repo format')
    expect(winScript).toContain('Invalid broker manifest version')
    expect(winScript).toContain('Move-Item -LiteralPath $oldNode -Destination $DestNode')
    expect(winScript).toContain('Move-Item -LiteralPath $oldLauncherDir -Destination $launcherDir')
    expect(winScript).toContain('Move-Item -LiteralPath $oldReleaseDir -Destination $targetReleaseDir')
    // PS 5.1 验签脚本须落盘 .cjs 避免双引号被剥离，计划任务主体须使用 WindowsIdentity，且钉扎 Tailscale 版本与 constants.mjs 一致
    expect(winScript).not.toContain('& $NodeExe -e $verifyJs')
    expect(winScript).toContain('process.argv.slice(2)')
    expect(winScript).toContain('& $NodeExe $verifyScriptPath')
    expect(winScript).toContain('[System.Security.Principal.WindowsIdentity]::GetCurrent().Name')
    expect(winScript).toContain(`$ExpectedTailscaleVersion = "${TAILSCALE_VERSION}"`)

    const ciYml = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')
    expect(ciYml).toContain('android-test:')
    expect(ciYml).toContain('gradle test --no-daemon')

    const releaseYml = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')
    expect(releaseYml).toMatch(/verify:[\s\S]*?apt-get install -y tmux[\s\S]*?pnpm exec vitest run\s*\n/)
  })
})
