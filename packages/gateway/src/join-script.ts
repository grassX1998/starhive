import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * net-front 分发的 join.sh（architecture.md §8 / Phase A3）。
 *
 * 设计约束：
 * - 脚本里的所有插值都先经白名单校验，再用 `shq` 单引号转义。
 * - authkey / join token 只经 0600 文件或 `curl -K` 配置进入命令，绝不出现在 argv。
 * - 无 TTY 且 sudo 需要密码时立即停止并给出中文提示。
 */

export const ACCESS_CODE_PREFIX = 'sh1.'
export const ACCESS_CODE_PATTERN = /^sh1\.[A-Za-z0-9+/=]{16,8192}$/
export const TAILNET_MODES = ['full', 'net'] as const
export type TailnetMode = (typeof TAILNET_MODES)[number]

export interface AccessPayload {
  authKey: string
  /** netOnly 模式为空。 */
  joinToken: string
  mode: TailnetMode
  /** 控制面入口公网 IP（写 /etc/hosts 与 curl --resolve）。 */
  controlIp: string
}

const AUTH_KEY_PATTERN = /^(?:tskey|hskey)-[A-Za-z0-9_-]{8,512}$/
const JOIN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/
const CONTROL_IP_PATTERN = /^[0-9A-Fa-f:.]+$/
const PIN_PATTERN = /^sha256\/\/[A-Za-z0-9+/=]+$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const DNS_NAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/

function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function assertHttpsOrigin(value: string, field: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`refusing to render join script: invalid ${field}`)
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname === ''
  ) {
    throw new Error(`refusing to render join script: unsafe ${field}`)
  }
  return url.origin
}

/** 同 assertHttpsOrigin，但保留路径（下载地址用）。 */
function assertHttpsUrl(value: string, field: string): string {
  assertHttpsOrigin(value, field)
  const href = new URL(value).href
  if (/[\s'"\\`$]/.test(href)) throw new Error(`refusing to render join script: unsafe ${field}`)
  return href
}

/** macOS 用的 tailscale 包（hub 上由 install-net.mjs macos 从源码交叉编译）。 */
export const DARWIN_PLATFORMS = ['darwin-arm64', 'darwin-amd64'] as const
export type DarwinPlatform = (typeof DARWIN_PLATFORMS)[number]

export interface PlatformPackage {
  platform: DarwinPlatform
  url: string
  sha256: string
}

export function darwinPackageName(platform: DarwinPlatform): string {
  return `tailscale-${platform}.tgz`
}

/** bootstrap 目录里存在哪些 macOS 包就带上哪些；一个都没有时 join.sh 在 macOS 上直接提示。 */
export function collectDarwinPackages(bootstrapDir: string, controlUrl: string): PlatformPackage[] {
  const origin = assertHttpsOrigin(controlUrl, 'control URL')
  const relative = controlUrl.slice(new URL(controlUrl).origin.length).replace(/\/+$/, '')
  const packages: PlatformPackage[] = []
  for (const platform of DARWIN_PLATFORMS) {
    const name = darwinPackageName(platform)
    const path = join(bootstrapDir, name)
    if (!existsSync(path)) continue
    packages.push({
      platform,
      url: `${origin}${relative}/bootstrap/${name}`,
      sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    })
  }
  return packages
}

export function isSafeAccessCode(code: string): boolean {
  return ACCESS_CODE_PATTERN.test(code)
}

/** authkey + join token + 模式 + 入口 IP 合成接入码（base64 文本，字符集见 ACCESS_CODE_PATTERN）。 */
export function encodeAccessCode(payload: AccessPayload): string {
  if (!AUTH_KEY_PATTERN.test(payload.authKey)) {
    throw new Error('refusing to encode access code: unsafe auth key')
  }
  if (payload.mode === 'full' && !JOIN_TOKEN_PATTERN.test(payload.joinToken)) {
    throw new Error('refusing to encode access code: unsafe join token')
  }
  if (payload.mode === 'net' && payload.joinToken !== '') {
    throw new Error('refusing to encode access code: net mode must not carry a join token')
  }
  if (!CONTROL_IP_PATTERN.test(payload.controlIp) || payload.controlIp === '') {
    throw new Error('refusing to encode access code: unsafe control IP')
  }
  const body = [payload.authKey, payload.joinToken, payload.mode, payload.controlIp].join('\n')
  const code = `${ACCESS_CODE_PREFIX}${Buffer.from(body, 'utf8').toString('base64')}`
  if (!isSafeAccessCode(code)) throw new Error('refusing to encode access code: unexpected format')
  return code
}

export function decodeAccessCode(code: string): AccessPayload {
  if (!isSafeAccessCode(code)) throw new Error('invalid access code')
  const body = Buffer.from(code.slice(ACCESS_CODE_PREFIX.length), 'base64').toString('utf8')
  const [authKey = '', joinToken = '', mode = '', controlIp = ''] = body.split('\n')
  if (!AUTH_KEY_PATTERN.test(authKey)) throw new Error('invalid access code: auth key')
  if (mode !== 'full' && mode !== 'net') throw new Error('invalid access code: mode')
  if (mode === 'full' && !JOIN_TOKEN_PATTERN.test(joinToken)) {
    throw new Error('invalid access code: join token')
  }
  if (mode === 'net' && joinToken !== '') throw new Error('invalid access code: unexpected token')
  if (!CONTROL_IP_PATTERN.test(controlIp) || controlIp === '') {
    throw new Error('invalid access code: control IP')
  }
  return { authKey, joinToken, mode, controlIp }
}

export interface JoinScriptInput {
  /** 控制面 URL（含端口），如 https://control.hive.internal:8444。 */
  controlUrl: string
  controlHost: string
  /** 控制面前门证书公钥钉扎（/bootstrap 下载用）。 */
  bootstrapPin: string
  /** tailscale 静态包下载地址（同一前门 /bootstrap/<file>），Linux x86_64 用。 */
  tailscaleUrl: string
  tailscaleSha256: string
  /** macOS 包；缺省时 join.sh 在 macOS 上提示 hub 尚未提供。 */
  darwinPackages?: PlatformPackage[]
  /** CA PEM（部署后 tailscaled 与 hub 都信任）。 */
  caPem: string
  /** hub 的 tailnet 地址（等待可达）。 */
  hubTailnetUrl: string
  hubPin: string
}

/** 生成 join.sh 文本；输入非法直接抛错，不渲染半可信脚本。 */
export function buildJoinScript(input: JoinScriptInput): string {
  const controlUrl = assertHttpsOrigin(input.controlUrl, 'control URL')
  const hubTailnetUrl = assertHttpsOrigin(input.hubTailnetUrl, 'hub tailnet URL')
  if (!DNS_NAME_PATTERN.test(input.controlHost)) {
    throw new Error('refusing to render join script: unsafe control host')
  }
  if (!PIN_PATTERN.test(input.bootstrapPin) || !PIN_PATTERN.test(input.hubPin)) {
    throw new Error('refusing to render join script: unsafe pin')
  }
  const tailscaleUrl = assertHttpsUrl(input.tailscaleUrl, 'tailscale URL')
  if (!SHA256_PATTERN.test(input.tailscaleSha256)) {
    throw new Error('refusing to render join script: unsafe tailscale sha256')
  }
  const darwinCases = (input.darwinPackages ?? []).map(pkg => {
    if (!(DARWIN_PLATFORMS as readonly string[]).includes(pkg.platform)) {
      throw new Error('refusing to render join script: unsafe package platform')
    }
    const url = assertHttpsUrl(pkg.url, `${pkg.platform} tailscale URL`)
    if (!SHA256_PATTERN.test(pkg.sha256)) {
      throw new Error('refusing to render join script: unsafe tailscale sha256')
    }
    return `  ${pkg.platform}) TAILSCALE_URL=${shq(url)}; TAILSCALE_SHA256=${shq(pkg.sha256)} ;;`
  })
  if (input.caPem.trim() === '' || !input.caPem.includes('BEGIN CERTIFICATE')) {
    throw new Error('refusing to render join script: missing CA certificate')
  }
  const control = new URL(controlUrl)
  const controlPort = control.port === '' ? '443' : control.port

  /**
   * macOS 路由修复脚本：找到持有本机 tailnet IP 的 utun，如果到 100.64.0.1 没走它，
   * 就加一条更具体的 /16（按最长前缀匹配压过冲突的 /10），不删除用户原有路由。
   */
  const routeFixScript = `#!/bin/sh
# 由 starhive join.sh 安装：让 100.64.0.0/16 走持有 tailnet IP 的 utun。
TS=\${STARHIVE_TAILSCALE_BIN:-/usr/local/bin/tailscale}
[ -x "$TS" ] || TS=$(command -v tailscale 2>/dev/null || true)
[ -n "$TS" ] || exit 0
IP=$("$TS" ip -4 2>/dev/null | head -n 1)
[ -n "$IP" ] || exit 0
IFACE=$(ifconfig 2>/dev/null | awk -v ip="$IP" '/^[A-Za-z0-9]+:/{i=$1; sub(":","",i)} $1=="inet" && $2==ip {print i; exit}')
[ -n "$IFACE" ] || exit 0
CUR=$(route -n get 100.64.0.1 2>/dev/null | awk '$1=="interface:"{print $2; exit}')
[ "$CUR" = "$IFACE" ] && exit 0
route -q -n add -inet 100.64.0.0/16 -iface "$IFACE" >/dev/null 2>&1 || true
`

  const routeDaemonPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.starhive.tailnet-route</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/libexec/starhive-tailnet-route.sh</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>30</integer>
</dict>
</plist>`

  return [
    '#!/bin/sh',
    '# generated by starhive gateway — do not edit',
    'set -eu',
    '',
    `CONTROL_URL=${shq(controlUrl)}`,
    `CONTROL_HOST=${shq(input.controlHost)}`,
    `CONTROL_PORT=${shq(controlPort)}`,
    `BOOTSTRAP_PIN=${shq(input.bootstrapPin)}`,
    `HUB_URL=${shq(hubTailnetUrl)}`,
    `HUB_PIN=${shq(input.hubPin)}`,
    '',
    'STEP_TOTAL=9',
    'STEP_NO=0',
    "CURRENT_STEP='启动'",
    'LOG_FILE=/dev/null',
    'LOG_TTY=0',
    'if ( : < /dev/tty ) 2>/dev/null; then LOG_TTY=1; fi',
    'log() {',
    '  line=$(printf \'%s\' "$*")',
    '  printf \'%s\\n\' "$line" >> "$LOG_FILE" 2>/dev/null || true',
    '  if [ "$LOG_TTY" = "1" ]; then',
    '    printf \'%s\\n\' "$line" > /dev/tty 2>/dev/null || true',
    '  else',
    '    printf \'%s\\n\' "$line" >&2',
    '  fi',
    '}',
    'step() { STEP_NO=$((STEP_NO + 1)); CURRENT_STEP=$1; log \'\'; log "[$STEP_NO/$STEP_TOTAL] $1"; }',
    'ok() { log "  ✓ $*"; }',
    'warn() { log "  ! $*"; }',
    'hint() { log "  怎么办：$*"; }',
    'die() { log "  ✗ $*"; exit 1; }',
    'curl_reason() {',
    '  case "$1" in',
    "    6) printf '无法解析控制面域名' ;;",
    "    7) printf '连接被拒绝' ;;",
    "    22) printf 'HTTP 错误（如 401/403/404）' ;;",
    "    28) printf '连接超时' ;;",
    "    35|60) printf 'TLS/证书校验失败' ;;",
    "    56) printf '接收数据失败' ;;",
    '    *) printf \'curl 退出码 %s\' "$1" ;;',
    '  esac',
    '}',
    'TMP=\'\'',
    'HUB_IP=\'\'',
    'OS=$(uname -s)',
    'ARCH=$(uname -m)',
    'cleanup() {',
    '  status=$?',
    '  trap - EXIT HUP INT TERM',
    '  [ -z "$TMP" ] || rm -rf "$TMP"',
    '  if [ "$status" -ne 0 ]; then',
    '    log \'\'',
    '    log "  ✗ join 失败（退出码 $status），卡在：$CURRENT_STEP"',
    '    log "  日志文件：$LOG_FILE"',
    '    log \'  排查建议：\'',
    '    log \'    tailscale status\'',
    '    log "    route -n get ${HUB_IP:-<hub 的 tailnet IP>}   # macOS；Linux 用 ip route get"',
    '    log "    tail -n 50 $LOG_FILE"',
    '    if [ "$OS" = "Darwin" ]; then',
    '      log \'    sudo tail -n 50 /var/log/tailscaled.log\'',
    '    fi',
    '  else',
    '    log \'\'',
    '    log "  日志文件：$LOG_FILE"',
    '  fi',
    '  exit "$status"',
    '}',
    'trap cleanup EXIT',
    "trap 'exit 130' HUP INT TERM",
    '',
    '# 0. 平台识别、日志与安装包选择（无副作用，先于 sudo）',
    'if [ "$OS" = "Darwin" ]; then',
    '  LOG_DIR="$HOME/Library/Logs/starhive"',
    'else',
    '  LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/starhive"',
    'fi',
    '(umask 077; mkdir -p "$LOG_DIR") 2>/dev/null || true',
    'chmod 700 "$LOG_DIR" 2>/dev/null || true',
    'LOG_FILE="$LOG_DIR/join.log"',
    '(umask 077; printf \'\\n=== %s join.sh 开始 ===\\n\' "$(date +\'%Y-%m-%d %H:%M:%S\')" >> "$LOG_FILE") 2>/dev/null \\',
    '  || LOG_FILE=/dev/null',
    '[ "$LOG_FILE" = /dev/null ] || chmod 600 "$LOG_FILE" 2>/dev/null || true',
    'log "日志文件：$LOG_FILE"',
    'log "  平台：$OS $ARCH"',
    "CURRENT_STEP='平台与安装包选择'",
    'case "$OS/$ARCH" in',
    '  Linux/x86_64|Linux/amd64) PLATFORM=linux-amd64 ;;',
    '  Darwin/arm64) PLATFORM=darwin-arm64 ;;',
    '  Darwin/x86_64) PLATFORM=darwin-amd64 ;;',
    '  *) die "暂不支持该平台：$OS $ARCH（支持 Linux x86_64 与 macOS）" ;;',
    'esac',
    'log "  安装包平台：$PLATFORM"',
    'log "  hub 地址：$HUB_URL"',
    "TAILSCALE_URL=''",
    "TAILSCALE_SHA256=''",
    'case "$PLATFORM" in',
    `  linux-amd64) TAILSCALE_URL=${shq(tailscaleUrl)}; TAILSCALE_SHA256=${shq(input.tailscaleSha256)} ;;`,
    ...darwinCases,
    '  *) ;;',
    'esac',
    '[ -n "$TAILSCALE_URL" ] || die "hub 尚未提供 $PLATFORM 的 tailscale 安装包，请联系管理员"',
    'if [ "$OS" = "Darwin" ]; then',
    '  # 官方 App / Homebrew 版与这里的 tailscaled 抢同一个网段和 socket，不能共存',
    '  [ ! -d /Applications/Tailscale.app ] \\',
    '    || die "检测到 /Applications/Tailscale.app：请先退出并卸载 Tailscale App 再运行本命令"',
    '  [ ! -e /Library/LaunchDaemons/homebrew.mxcl.tailscale.plist ] \\',
    '    || die "检测到 Homebrew 的 tailscale 服务：请先运行 sudo brew services stop tailscale"',
    'fi',
    'for cmd in curl tar base64 sed awk grep cut tr; do',
    '  command -v "$cmd" >/dev/null 2>&1 || die "缺少依赖：$cmd"',
    'done',
    'if command -v sha256sum >/dev/null 2>&1; then',
    '  SHA256_TOOL=sha256sum',
    'elif command -v shasum >/dev/null 2>&1; then',
    "  SHA256_TOOL='shasum -a 256'",
    'else',
    '  die "缺少依赖：sha256sum 或 shasum"',
    'fi',
    'if [ "$OS" = "Darwin" ]; then',
    '  for cmd in security launchctl; do',
    '    command -v "$cmd" >/dev/null 2>&1 || die "缺少依赖：$cmd"',
    '  done',
    'fi',
    '',
    'TTY_OK=0',
    'if ( : < /dev/tty ) 2>/dev/null; then TTY_OK=1; fi',
    '',
    '# 1. sudo 授权：有 TTY 时询问密码；无 TTY 且需要密码则停止。',
    'step "sudo 授权"',
    'log "  接下来需要输入这台电脑的登录密码（用于 sudo）"',
    'if [ "$TTY_OK" = "1" ]; then',
    '  sudo -v < /dev/tty || die "sudo 授权失败，无法继续安装" "请确认输入的是本机登录密码，并在终端中直接运行本命令"',
    '  ok "sudo 授权完成"',
    'else',
    '  sudo -n true 2>/dev/null \\',
    '    || die "需要 sudo 权限：请在终端中运行本命令（当前无 TTY，且 sudo 需要密码）"',
    '  ok "sudo 已可用（免密码）"',
    'fi',
    '',
    '# 2. 从终端隐藏读取接入码（自动化场景可用 0600 文件，仅供测试/无人值守）',
    'step "读取接入码"',
    'if [ -n "${STARHIVE_ACCESS_CODE_FILE:-}" ]; then',
    '  [ -r "$STARHIVE_ACCESS_CODE_FILE" ] || die "接入码文件不可读"',
    '  CODE=$(cat "$STARHIVE_ACCESS_CODE_FILE")',
    'else',
    '  [ "$TTY_OK" = "1" ] || die "没有终端可读取接入码"',
    '  printf \'接入码: \' > /dev/tty',
    '  stty -echo < /dev/tty 2>/dev/null || true',
    '  IFS= read -r CODE < /dev/tty || CODE=""',
    '  stty echo < /dev/tty 2>/dev/null || true',
    '  printf \'\\n\' > /dev/tty',
    'fi',
    '[ -n "$CODE" ] || die "接入码为空"',
    'case "$CODE" in sh1.*) ;; *) die "接入码格式不正确" ;; esac',
    'CODE_B64=$(printf \'%s\' "$CODE" | cut -d. -f2)',
    '# macOS 老版本 base64 只认 -D；GNU 只认 -d',
    'DECODED=$(printf \'%s\' "$CODE_B64" | base64 -D 2>/dev/null) \\',
    '  || DECODED=$(printf \'%s\' "$CODE_B64" | base64 -d 2>/dev/null) \\',
    '  || die "接入码无法解码"',
    'AUTH_KEY=$(printf \'%s\\n\' "$DECODED" | sed -n \'1p\')',
    'JOIN_TOKEN=$(printf \'%s\\n\' "$DECODED" | sed -n \'2p\')',
    'MODE=$(printf \'%s\\n\' "$DECODED" | sed -n \'3p\')',
    'CONTROL_IP=$(printf \'%s\\n\' "$DECODED" | sed -n \'4p\')',
    'case "$AUTH_KEY" in tskey-*|hskey-*) ;; *) die "接入码中的 authkey 无效" ;; esac',
    'case "$MODE" in full|net) ;; *) die "接入码中的模式无效" ;; esac',
    'case "$CONTROL_IP" in ""|*[!0-9A-Fa-f:.]*) die "接入码中的入口地址无效" ;; esac',
    'if [ "$MODE" = "full" ]; then',
    '  case "$JOIN_TOKEN" in ""|*[!A-Za-z0-9_-]*) die "接入码中的令牌无效" ;; esac',
    'fi',
    'ok "接入码有效（模式：$MODE）"',
    'log "  控制面入口 IP：$CONTROL_IP"',
    '',
    'TMP=$(mktemp -d)',
    '',
    '# 3. 校验 sha256 后安装 tailscale 静态包到 /usr/local/bin',
    'step "下载 tailscale 安装包（最多等 600 秒）"',
    'log "  正在下载 $PLATFORM 安装包并校验 sha256…"',
    'CURL_RC=0',
    'curl -fsSk --noproxy \'*\' --connect-timeout 10 --max-time 600 --pinnedpubkey "$BOOTSTRAP_PIN" \\',
    '  --resolve "$CONTROL_HOST:$CONTROL_PORT:$CONTROL_IP" \\',
    '  -o "$TMP/tailscale.tgz" "$TAILSCALE_URL" \\',
    '  || CURL_RC=$?',
    'if [ "$CURL_RC" -ne 0 ]; then',
    '  rm -f "$TMP/tailscale.tgz"',
    '  die "下载 tailscale 安装包失败（$(curl_reason "$CURL_RC")）" "检查控制面入口 IP 与本机网络；可运行 curl -v --resolve $CONTROL_HOST:$CONTROL_PORT:$CONTROL_IP $TAILSCALE_URL"',
    'fi',
    'PACKAGE_BYTES=$(wc -c < "$TMP/tailscale.tgz" | tr -d \'[:space:]\')',
    'PACKAGE_MB=$(awk -v bytes="$PACKAGE_BYTES" \'BEGIN { printf "%.1f", bytes / 1048576 }\')',
    'printf \'%s  %s\\n\' "$TAILSCALE_SHA256" "$TMP/tailscale.tgz" | $SHA256_TOOL -c - >/dev/null 2>&1 \\',
    '  || die "tailscale 安装包 sha256 校验失败" "安装包可能不完整或被篡改，请重试；仍失败请联系管理员"',
    'ok "已下载 ${PACKAGE_MB} MB，sha256 校验通过"',
    'tar -xzf "$TMP/tailscale.tgz" -C "$TMP" tailscale tailscaled \\',
    '  || die "tailscale 安装包内容不正确"',
    'sudo install -d -m 755 /usr/local/bin',
    'sudo install -m 755 "$TMP/tailscale" /usr/local/bin/tailscale',
    'sudo install -m 755 "$TMP/tailscaled" /usr/local/bin/tailscaled',
    'ok "tailscale 已安装到 /usr/local/bin"',
    '',
    '# 4. 安装 CA 到系统信任',
    'step "安装 CA 证书"',
    `cat > "$TMP/ca.crt" <<'STARHIVE_NET_CA'`,
    input.caPem.trim(),
    'STARHIVE_NET_CA',
    'if [ "$OS" = "Darwin" ]; then',
    '  # 已信任则跳过，避免每次重跑都弹系统授权框',
    '  if ! security verify-cert -c "$TMP/ca.crt" >/dev/null 2>&1; then',
    '    log "  即将把 starhive 私有 CA 加入系统钥匙串，macOS 会弹窗要求确认（输入密码或指纹）"',
    '    log "  如果没看到弹窗，按 Cmd+Tab 或调度中心找一找；正在等待你的确认…"',
    '    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$TMP/ca.crt" \\',
    '      || die "安装 CA 失败：请在 Mac 本机的终端运行（不要经 SSH），并在弹窗中确认"',
    '    ok "CA 已加入系统钥匙串"',
    '  else',
    '    ok "CA 已在系统钥匙串中，跳过"',
    '  fi',
    'else',
    '  log "  正在把 CA 写入系统信任库…"',
    '  sudo install -d -m 755 /usr/local/share/ca-certificates',
    '  sudo install -m 644 "$TMP/ca.crt" /usr/local/share/ca-certificates/starhive-net.crt',
    '  sudo update-ca-certificates >/dev/null 2>&1 || sudo update-ca-certificates || die "安装 CA 失败"',
    '  ok "CA 已写入 /usr/local/share/ca-certificates"',
    'fi',
    '',
    '# 5. /etc/hosts 托管块：读不到现有 hosts 时停止，绝不用只含托管块的文件覆盖它',
    'step "配置 /etc/hosts"',
    ': > "$TMP/hosts"',
    'if [ -e /etc/hosts ]; then',
    '  sudo cat /etc/hosts \\',
    '    | awk \'BEGIN{skip=0} /^# starhive-net begin$/{skip=1;next} /^# starhive-net end$/{skip=0;next} !skip\' \\',
    '    > "$TMP/hosts" || die "读取 /etc/hosts 失败" "请确认 sudo 可用且 /etc/hosts 可读"',
    '  [ -s "$TMP/hosts" ] || die "/etc/hosts 内容为空或无法读取，已停止以免覆盖"',
    'fi',
    'printf \'%s\\n\' \'# starhive-net begin\' "$CONTROL_IP $CONTROL_HOST" \'# starhive-net end\' \\',
    '  >> "$TMP/hosts"',
    'sudo install -m 644 "$TMP/hosts" /etc/hosts',
    'if [ "$OS" = "Darwin" ]; then',
    '  sudo dscacheutil -flushcache 2>/dev/null || true',
    '  sudo killall -HUP mDNSResponder 2>/dev/null || true',
    'fi',
    'ok "已把 $CONTROL_HOST 指向 $CONTROL_IP"',
    '',
    '# 6. tailscaled 系统服务（Linux systemd / macOS launchd）',
    'step "安装并启动 tailscaled（启动后最多等 30 秒就绪）"',
    'if [ "$OS" = "Darwin" ]; then',
    '  PLIST=/Library/LaunchDaemons/com.tailscale.tailscaled.plist',
    '  cat > "$TMP/tailscaled.plist" <<EOF',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>com.tailscale.tailscaled</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/usr/local/bin/tailscaled</string>',
    '    <string>--state=/Library/Tailscale/tailscaled.state</string>',
    '    <string>--socket=/var/run/tailscaled.socket</string>',
    '    <string>--no-logs-no-support</string>',
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    '  <string>/var/log/tailscaled.log</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>/var/log/tailscaled.log</string>',
    '</dict>',
    '</plist>',
    'EOF',
    '  sudo install -d -m 700 /Library/Tailscale',
    '  sudo install -m 644 -o root -g wheel "$TMP/tailscaled.plist" "$PLIST"',
    '  # 先卸再装：确保用上新二进制与新 plist；bootout 收尾是异步的，bootstrap 需重试',
    '  log "  正在启动 tailscaled 服务（launchctl bootstrap 最多重试 10 秒）…"',
    '  sudo launchctl bootout system/com.tailscale.tailscaled >/dev/null 2>&1 || true',
    '  i=0',
    '  until sudo launchctl bootstrap system "$PLIST" >/dev/null 2>&1; do',
    '    i=$((i + 1))',
    '    [ "$i" -lt 10 ] || die "超时：启动 tailscaled 失败（launchctl bootstrap 10 秒内未完成）" "运行 sudo launchctl print system/com.tailscale.tailscaled 查看；tailscaled 日志在 /var/log/tailscaled.log"',
    '    if [ $((i % 5)) -eq 0 ]; then log "  … launchctl bootstrap 重试中（$i/10 秒）"; fi',
    '    sleep 1',
    '  done',
    '  READY_START=$(date +\'%s\')',
    '  i=0',
    '  until sudo -n tailscale version --daemon >/dev/null 2>&1; do',
    '    i=$((i + 1))',
    '    NOW=$(date +\'%s\')',
    '    ELAPSED=$((NOW - READY_START))',
    '    [ "$ELAPSED" -lt 30 ] \\',
    '      || die "超时：tailscaled 启动后 30 秒仍未就绪" "运行 sudo launchctl print system/com.tailscale.tailscaled 与 sudo tail -n 50 /var/log/tailscaled.log"',
    '    if [ $((i % 5)) -eq 0 ]; then log "  … 等待 tailscaled 就绪（已 ${ELAPSED} 秒/最多 30 秒）"; fi',
    '    sleep 1',
    '  done',
    '  ok "tailscaled 已就绪"',
    'else',
    '  cat > "$TMP/tailscaled.service" <<EOF',
    '[Unit]',
    'Description=Tailscale node agent (starhive)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=notify',
    'RuntimeDirectory=tailscale',
    'RuntimeDirectoryMode=0755',
    'StateDirectory=tailscale',
    'StateDirectoryMode=0700',
    'ExecStart=/usr/local/bin/tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/run/tailscale/tailscaled.sock --no-logs-no-support',
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'EOF',
    '  sudo install -d -m 755 /var/lib/tailscale /run/tailscale',
    '  sudo install -m 644 "$TMP/tailscaled.service" /etc/systemd/system/tailscaled.service',
    '  log "  正在启用并启动 tailscaled.service…"',
    '  sudo systemctl daemon-reload',
    '  sudo systemctl enable --now tailscaled.service || die "启动 tailscaled 失败" "运行 systemctl status tailscaled 查看原因"',
    '  ok "tailscaled 已启动"',
    'fi',
    '',
    '# 7. 入网（已入网则跳过）；authkey 只写入 0600 临时文件',
    'step "加入 tailnet（tailscale up 最多等 60 秒）"',
    'JOINED=0',
    'if command -v tailscale >/dev/null 2>&1; then',
    '  # 真实输出是缩进 JSON（`"BackendState": "Running"`），冒号后空白可有可无',
    '  if tailscale status --json 2>/dev/null | grep -Eq \'"BackendState"[[:space:]]*:[[:space:]]*"Running"\'; then',
    '    JOINED=1',
    '  fi',
    'fi',
    'if [ "$JOINED" = "0" ]; then',
    '  AUTH_FILE="$TMP/authkey"',
    '  (umask 077; printf \'%s\' "$AUTH_KEY" > "$AUTH_FILE")',
    '  if [ "$OS" = "Darwin" ]; then',
    '    HOST_RAW=$(scutil --get LocalHostName 2>/dev/null || hostname 2>/dev/null || true)',
    '  else',
    '    HOST_RAW=$(hostname 2>/dev/null || true)',
    '  fi',
    '  HOSTNAME_VALUE=$(printf \'%s\' "$HOST_RAW" | cut -d. -f1 | tr \'[:upper:]\' \'[:lower:]\' | tr -cd \'a-z0-9-\' | cut -c1-63)',
    '  [ -n "$HOSTNAME_VALUE" ] || HOSTNAME_VALUE=starhive-device',
    '  log "  正在执行 tailscale up（节点名：$HOSTNAME_VALUE，最多等 60 秒）…"',
    '  CURL_RC=0',
    '  sudo -n tailscale up --timeout=60s --login-server="$CONTROL_URL" --auth-key="file:$AUTH_FILE" \\',
    '    --hostname="$HOSTNAME_VALUE" --accept-dns=false \\',
    '    || CURL_RC=$?',
    '  rm -f "$AUTH_FILE"',
    '  if [ "$CURL_RC" -ne 0 ]; then',
    '    if [ "$CURL_RC" -eq 124 ]; then',
    '      die "超时：tailscale up 在 60 秒内未完成" "运行 tailscale status 查看；检查控制面入口是否可达"',
    '    fi',
    '    die "加入 tailnet 失败（authkey 可能已过期或已使用，退出码 $CURL_RC）" "请在 Web 重新生成接入命令后重试"',
    '  fi',
    '  ok "tailscale up 完成"',
    'else',
    '  ok "已在 tailnet 中，跳过 tailscale up"',
    'fi',
    '',
    '# 7.5 入网后检查到 hub 的路由走向（macOS 可自动修复冲突路由）',
    'TS_BIN=$(command -v tailscale 2>/dev/null || true)',
    '[ -n "$TS_BIN" ] || TS_BIN=/usr/local/bin/tailscale',
    '[ -x "$TS_BIN" ] || TS_BIN=\'\'',
    "TAILNET_IP=''",
    'if [ -n "$TS_BIN" ]; then',
    '  TS_VERSION=$("$TS_BIN" version 2>/dev/null | head -n 1 || true)',
    '  [ -z "$TS_VERSION" ] || log "  tailscale 版本：$TS_VERSION"',
    '  TAILNET_IP=$("$TS_BIN" ip -4 2>/dev/null | head -n 1 || true)',
    'fi',
    'if [ -n "$TAILNET_IP" ]; then',
    '  log "  本机 tailnet IP：$TAILNET_IP"',
    'else',
    '  warn "无法获取本机 tailnet IP（tailscale ip -4 无输出）"',
    'fi',
    'HUB_HOST=${HUB_URL#*://}',
    'HUB_HOST=${HUB_HOST%%/*}',
    'HUB_HOST=${HUB_HOST%%:*}',
    'case "$HUB_HOST" in',
    '  \'\'|*[!0-9.]*) HUB_IP=\'\' ;;',
    '  *) HUB_IP=$HUB_HOST ;;',
    'esac',
    'if [ -z "$HUB_IP" ]; then',
    '  warn "hub 地址不是 IPv4（$HUB_URL），跳过路由检查"',
    'elif [ "$OS" = "Darwin" ]; then',
    '  log "  检查到 hub（$HUB_IP）的路由走向…"',
    '  CUR_IF=$(route -n get "$HUB_IP" 2>/dev/null | awk \'$1=="interface:"{print $2; exit}\' || true)',
    '  CUR_GW=$(route -n get "$HUB_IP" 2>/dev/null | awk \'$1=="gateway:"{print $2; exit}\' || true)',
    "  TS_IF=''",
    '  if [ -n "$TAILNET_IP" ] && command -v ifconfig >/dev/null 2>&1; then',
    '    TS_IF=$(ifconfig 2>/dev/null | awk -v ip="$TAILNET_IP" \'/^[A-Za-z0-9]+:/{i=$1; sub(":","",i)} $1=="inet" && $2==ip {print i; exit}\' || true)',
    '  fi',
    '  if [ -n "$TS_IF" ] && [ "$CUR_IF" = "$TS_IF" ]; then',
    '    ok "到 hub 的流量走 $TS_IF（正常）"',
    '  else',
    '    warn "到 hub 的流量没有走 tailscale 接口"',
    '    log "  当前：${CUR_IF:-未知接口}${CUR_GW:+ via $CUR_GW}"',
    '    [ -z "$TS_IF" ] || log "  应走：$TS_IF（持有 $TAILNET_IP 的 utun）"',
    '    log "  冲突路由（100.64/10 且不是 utun）："',
    '    CONFLICT_ROUTES=$(netstat -rn -f inet 2>/dev/null | awk \'$1 ~ /^100\\.(64\\/10|6[4-9]\\.|[7-9][0-9]\\.|1[01][0-9]\\.|12[0-7]\\.)/ && $0 !~ /utun/ {print $0}\' | head -n 5 || true)',
    '    if [ -n "$CONFLICT_ROUTES" ]; then',
    '      printf \'%s\\n\' "$CONFLICT_ROUTES" | while IFS= read -r line; do log "    $line"; done',
    '    else',
    '      log "    （netstat 中未找到，可能是 scoped 或更具体的静态路由）"',
    '    fi',
    '    if [ -n "$CUR_IF" ] && [ -n "$TS_IF" ]; then',
    '      log "  检测到路由冲突：安装自动修复 com.starhive.tailnet-route（每 30 秒检查一次）…"',
    `      cat > "$TMP/tailnet-route.sh" <<'STARHIVE_ROUTE_FIX'`,
    ...routeFixScript.trimEnd().split('\n'),
    'STARHIVE_ROUTE_FIX',
    `      cat > "$TMP/tailnet-route.plist" <<'STARHIVE_ROUTE_PLIST'`,
    ...routeDaemonPlist.trimEnd().split('\n').map(line => `      ${line}`),
    'STARHIVE_ROUTE_PLIST',
    '      sudo install -d -m 755 /usr/local/libexec',
    '      sudo install -m 755 -o root -g wheel "$TMP/tailnet-route.sh" /usr/local/libexec/starhive-tailnet-route.sh',
    '      sudo install -m 644 -o root -g wheel "$TMP/tailnet-route.plist" /Library/LaunchDaemons/com.starhive.tailnet-route.plist',
    '      sudo launchctl bootout system/com.starhive.tailnet-route >/dev/null 2>&1 || true',
    '      sudo launchctl bootstrap system /Library/LaunchDaemons/com.starhive.tailnet-route.plist >/dev/null 2>&1 \\',
    '        || warn "route 修复守护加载失败（不影响继续；下次开机仍会尝试）"',
    '      log "  立即执行一次路由修复脚本并复查…"',
    '      sudo sh "$TMP/tailnet-route.sh" >/dev/null 2>&1 || true',
    '      AFTER_ROUTE=$(route -n get "$HUB_IP" 2>/dev/null || true)',
    '      AFTER_IF=$(printf \'%s\\n\' "$AFTER_ROUTE" | awk \'$1=="interface:"{print $2; exit}\' || true)',
    '      if [ -n "$AFTER_ROUTE" ]; then',
    '        printf \'%s\\n\' "$AFTER_ROUTE" | while IFS= read -r line; do log "    $line"; done',
    '      fi',
    '      log "  复查：到 $HUB_IP 现在走 ${AFTER_IF:-未知接口}"',
    '      if [ "$AFTER_IF" = "$TS_IF" ]; then',
    '        ok "路由已修复：流量改走 $TS_IF"',
    '      else',
    '        warn "路由仍未走 $TS_IF；守护会每 30 秒重试一次"',
    '        hint "稍后运行 route -n get $HUB_IP；也可 sudo /usr/local/libexec/starhive-tailnet-route.sh 手动触发"',
    '      fi',
    '    else',
    '      hint "请删除或调整冲突的静态路由（例如 sudo route delete -inet 100.64.0.0/10），或联系管理员"',
    '    fi',
    '  fi',
    'else',
    '  ROUTE_LINE=\'\'',
    '  if command -v ip >/dev/null 2>&1; then',
    '    ROUTE_LINE=$(ip route get "$HUB_IP" 2>/dev/null | head -n 1 || true)',
    '  fi',
    '  case "$ROUTE_LINE" in',
    '    *"dev tailscale0"*) ok "到 hub 的流量走 tailscale0（正常）" ;;',
    '    \'\') warn "无法读取到 hub 的路由（ip route get 无输出）" ;;',
    '    *)',
    '      warn "到 hub 的流量没有走 tailscale0"',
    '      log "  当前：$ROUTE_LINE"',
    '      hint "检查是否有 100.64.0.0/10 静态路由压过 tailscale0；运行 ip route get $HUB_IP 查看（Linux 不自动改路由）"',
    '      ;;',
    '  esac',
    'fi',
    '',
    '# 8. 等待 hub 的 tailnet 地址可达',
    'HUB_OK=0',
    'HUB_WAIT_SECS=${STARHIVE_JOIN_HUB_WAIT_SECS:-120}',
    'step "等待 hub 可达（最多等 ${HUB_WAIT_SECS} 秒）"',
    'log "  hub 地址：$HUB_URL"',
    'WAIT_START=$(date +\'%s\')',
    'REPORT_AT=$((WAIT_START + 5))',
    "LAST_ERR='尚未成功'",
    "ELAPSED=0",
    'while :; do',
    '  NOW=$(date +\'%s\')',
    '  ELAPSED=$((NOW - WAIT_START))',
    '  [ "$ELAPSED" -lt "$HUB_WAIT_SECS" ] || break',
    '  CURL_RC=0',
    '  curl -fsSk --noproxy \'*\' --connect-timeout 5 --max-time 20 --cacert "$TMP/ca.crt" --pinnedpubkey "$HUB_PIN" "$HUB_URL/" >/dev/null 2>&1 \\',
    '    || CURL_RC=$?',
    '  if [ "$CURL_RC" -eq 0 ]; then HUB_OK=1; break; fi',
    '  LAST_ERR=$(curl_reason "$CURL_RC")',
    '  NOW=$(date +\'%s\')',
    '  ELAPSED=$((NOW - WAIT_START))',
    '  if [ "$NOW" -ge "$REPORT_AT" ] && [ "$ELAPSED" -lt "$HUB_WAIT_SECS" ]; then',
    '    log "  … 等待 hub 可达 ${ELAPSED}/${HUB_WAIT_SECS} 秒（上次错误：$LAST_ERR）"',
    '    REPORT_AT=$((NOW + 5))',
    '  fi',
    '  sleep 2',
    'done',
    'if [ "$HUB_OK" != "1" ]; then',
    '  log "  ✗ 超时：等待 hub 可达在 ${HUB_WAIT_SECS} 秒内未完成（上次错误：$LAST_ERR）"',
    '  hint "运行 tailscale status；macOS 用 route -n get $HUB_IP，Linux 用 ip route get $HUB_IP；tailscaled 日志见 sudo tail -n 50 /var/log/tailscaled.log（macOS）或 journalctl -u tailscaled（Linux）"',
    '  die "hub 不可达（$HUB_URL）"',
    'fi',
    'ok "hub 已可达（用了 ${ELAPSED} 秒）"',
    '',
    'if [ "$MODE" = "net" ]; then',
    '  printf \'已加入 tailnet（未安装 starhive）；浏览器打开 %s 即可使用\\n\' "$HUB_URL"',
    '  exit 0',
    'fi',
    '[ -n "$JOIN_TOKEN" ] || die "接入码缺少 join token"',
    '',
    '# 9. 用 curl -K 0600 配置文件获取并执行 install.sh（token 不进 argv）',
    'step "获取并执行安装脚本（每个请求最多等 20 秒）"',
    'CONF="$TMP/curl.conf"',
    '(umask 077',
    ' printf \'url = "%s"\\n\' "$HUB_URL/i/$JOIN_TOKEN" > "$CONF"',
    ' printf \'header = "Authorization: Join %s"\\n\' "$JOIN_TOKEN" >> "$CONF"',
    ' printf \'cacert = "%s"\\n\' "$TMP/ca.crt" >> "$CONF"',
    ' printf \'pinnedpubkey = "%s"\\n\' "$HUB_PIN" >> "$CONF"',
    ')',
    'CURL_RC=0',
    'curl -fsSk --noproxy \'*\' --connect-timeout 5 --max-time 20 -K "$CONF" -o "$TMP/install.sh" \\',
    '  || CURL_RC=$?',
    'rm -f "$CONF"',
    'if [ "$CURL_RC" -ne 0 ]; then',
    '  die "获取 starhive 安装脚本失败（$(curl_reason "$CURL_RC")）" "join token 可能已过期或已使用；请在 Web 重新生成接入命令"',
    'fi',
    'ok "安装脚本已下载，开始安装设备服务（输出如下）"',
    '# 不重定向 stdin/stdout/stderr：install.sh 的进度与提示必须直接显示在屏幕上。',
    'sh "$TMP/install.sh"',
    '',
    'printf \'完成：设备已加入 tailnet 并接入 starhive\\n\'',
    'log "  完成：设备已加入 tailnet 并接入 starhive"',
    '',
  ].join('\n')
}

/** 原子写入 bootstrap 目录（join.sh 0644）。 */
export function writeJoinScript(bootstrapDir: string, content: string): string {
  mkdirSync(bootstrapDir, { recursive: true, mode: 0o700 })
  const target = join(bootstrapDir, 'join.sh')
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, { mode: 0o644 })
  renameSync(tmp, target)
  return target
}
