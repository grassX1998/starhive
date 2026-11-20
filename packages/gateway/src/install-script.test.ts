import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { signManifest } from '@starhive/release'

import {
  buildInstallScript,
  type InstallArtifactPin,
  type InstallArtifactKind,
} from './install-script.js'
import { makeSigningKey, type SigningMaterial } from './release-test-utils.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const CA_PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
const GATEWAY_URL = 'https://10.156.217.13:8443'
const TOKEN = 'A'.repeat(43)
const TMUX_SOCKET = 'starhive-test'

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

interface ArtifactSpec {
  kind: InstallArtifactKind
  version: string
  tgz: Buffer
  manifestBytes: Buffer
  sha256: string
  signature: string
}

function makeArtifact(
  kind: InstallArtifactKind,
  version: string,
  signing: SigningMaterial | undefined,
  platform = 'darwin-arm64',
): ArtifactSpec {
  const tgz = Buffer.from(`fake-${kind}-tgz`)
  const manifest = {
    name: `@starhive/${kind}`,
    version,
    protocol: { min: 1, max: 1 },
    sha256: sha256(tgz),
    node: 'v22.22.0',
    platform,
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
  const signature =
    signing === undefined ? 'AAAA' : signManifest(manifestBytes, signing.privateKeyPem)
  return { kind, version, tgz, manifestBytes, sha256: manifest.sha256, signature }
}

function writeArtifacts(dir: string, artifacts: ArtifactSpec[]): void {
  mkdirSync(dir, { recursive: true })
  for (const artifact of artifacts) {
    writeFileSync(join(dir, `${artifact.kind}.tgz`), artifact.tgz)
    writeFileSync(join(dir, `${artifact.kind}.manifest.json`), artifact.manifestBytes)
    writeFileSync(join(dir, `${artifact.kind}.manifest.sig`), `${artifact.signature}\n`)
  }
}

function pinsFor(artifacts: ArtifactSpec[], platform = 'darwin-arm64'): InstallArtifactPin[] {
  return artifacts.map(artifact => ({
    platform: platform as InstallArtifactPin['platform'],
    kind: artifact.kind,
    version: artifact.version,
    sha256: artifact.sha256,
  }))
}

function fakeBin(): { bin: string; logFile: string } {
  const bin = tempDir('starhive-install-bin-')
  const scripts: Record<string, string> = {
    uname: `#!/bin/sh
case "\${1:-}" in
  -s) printf '%s\\n' "\${FAKE_UNAME_S:-Darwin}" ;;
  -m) printf '%s\\n' "\${FAKE_UNAME_M:-arm64}" ;;
esac
`,
    id: `#!/bin/sh
printf 'testuser\\n'
`,
    hostname: `#!/bin/sh
printf 'test-mac\\n'
`,
    tmux: `#!/bin/sh
printf 'tmux %s\\n' "$*" >> "$ARGV_LOG"
if [ "\${1:-}" = "-V" ]; then printf '%s\\n' "\${FAKE_TMUX_VERSION:-tmux 3.4}"; fi
exit 0
`,
    dscl: `#!/bin/sh
printf 'dscl %s\\n' "$*" >> "$ARGV_LOG"
printf 'UserShell: /bin/zsh\\n'
`,
    sudo: `#!/bin/sh
printf 'sudo %s\\n' "$*" >> "$ARGV_LOG"
if [ "\${1:-}" = "-v" ]; then exit 0; fi
if [ "\${1:-}" = "-n" ]; then shift; fi
exec "$@"
`,
    install: `#!/bin/sh
mode=644
src=""
dest=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -m) mode=$2; shift 2 ;;
    -o|-g) shift 2 ;;
    -*) shift ;;
    *) if [ -z "$src" ]; then src=$1; else dest=$1; fi; shift ;;
  esac
done
mkdir -p "$(dirname "$dest")"
cp "$src" "$dest"
chmod "$mode" "$dest"
`,
    launchctl: `#!/bin/sh
printf 'launchctl %s\\n' "$*" >> "$ARGV_LOG"
if [ "\${1:-}" = "print" ]; then
  if [ "\${FAKE_LAUNCHCTL_PRINT_RUNNING:-0}" = "1" ]; then
    printf 'com.starhive.broker = {\\n\\tstate = running\\n}\\n'
  fi
  exit "\${FAKE_LAUNCHCTL_PRINT_CODE:-1}"
fi
exit 0
`,
    openssl: `#!/bin/sh
printf 'openssl %s\\n' "$*" >> "$ARGV_LOG"
case "\${1:-}" in
  base64)
    out=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-out" ]; then out=$arg; fi
      prev=$arg
    done
    [ -z "$out" ] || : > "$out"
    exit 0
    ;;
  pkeyutl)
    if [ "\${FAKE_OPENSSL_RAWIN:-1}" = "1" ]; then
      case "$*" in
        *selftest.bad*) exit 1 ;;
        *) exit 0 ;;
      esac
    fi
    exit 1
    ;;
esac
exit 0
`,
    tar: `#!/bin/sh
archive=""
dest=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -C) dest=$2; shift 2 ;;
    -xzf) archive=$2; shift 2 ;;
    *) shift ;;
  esac
done
case "$archive" in
  */runtime/artifact.tgz) printf '#!/bin/sh\\nexec "%s" "$@"\\n' "$REAL_NODE" > "$dest/node"; chmod 755 "$dest/node" ;;
  */launcher/artifact.tgz) : > "$dest/launcher.mjs" ;;
  */broker/artifact.tgz) : > "$dest/main.mjs" ;;
  *) exit 1 ;;
esac
`,
    curl: `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$ARGV_LOG"
out=""
url=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out=$arg; fi
  case "$arg" in https://*) url=$arg ;; esac
  prev=$arg
done
[ -n "$out" ] || exit 0
case "$url" in
  */api/install/runtime/manifest*) cp "$FAKE_INSTALL_DIR/runtime.manifest.json" "$out" ;;
  */api/install/runtime/signature*) cp "$FAKE_INSTALL_DIR/runtime.manifest.sig" "$out" ;;
  */api/install/runtime*) cp "$FAKE_INSTALL_DIR/runtime.tgz" "$out" ;;
  */api/install/launcher/manifest*) cp "$FAKE_INSTALL_DIR/launcher.manifest.json" "$out" ;;
  */api/install/launcher/signature*) cp "$FAKE_INSTALL_DIR/launcher.manifest.sig" "$out" ;;
  */api/install/launcher*) cp "$FAKE_INSTALL_DIR/launcher.tgz" "$out" ;;
  */api/install/broker/manifest*) cp "$FAKE_INSTALL_DIR/broker.manifest.json" "$out" ;;
  */api/install/broker/signature*) cp "$FAKE_INSTALL_DIR/broker.manifest.sig" "$out" ;;
  */api/install/broker*) cp "$FAKE_INSTALL_DIR/broker.tgz" "$out" ;;
  *) exit 1 ;;
esac
`,
  }
  for (const [name, content] of Object.entries(scripts)) {
    const path = join(bin, name)
    writeFileSync(path, content, { mode: 0o755 })
    chmodSync(path, 0o755)
  }
  const logFile = join(bin, 'argv.log')
  writeFileSync(logFile, '')
  return { bin, logFile }
}

interface RunOptions {
  artifacts: ArtifactSpec[]
  pins?: InstallArtifactPin[]
  releasePublicKeys?: string[]
  extraEnv?: Record<string, string>
  credentials?: { gatewayUrl: string; deviceId: string; deviceSecret: string }
  prepare?: (paths: { root: string; home: string; launchdDir: string }) => void
}

interface RunResult {
  status: number | null
  stdout: string
  stderr: string
  root: string
  home: string
  launchdDir: string
  log: string
}

function runDarwin(options: RunOptions): RunResult {
  const { bin, logFile } = fakeBin()
  const installDir = tempDir('starhive-install-artifacts-')
  writeArtifacts(installDir, options.artifacts)
  const root = tempDir('starhive-install-root-')
  const home = tempDir('starhive-install-home-')
  const launchdDir = tempDir('starhive-install-launchd-')
  if (options.credentials !== undefined) {
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(join(root, 'state', 'credentials.json'), JSON.stringify(options.credentials), {
      mode: 0o600,
    })
  }
  const scriptPath = join(tempDir('starhive-install-script-'), 'install.sh')
  options.prepare?.({ root, home, launchdDir })
  writeFileSync(
    scriptPath,
    buildInstallScript({
      gatewayUrl: GATEWAY_URL,
      token: TOKEN,
      caPem: CA_PEM,
      releasePublicKeys: options.releasePublicKeys ?? [
        '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n',
      ],
      tmuxSocket: TMUX_SOCKET,
      pins: options.pins,
    }),
  )
  expect(() => execFileSync('sh', ['-n', scriptPath], { stdio: 'pipe' })).not.toThrow()
  const result = spawnSync('sh', [scriptPath], {
    env: {
      ...process.env,
      PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
      ARGV_LOG: logFile,
      HOME: home,
      STARHIVE_INSTALL_ROOT: root,
      STARHIVE_LAUNCHD_DIR: launchdDir,
      FAKE_INSTALL_DIR: installDir,
      REAL_NODE: process.execPath,
      FAKE_UNAME_S: 'Darwin',
      FAKE_UNAME_M: 'arm64',
      // 测试里把「等 broker 上线」缩短，避免每个用例多等 30 秒。
      STARHIVE_INSTALL_VERIFY_SECS: '2',
      ...options.extraEnv,
    },
    encoding: 'utf8',
    timeout: 20_000,
  })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    root,
    home,
    launchdDir,
    log: readFileSync(logFile, 'utf8'),
  }
}

describe('install.sh on macOS', () => {
  it('installs two LaunchDaemons with the pinned tmux socket and environment', async () => {
    const artifacts = [
      makeArtifact('runtime', 'node-test-darwin-arm64', undefined),
      makeArtifact('launcher', 'launcher-test', undefined),
      makeArtifact('broker', '1.2.3', undefined),
    ]
    const result = runDarwin({ artifacts })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('正在 enroll')
    expect(result.stdout).toContain('已接入：test-mac')

    const tmuxPlist = readFileSync(
      join(result.launchdDir, 'com.starhive.tmux.plist'),
      'utf8',
    )
    expect(tmuxPlist).toContain('<string>com.starhive.tmux</string>')
    expect(tmuxPlist).toContain('<string>-L</string>')
    expect(tmuxPlist).toContain(`<string>${TMUX_SOCKET}</string>`)
    expect(tmuxPlist).toContain(`<string>${result.root}/tmux.conf</string>`)
    expect(tmuxPlist).toContain('<string>-D</string>')
    expect(tmuxPlist).toContain('<string>testuser</string>')
    expect(tmuxPlist).toContain('<key>STARHIVE_SUPERVISOR</key>')
    // 没有 locale 时 tmux 会把格式串里的 Tab 换成 `_`，会话也拿不到 UTF-8；两个 plist 都要带 LANG。
    expect(tmuxPlist).toContain('<key>LANG</key>\n    <string>en_US.UTF-8</string>')
    expect(tmuxPlist).toContain('<string>launchd</string>')
    expect(tmuxPlist).toContain(`<string>${result.home}</string>`)
    expect(tmuxPlist).toContain('<string>/bin/zsh</string>')
    expect(tmuxPlist).toContain(
      '<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
    )
    expect(tmuxPlist).toContain(`<string>${result.root}/tmux</string>`)
    expect(tmuxPlist).toContain('<key>KeepAlive</key>\n  <true/>')
    expect(tmuxPlist).toContain(`${result.home}/Library/Logs/starhive/tmux.log`)
    expect(statSync(join(result.launchdDir, 'com.starhive.tmux.plist')).mode & 0o777).toBe(0o644)

    const brokerPlist = readFileSync(
      join(result.launchdDir, 'com.starhive.broker.plist'),
      'utf8',
    )
    expect(brokerPlist).toContain('<string>com.starhive.broker</string>')
    expect(brokerPlist).toContain(`<string>${result.root}/runtime/node</string>`)
    expect(brokerPlist).toContain(`<string>${result.root}/launcher.mjs</string>`)
    expect(brokerPlist).toContain('<string>--tmux-socket</string>')
    expect(brokerPlist).toContain('<string>--tmux-managed</string>')
    expect(brokerPlist).toContain('<key>SuccessfulExit</key>\n    <false/>')
    expect(brokerPlist).toContain('<key>LANG</key>\n    <string>en_US.UTF-8</string>')
    expect(brokerPlist).toContain('<key>ThrottleInterval</key>\n  <integer>5</integer>')
    expect(brokerPlist).toContain(`${result.home}/Library/Logs/starhive/broker.log`)

    expect(statSync(join(result.root, 'tmux')).mode & 0o777).toBe(0o700)
    expect(existsSync(join(result.home, 'Library/Logs/starhive'))).toBe(true)
    expect(readlinkSync(join(result.root, 'current'))).toBe('releases/1.2.3')
    expect(result.log).toContain('sudo launchctl bootstrap system')
    expect(result.log).toContain('com.starhive.tmux.plist')
    expect(result.log).toContain('com.starhive.broker.plist')
    expect(result.log).toContain('platform=darwin-arm64')
    // 令牌只经 curl -K 配置文件传递，绝不出现在 argv。
    expect(result.log).not.toContain(TOKEN)
    expect(result.log).not.toContain('Bearer')

    // 日志是额外副本：0600、含步骤标题、不含令牌。
    const logPath = join(result.home, 'Library/Logs/starhive', 'install.log')
    expect(statSync(logPath).mode & 0o777).toBe(0o600)
    const logText = readFileSync(logPath, 'utf8')
    expect(logText).toContain('[1/11] 识别平台')
    expect(logText).toContain('[7/11] 下载并校验制品')
    expect(logText).not.toContain(TOKEN)
  })

  it('confirms the broker service is connected after install', () => {
    const artifacts = [
      makeArtifact('runtime', 'node-test-darwin-arm64', undefined),
      makeArtifact('launcher', 'launcher-test', undefined),
      makeArtifact('broker', '1.2.3', undefined),
    ]
    const result = runDarwin({
      artifacts,
      extraEnv: { FAKE_LAUNCHCTL_PRINT_RUNNING: '1', STARHIVE_INSTALL_VERIFY_SECS: '5' },
      prepare: ({ home }) => {
        const logDir = join(home, 'Library/Logs/starhive')
        mkdirSync(logDir, { recursive: true })
        writeFileSync(join(logDir, 'broker.log'), 'connected: hello accepted\n')
      },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain('设备服务已连上 hub')
  })

  it('only reloads broker on a repair install while tmux keeps running', () => {
    const artifacts = [
      makeArtifact('runtime', 'node-test-darwin-arm64', undefined),
      makeArtifact('launcher', 'launcher-test', undefined),
      makeArtifact('broker', '1.2.3', undefined),
    ]
    const result = runDarwin({
      artifacts,
      credentials: {
        gatewayUrl: GATEWAY_URL,
        deviceId: 'dev-1',
        deviceSecret: 'device-secret-value',
      },
      extraEnv: { FAKE_LAUNCHCTL_PRINT_CODE: '0' },
    })
    // 先建好「已在运行」的 tmux plist：脚本会检查文件 + launchctl print。
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('检测到已有凭据')
    expect(result.stdout).toContain('tmux 服务已在运行，保持不动')
    // 精确检查 broker 有重载、tmux 没有。
    const lines = result.log.split('\n')
    expect(lines.some(line => line.includes('sudo launchctl bootout system/com.starhive.broker'))).toBe(
      true,
    )
    expect(
      lines.some(
        line =>
          line.includes('sudo launchctl bootstrap system') &&
          line.includes('com.starhive.broker.plist'),
      ),
    ).toBe(true)
    expect(
      lines.some(
        line =>
          line.includes('sudo launchctl bootstrap system') &&
          line.includes('com.starhive.tmux.plist'),
      ),
    ).toBe(false)
    expect(result.log).not.toContain('device-secret-value')
    const logText = readFileSync(join(result.home, 'Library/Logs/starhive', 'install.log'), 'utf8')
    expect(logText).not.toContain('device-secret-value')
    expect(logText).not.toContain('Bearer')
  })

  it('stops when a pinned tgz digest does not match (hub verification path)', () => {
    const artifacts = [
      makeArtifact('runtime', 'node-test-darwin-arm64', undefined),
      makeArtifact('launcher', 'launcher-test', undefined),
      makeArtifact('broker', '1.2.3', undefined),
    ]
    const pins = pinsFor(artifacts).map(pin =>
      pin.kind === 'broker' ? { ...pin, sha256: 'b'.repeat(64) } : pin,
    )
    const result = runDarwin({
      artifacts,
      pins,
      extraEnv: { FAKE_OPENSSL_RAWIN: '0' },
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('sha256 不匹配：broker')
    expect(existsSync(join(result.root, 'current'))).toBe(false)
    expect(existsSync(join(result.root, 'runtime', 'node'))).toBe(false)
  })

  it('stops and rolls back the runtime when the runtime Ed25519 re-check fails', async () => {
    const trusted = await makeSigningKey(tempDir('starhive-install-key-a-'))
    const other = await makeSigningKey(tempDir('starhive-install-key-b-'))
    const runtime = makeArtifact('runtime', 'node-test-darwin-arm64', trusted)
    const launcher = makeArtifact('launcher', 'launcher-test', other)
    const broker = makeArtifact('broker', '1.2.3', trusted)
    const artifacts = [runtime, launcher, broker]
    const result = runDarwin({
      artifacts,
      pins: pinsFor(artifacts),
      releasePublicKeys: [trusted.publicKeyPem],
      extraEnv: { FAKE_OPENSSL_RAWIN: '0' },
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('launcher 的 Ed25519 验签失败')
    expect(existsSync(join(result.root, 'current'))).toBe(false)
    // 首次安装没有 node.prev，回滚时直接移除刚放进去的 runtime。
    expect(existsSync(join(result.root, 'runtime', 'node'))).toBe(false)
  })

  it('installs when hub pinning and the runtime Ed25519 re-check both pass', async () => {
    const trusted = await makeSigningKey(tempDir('starhive-install-key-c-'))
    const artifacts = [
      makeArtifact('runtime', 'node-test-darwin-arm64', trusted),
      makeArtifact('launcher', 'launcher-test', trusted),
      makeArtifact('broker', '1.2.3', trusted),
    ]
    const result = runDarwin({
      artifacts,
      pins: pinsFor(artifacts),
      releasePublicKeys: [trusted.publicKeyPem],
      extraEnv: { FAKE_OPENSSL_RAWIN: '0' },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(join(result.launchdDir, 'com.starhive.broker.plist'))).toBe(true)
    expect(readlinkSync(join(result.root, 'current'))).toBe('releases/1.2.3')
  })

  it('refuses unknown platforms and old tmux with a human message', () => {
    const artifacts = [makeArtifact('broker', '1.2.3', undefined)]
    const unknown = runDarwin({
      artifacts,
      extraEnv: { FAKE_UNAME_S: 'FreeBSD', FAKE_UNAME_M: 'arm64' },
    })
    expect(unknown.status).not.toBe(0)
    expect(unknown.stderr).toContain('暂不支持该平台')
    expect(unknown.log).not.toContain('curl')

    const oldTmux = runDarwin({
      artifacts,
      extraEnv: { FAKE_TMUX_VERSION: 'tmux 3.1c' },
    })
    expect(oldTmux.status).not.toBe(0)
    expect(oldTmux.stderr).toContain('brew install tmux')
  })
})

describe('install script pins', () => {
  it('rejects unsafe pin values and renders platform/kind cases', () => {
    const base = {
      gatewayUrl: GATEWAY_URL,
      token: TOKEN,
      caPem: CA_PEM,
      releasePublicKeys: ['-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n'],
      tmuxSocket: TMUX_SOCKET,
    }
    expect(() =>
      buildInstallScript({
        ...base,
        pins: [{ platform: 'darwin-arm64', kind: 'broker', version: '../x', sha256: 'a'.repeat(64) }],
      }),
    ).toThrow(/unsafe artifact version/)
    expect(() =>
      buildInstallScript({
        ...base,
        pins: [{ platform: 'darwin-arm64', kind: 'broker', version: '1.0.0', sha256: 'zz' }],
      }),
    ).toThrow(/unsafe artifact sha256/)
    const script = buildInstallScript({
      ...base,
      pins: [
        { platform: 'darwin-arm64', kind: 'broker', version: '1.0.0', sha256: 'a'.repeat(64) },
        {
          platform: 'darwin-x64',
          kind: 'runtime',
          version: 'node-test-darwin-x64',
          sha256: 'b'.repeat(64),
        },
      ],
    })
    expect(script).toContain("'darwin-arm64|broker') printf '%s' '1.0.0'")
    expect(script).toContain("'darwin-x64|runtime') printf '%s' 'node-test-darwin-x64'")
    // 所有对 hub 的请求都有连接与整体超时。
    expect(script).toContain('--connect-timeout 5 --max-time 20')
  })
})
