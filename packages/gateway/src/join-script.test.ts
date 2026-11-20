import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildInstallScript } from './install-script.js'
import {
  ACCESS_CODE_PREFIX,
  buildJoinScript,
  decodeAccessCode,
  encodeAccessCode,
  writeJoinScript,
} from './join-script.js'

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

const SCRIPT_INPUT = {
  controlUrl: 'https://control.hive.internal:8444',
  controlHost: 'control.hive.internal',
  bootstrapPin: 'sha256//Ym9vdHN0cmFw',
  tailscaleUrl: 'https://control.hive.internal:8444/bootstrap/tailscale.tgz',
  tailscaleSha256: 'a'.repeat(64),
  caPem: CA_PEM,
  hubTailnetUrl: 'https://100.64.0.5:8443',
  hubPin: 'sha256//aHVicGlu',
}

function fakeBin(): string {
  const bin = tempDir('starhive-join-bin-')
  const scripts: Record<string, string> = {
    sudo: `#!/bin/sh
printf 'sudo %s\\n' "$*" >> "$ARGV_LOG"
if [ "\${1:-}" = "-v" ]; then exit 0; fi
if [ "\${1:-}" = "-n" ] && [ "\${2:-}" = "true" ]; then exit "\${FAKE_SUDO_N_CODE:-0}"; fi
if [ "\${1:-}" = "cat" ]; then shift; exec cat "$@"; fi
if [ "\${1:-}" = "sh" ] && [ -n "\${FAKE_SUDO_EXEC_SH:-}" ]; then shift; exec sh "$@"; fi
exit 0
`,
    curl: `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$ARGV_LOG"
out=""
url=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  case "$arg" in https://*) url=$arg ;; esac
  prev="$arg"
done
if [ "\${FAKE_CURL_FAIL_HUB:-0}" = "1" ]; then
  case "$url" in *100.64.0.5:8443*) exit 28 ;; esac
fi
if [ -n "$out" ]; then
  case "$out" in
    *tailscale.tgz) cp "$FAKE_TAILSCALE_PKG" "$out" ;;
    *) printf '#!/bin/sh\\nprintf "install-ran\\n" >> "$ARGV_LOG"\\nexit 0\\n' > "$out" ;;
  esac
fi
exit 0
`,
    sha256sum: `#!/bin/sh
printf 'sha256sum %s\\n' "$*" >> "$ARGV_LOG"
exit 0
`,
    tailscale: `#!/bin/sh
printf 'tailscale %s\\n' "$*" >> "$ARGV_LOG"
if [ "\${1:-}" = "status" ]; then
  if [ -n "\${FAKE_TS_STATUS:-}" ]; then printf '%s' "$FAKE_TS_STATUS"; else printf '{"BackendState":"NeedsLogin"}'; fi
fi
if [ "\${1:-}" = "ip" ] && [ "\${2:-}" = "-4" ]; then
  [ -z "\${FAKE_TAILNET_IP:-}" ] || printf '%s\\n' "$FAKE_TAILNET_IP"
fi
exit 0
`,
    route: `#!/bin/sh
printf 'route %s\\n' "$*" >> "$ARGV_LOG"
case "$*" in
  *" get "*)
    if [ -n "\${FAKE_ROUTE_STATE:-}" ] && [ -s "$FAKE_ROUTE_STATE" ]; then
      cat "$FAKE_ROUTE_STATE"
    elif [ -n "\${FAKE_ROUTE_GET:-}" ]; then
      printf '%s\\n' "$FAKE_ROUTE_GET"
    fi
    ;;
  *" add "*)
    iface=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-iface" ]; then iface=$arg; fi
      prev=$arg
    done
    if [ -n "\${FAKE_ROUTE_STATE:-}" ] && [ -n "$iface" ]; then
      printf '   route to: 100.64.0.0\\n  interface: %s\\n' "$iface" > "$FAKE_ROUTE_STATE"
    fi
    ;;
esac
exit 0
`,
    ifconfig: `#!/bin/sh
[ -z "\${FAKE_IFCONFIG:-}" ] || printf '%s\\n' "$FAKE_IFCONFIG"
`,
    netstat: `#!/bin/sh
[ -z "\${FAKE_NETSTAT:-}" ] || printf '%s\\n' "$FAKE_NETSTAT"
`,
    ip: `#!/bin/sh
[ -z "\${FAKE_IP_ROUTE:-}" ] || printf '%s\\n' "$FAKE_IP_ROUTE"
`,
    systemctl: `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "$ARGV_LOG"
exit 0
`,
    'update-ca-certificates': `#!/bin/sh
printf 'update-ca-certificates %s\\n' "$*" >> "$ARGV_LOG"
exit 0
`,
    hostname: `#!/bin/sh
printf 'test-host\\n'
`,
    tmux: `#!/bin/sh
printf 'tmux %s\\n' "$*" >> "$ARGV_LOG"
exit 0
`,
    tar: `#!/bin/sh
printf 'tar %s\\n' "$*" >> "$ARGV_LOG"
exit 0
`,
    uname: `#!/bin/sh
case "\${1:-}" in
  -s) printf '%s\\n' "\${FAKE_UNAME_S:-Linux}" ;;
  -m) printf '%s\\n' "\${FAKE_UNAME_M:-x86_64}" ;;
esac
`,
    security: `#!/bin/sh
printf 'security %s\\n' "$*" >> "$ARGV_LOG"
exit 1
`,
    launchctl: `#!/bin/sh
printf 'launchctl %s\\n' "$*" >> "$ARGV_LOG"
exit 0
`,
    scutil: `#!/bin/sh
printf 'Test-MacBook\\n'
`,
  }
  for (const [name, content] of Object.entries(scripts)) {
    const path = join(bin, name)
    writeFileSync(path, content, { mode: 0o755 })
    chmodSync(path, 0o755)
  }
  const argvLog = join(bin, 'argv.log')
  writeFileSync(argvLog, '')
  utimesSync(argvLog, new Date(), new Date())
  return bin
}

function shellEnv(bin: string, logFile: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    ARGV_LOG: logFile,
    // 每个用例独立 HOME，join.log 不会写进真实用户目录。
    HOME: tempDir('starhive-join-home-'),
    ...extra,
  }
}

const DARWIN_PACKAGES = [
  {
    platform: 'darwin-arm64' as const,
    url: 'https://control.hive.internal:8444/bootstrap/tailscale-darwin-arm64.tgz',
    sha256: 'b'.repeat(64),
  },
]

function writeCode(work: string, payload: Parameters<typeof encodeAccessCode>[0]): string {
  const codeFile = join(work, 'code')
  writeFileSync(codeFile, encodeAccessCode(payload), { mode: 0o600 })
  return codeFile
}

describe('join script', () => {
  it('encodes and decodes access codes with a strict whitelist', () => {
    const payload = {
      authKey: 'tskey-auth-abcdefgh-12345678',
      joinToken: 'A'.repeat(43),
      mode: 'full' as const,
      controlIp: '203.0.113.10',
    }
    const code = encodeAccessCode(payload)
    expect(code.startsWith(ACCESS_CODE_PREFIX)).toBe(true)
    expect(code).toMatch(/^sh1\.[A-Za-z0-9+/=]+$/)
    expect(decodeAccessCode(code)).toEqual(payload)

    expect(() => encodeAccessCode({ ...payload, authKey: "x'; reboot" })).toThrow(/auth key/)
    expect(() =>
      encodeAccessCode({ ...payload, mode: 'net' as const }),
    ).toThrow(/must not carry/)
    expect(() => decodeAccessCode('sh1.not-base64!')).toThrow(/invalid access code/)
  })

  it('renders a script with all interpolations escaped and refuses unsafe input', () => {
    const script = buildJoinScript(SCRIPT_INPUT)
    expect(script).toContain("CONTROL_URL='https://control.hive.internal:8444'")
    expect(script).toContain("CONTROL_HOST='control.hive.internal'")
    expect(script).toContain("CONTROL_PORT='8444'")
    expect(script).toContain('sudo -n tailscale up')
    expect(script).toContain('--timeout=60s')
    expect(script).toContain('--auth-key="file:$AUTH_FILE"')
    expect(script).toContain('--no-logs-no-support')
    expect(script).toContain('curl -fsSk --noproxy \'*\' --connect-timeout 5 --max-time 20 -K "$CONF"')
    // 下载安装包：连接超时 10 秒，整体最多 600 秒。
    expect(script).toContain('--connect-timeout 10 --max-time 600')
    // macOS tailscaled 的 stdout/stderr 落盘，便于排查。
    expect(script).toContain('<string>/var/log/tailscaled.log</string>')
    expect(script).toContain('# starhive-net begin')
    const scriptPath = join(tempDir('starhive-join-render-'), 'join.sh')
    writeFileSync(scriptPath, script)
    expect(() => execFileSync('sh', ['-n', scriptPath], { stdio: 'pipe' })).not.toThrow()

    expect(() => buildJoinScript({ ...SCRIPT_INPUT, controlHost: "x'; reboot" })).toThrow(/control host/)
    expect(() => buildJoinScript({ ...SCRIPT_INPUT, bootstrapPin: "sha256//x';" })).toThrow(/pin/)
    expect(() => buildJoinScript({ ...SCRIPT_INPUT, tailscaleSha256: 'zz' })).toThrow(/sha256/)
    expect(() => buildJoinScript({ ...SCRIPT_INPUT, caPem: 'nope' })).toThrow(/CA certificate/)
    expect(() =>
      buildJoinScript({ ...SCRIPT_INPUT, darwinPackages: [{ ...DARWIN_PACKAGES[0]!, sha256: 'zz' }] }),
    ).toThrow(/sha256/)
    expect(() =>
      buildJoinScript({ ...SCRIPT_INPUT, darwinPackages: [{ ...DARWIN_PACKAGES[0]!, url: "https://x/'a" }] }),
    ).toThrow(/tailscale URL/)
  })

  it('keeps the download path in package URLs and selects the package per platform', () => {
    const script = buildJoinScript({ ...SCRIPT_INPUT, darwinPackages: DARWIN_PACKAGES })
    expect(script).toContain(
      "linux-amd64) TAILSCALE_URL='https://control.hive.internal:8444/bootstrap/tailscale.tgz'",
    )
    expect(script).toContain(
      "darwin-arm64) TAILSCALE_URL='https://control.hive.internal:8444/bootstrap/tailscale-darwin-arm64.tgz'",
    )
    const scriptPath = join(tempDir('starhive-join-render-'), 'join.sh')
    writeFileSync(scriptPath, script)
    expect(() => execFileSync('sh', ['-n', scriptPath], { stdio: 'pipe' })).not.toThrow()
  })

  it('joins a Mac in net mode via launchd and the system keychain', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-mac-')
    const pkg = join(tempDir('starhive-join-pkg-'), 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(work, buildJoinScript({ ...SCRIPT_INPUT, darwinPackages: DARWIN_PACKAGES }))
    const authKey = 'tskey-auth-abcdefgh-12345678'
    const codeFile = writeCode(work, { authKey, joinToken: '', mode: 'net', controlIp: '203.0.113.10' })

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        FAKE_UNAME_S: 'Darwin',
        FAKE_UNAME_M: 'arm64',
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
      }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('https://100.64.0.5:8443')
    const log = readFileSync(logFile, 'utf8')
    expect(log).toContain('/bootstrap/tailscale-darwin-arm64.tgz')
    expect(log).toContain('sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain')
    expect(log).toContain('sudo launchctl bootstrap system /Library/LaunchDaemons/com.tailscale.tailscaled.plist')
    expect(log).toContain('--hostname=test-macbook')
    expect(log).not.toContain('systemctl')
    expect(log).not.toContain('update-ca-certificates')
    expect(log).not.toContain(authKey)
  })

  it('runs full mode on macOS after joining the tailnet', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-mac-full-')
    const pkg = join(tempDir('starhive-join-pkg-'), 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(work, buildJoinScript({ ...SCRIPT_INPUT, darwinPackages: DARWIN_PACKAGES }))
    const joinToken = 'E'.repeat(43)
    const codeFile = writeCode(work, {
      authKey: 'tskey-auth-abcdefgh-12345678',
      joinToken,
      mode: 'full',
      controlIp: '203.0.113.10',
    })
    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        FAKE_UNAME_S: 'Darwin',
        FAKE_UNAME_M: 'arm64',
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
      }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('完成：设备已加入 tailnet 并接入 starhive')
    const log = readFileSync(logFile, 'utf8')
    expect(log).toContain('install-ran')
    // join token 只经 curl -K 配置文件传递，不在 argv。
    expect(log).not.toContain(joinToken)
  })

  it('tells Mac users when the hub has no macOS package yet', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const scriptPath = writeJoinScript(tempDir('starhive-join-mac-nopkg-'), buildJoinScript(SCRIPT_INPUT))
    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, { FAKE_UNAME_S: 'Darwin', FAKE_UNAME_M: 'x86_64' }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('darwin-amd64')
    expect(readFileSync(logFile, 'utf8')).not.toContain('sudo')
  })

  it('never puts the auth key or join token into argv and succeeds against fakes', async () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-run-')
    const packageDir = tempDir('starhive-join-pkg-')
    const pkg = join(packageDir, 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(work, buildJoinScript(SCRIPT_INPUT))
    const payload = {
      authKey: 'tskey-auth-abcdefgh-12345678',
      joinToken: 'B'.repeat(43),
      mode: 'full' as const,
      controlIp: '203.0.113.10',
    }
    const codeFile = join(work, 'code')
    writeFileSync(codeFile, encodeAccessCode(payload), { mode: 0o600 })

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
      }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    const log = readFileSync(logFile, 'utf8')
    expect(log).not.toContain(payload.authKey)
    expect(log).not.toContain(payload.joinToken)
    expect(log).not.toContain('Bearer')
    expect(log).toContain('--auth-key=file:')
    // token 只经 curl -K 配置文件传递。
    expect(log).toContain('curl -fsSk --noproxy * --connect-timeout 5 --max-time 20 -K ')
  })

  it('skips tailscale up when already joined (indented status JSON)', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-rejoin-')
    const packageDir = tempDir('starhive-join-pkg-')
    const pkg = join(packageDir, 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(work, buildJoinScript(SCRIPT_INPUT))
    const codeFile = join(work, 'code')
    writeFileSync(
      codeFile,
      encodeAccessCode({
        authKey: 'tskey-auth-abcdefgh-12345678',
        joinToken: 'D'.repeat(43),
        mode: 'full' as const,
        controlIp: '203.0.113.10',
      }),
      { mode: 0o600 },
    )

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
        // tailscale status --json 的真实格式：缩进且冒号后有空格
        FAKE_TS_STATUS: '{\n  "Version": "1.104.4",\n  "BackendState": "Running"\n}',
      }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    const log = readFileSync(logFile, 'utf8')
    expect(log).toContain('tailscale status --json')
    expect(log).not.toContain('tailscale up')
  })

  it('stops with a Chinese hint when there is no TTY and sudo needs a 密码', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-notty-')
    const scriptPath = writeJoinScript(work, buildJoinScript(SCRIPT_INPUT))

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, { FAKE_SUDO_N_CODE: '1' }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('sudo')
    expect(result.stderr).toMatch(/终端|TTY/)
  })

  it('writes a private log with step titles and without secrets', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-log-')
    const home = tempDir('starhive-join-log-home-')
    const pkg = join(tempDir('starhive-join-pkg-'), 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(work, buildJoinScript(SCRIPT_INPUT))
    const payload = {
      authKey: 'tskey-auth-abcdefgh-12345678',
      joinToken: 'F'.repeat(43),
      mode: 'full' as const,
      controlIp: '203.0.113.10',
    }
    const codeFile = writeCode(work, payload)

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        HOME: home,
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
      }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    const logPath = join(home, '.local/state/starhive/join.log')
    expect(statSync(logPath).mode & 0o777).toBe(0o600)
    const logText = readFileSync(logPath, 'utf8')
    expect(logText).toContain('[3/9] 下载 tailscale 安装包')
    expect(logText).toContain('[9/9] 获取并执行安装脚本')
    expect(logText).not.toContain(payload.authKey)
    expect(logText).not.toContain(payload.joinToken)
    expect(logText).not.toContain('Bearer')
  })

  it('times out waiting for the hub, printing progress and diagnostics', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-hub-timeout-')
    const pkg = join(tempDir('starhive-join-pkg-'), 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(work, buildJoinScript(SCRIPT_INPUT))
    const codeFile = writeCode(work, {
      authKey: 'tskey-auth-abcdefgh-12345678',
      joinToken: '',
      mode: 'net',
      controlIp: '203.0.113.10',
    })

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
        STARHIVE_JOIN_HUB_WAIT_SECS: '7',
        FAKE_CURL_FAIL_HUB: '1',
      }),
      encoding: 'utf8',
      timeout: 20_000,
    })
    expect(result.status).not.toBe(0)
    // 每约 5 秒一行进度，带已等/上限与上次错误的人话。
    expect(result.stderr).toContain('… 等待 hub 可达')
    expect(result.stderr).toContain('/7 秒（上次错误：连接超时）')
    expect(result.stderr).toContain('✗ 超时：等待 hub 可达在 7 秒内未完成')
    expect(result.stderr).toContain('tailscale status')
    expect(result.stderr).toContain('route -n get')
  }, 15_000)

  it('repairs a conflicting macOS /10 route when hub traffic avoids the tailnet utun', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-route-')
    const pkg = join(tempDir('starhive-join-pkg-'), 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(
      work,
      buildJoinScript({ ...SCRIPT_INPUT, darwinPackages: DARWIN_PACKAGES }),
    )
    const codeFile = writeCode(work, {
      authKey: 'tskey-auth-abcdefgh-12345678',
      joinToken: '',
      mode: 'net',
      controlIp: '203.0.113.10',
    })

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        FAKE_UNAME_S: 'Darwin',
        FAKE_UNAME_M: 'arm64',
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
        FAKE_TAILNET_IP: '100.64.0.7',
        FAKE_IFCONFIG: [
          'en0: flags=8863<UP>',
          '\tinet 192.168.24.10 netmask 0xffffff00 broadcast 192.168.24.255',
          'utun7: flags=8051<UP>',
          '\tinet 100.64.0.7 netmask 0xffffffff',
        ].join('\n'),
        FAKE_ROUTE_GET: '   route to: 100.64.0.5\n  interface: en0\n    gateway: 192.168.24.19',
        FAKE_ROUTE_STATE: join(work, 'route.state'),
        FAKE_NETSTAT:
          'Destination        Gateway            Flags        Netif Expire\n100.64/10          192.168.24.19      UGScg          en0',
        FAKE_SUDO_EXEC_SH: '1',
        STARHIVE_TAILSCALE_BIN: join(bin, 'tailscale'),
      }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    const argv = readFileSync(logFile, 'utf8')
    expect(argv).toContain('sudo install -m 755 -o root -g wheel')
    expect(argv).toContain('/usr/local/libexec/starhive-tailnet-route.sh')
    expect(argv).toContain('/Library/LaunchDaemons/com.starhive.tailnet-route.plist')
    expect(argv).toContain('route -q -n add -inet 100.64.0.0/16 -iface utun7')
    expect(result.stderr).toContain('en0 via 192.168.24.19')
    expect(result.stderr).toContain('路由已修复：流量改走 utun7')
    expect(result.stderr).toContain('复查：到 100.64.0.5 现在走 utun7')
  })

  it('leaves routing alone on macOS when hub traffic already uses the tailnet utun', () => {
    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const work = tempDir('starhive-join-route-ok-')
    const pkg = join(tempDir('starhive-join-pkg-'), 'tailscale.tgz')
    writeFileSync(pkg, 'fake-package')
    const scriptPath = writeJoinScript(
      work,
      buildJoinScript({ ...SCRIPT_INPUT, darwinPackages: DARWIN_PACKAGES }),
    )
    const codeFile = writeCode(work, {
      authKey: 'tskey-auth-abcdefgh-12345678',
      joinToken: '',
      mode: 'net',
      controlIp: '203.0.113.10',
    })

    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, {
        FAKE_UNAME_S: 'Darwin',
        FAKE_UNAME_M: 'arm64',
        FAKE_TAILSCALE_PKG: pkg,
        STARHIVE_ACCESS_CODE_FILE: codeFile,
        FAKE_TAILNET_IP: '100.64.0.7',
        FAKE_IFCONFIG: ['utun7: flags=8051<UP>', '\tinet 100.64.0.7 netmask 0xffffffff'].join('\n'),
        FAKE_ROUTE_GET: '   route to: 100.64.0.5\n  interface: utun7',
      }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain('到 hub 的流量走 utun7（正常）')
    expect(readFileSync(logFile, 'utf8')).not.toContain('starhive-tailnet-route')
  })
})

describe('install script downloader', () => {
  it('passes the auth header through curl -K instead of argv', () => {
    const root = tempDir('starhive-install-root-')
    const token = 'C'.repeat(43)
    const secret = ['device', 'secret', 'value'].join('-')
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(
      join(root, 'state', 'credentials.json'),
      JSON.stringify({ gatewayUrl: 'https://10.156.217.13:8443', deviceId: 'dev-1', deviceSecret: secret }),
      { mode: 0o600 },
    )
    const scriptPath = join(tempDir('starhive-install-script-'), 'install.sh')
    writeFileSync(
      scriptPath,
      buildInstallScript({
        gatewayUrl: 'https://10.156.217.13:8443',
        token,
        caPem: CA_PEM,
        releasePublicKeys: ['-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n'],
        tmuxSocket: 'starhive-test',
      }),
    )

    const bin = fakeBin()
    const logFile = join(bin, 'argv.log')
    const result = spawnSync('sh', [scriptPath], {
      env: shellEnv(bin, logFile, { STARHIVE_INSTALL_ROOT: root, STARHIVE_NO_SYSTEMD: '1' }),
      encoding: 'utf8',
      timeout: 10_000,
    })
    // 缺少真实制品/签名，脚本最终会失败；这里只断言鉴权材料没有进入 argv。
    expect(result.status).not.toBe(0)
    const log = readFileSync(logFile, 'utf8')
    expect(log).not.toContain(secret)
    expect(log).not.toContain(token)
    expect(log).not.toContain('Bearer')
    expect(log).toContain(' -K ')
  })
})
