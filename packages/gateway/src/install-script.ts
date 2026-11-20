/**
 * 动态生成设备安装脚本（architecture.md §7.3 / §7.8）。
 * 安全约束：
 * - 令牌只允许 base64url 白名单字符；地址必须是 https origin（无凭据/查询/片段）。
 * - 所有插值都经 `shq` 单引号转义；PEM 常量放单引号 heredoc，脚本不做二次求值。
 * - 令牌经 stdin 传给 `enroll --token-stdin`，不出现在进程参数中。
 *
 * macOS（LaunchDaemon）：
 * - 安装脚本在 macOS 上需要 sudo（写 /Library/LaunchDaemons、launchctl）。
 * - 设备的 openssl 可能是 LibreSSL（pkeyutl 不支持 -rawin），脚本先跑内嵌的
 *   Ed25519 自检向量：通过则本地验签；不通过则使用 hub 代验数据（生成脚本时
 *   hub 现场重验过的 manifest 版本与 tgz sha256），再用下载的 runtime 补验签。
 */

export const INSTALL_ARTIFACT_KINDS = ['runtime', 'launcher', 'broker'] as const

export type InstallArtifactKind = (typeof INSTALL_ARTIFACT_KINDS)[number]

/** install.sh 能识别的设备平台（`uname -s/-m` 映射结果）。 */
export const INSTALL_SCRIPT_PLATFORMS = ['linux-x64', 'darwin-arm64', 'darwin-x64'] as const

export type InstallScriptPlatform = (typeof INSTALL_SCRIPT_PLATFORMS)[number]

/** hub 生成脚本时现场验签 manifest 得到的钉扎值；仅用于 openssl 自检失败的设备。 */
export interface InstallArtifactPin {
  platform: InstallScriptPlatform
  kind: InstallArtifactKind
  version: string
  sha256: string
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/

/** 与制品版本号校验保持一致：单个安全路径段。 */
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,128}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/

/**
 * openssl pkeyutl 自检向量（ed25519）。公钥、消息与签名都是公开测试数据；
 * 带 `tampered` 的消息必须验签失败，防止“命令总是成功”的假阳性。
 */
const SELFTEST_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAddFmV+VEW1lxnL36JqsFAFJdCeUDmEtK+4065Y2wYWg=
-----END PUBLIC KEY-----`

const SELFTEST_MESSAGE = 'starhive install self-test v1'
const SELFTEST_TAMPERED = 'starhive install self-test v1 tampered'
const SELFTEST_SIGNATURE =
  '3cQ8SlgHQQBPxeAh6IJS3Q1TFE9luz4L8hn3FtF0yhw7MQ7+7g0iDP3JecIMtJg93NZq5lvaHffUEFRdLPXVCw=='

export function isSafeJoinToken(token: string): boolean {
  return TOKEN_PATTERN.test(token)
}

/** https origin（可选路径），用于拼安装命令；非法返回 undefined。 */
export function normalizePublicUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (value === '' || /[\s'"`\\]/.test(value)) return undefined
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  if (parsed.search !== '' || parsed.hash !== '') return undefined
  if (parsed.hostname === '') return undefined
  // 安装脚本固定挂在根路径（/i/<token>），不接受前缀路径。
  if (parsed.pathname !== '/' && parsed.pathname !== '') return undefined
  return parsed.origin
}

export function installCommand(input: {
  publicUrl: string
  serverPin: string
  token: string
}): string {
  // 设备可能设置了 https_proxy；钉扎与验证针对的是直连的 gateway，必须绕过代理。
  return `curl -fsSk --noproxy '*' --pinnedpubkey '${input.serverPin}' '${input.publicUrl}/i/${input.token}' | sh`
}

export interface InstallScriptInput {
  gatewayUrl: string
  token: string
  caPem: string
  releasePublicKeys: readonly string[]
  /** broker 私有 tmux socket（与 unit/LaunchDaemon 一致）。 */
  tmuxSocket: string
  /**
   * hub 代验数据（按设备平台写死）。openssl 自检失败时设备只看版本与摘要；
   * 缺失表示 hub 没有该平台的制品，脚本会在该平台停止。
   */
  pins?: readonly InstallArtifactPin[]
}

function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function isSafeVersion(value: string): boolean {
  return VERSION_PATTERN.test(value) && value !== '.' && value !== '..'
}

function sortedPins(input: readonly InstallArtifactPin[]): InstallArtifactPin[] {
  const seen = new Set<string>()
  const pins: InstallArtifactPin[] = []
  for (const pin of input) {
    if (!(INSTALL_SCRIPT_PLATFORMS as readonly string[]).includes(pin.platform)) {
      throw new Error('refusing to render install script: unsafe artifact platform')
    }
    if (!(INSTALL_ARTIFACT_KINDS as readonly string[]).includes(pin.kind)) {
      throw new Error('refusing to render install script: unsafe artifact kind')
    }
    if (!isSafeVersion(pin.version)) {
      throw new Error('refusing to render install script: unsafe artifact version')
    }
    if (!SHA256_PATTERN.test(pin.sha256)) {
      throw new Error('refusing to render install script: unsafe artifact sha256')
    }
    const key = `${pin.platform}|${pin.kind}`
    if (seen.has(key)) continue
    seen.add(key)
    pins.push(pin)
  }
  return pins.sort((a, b) =>
    `${a.platform}|${a.kind}`.localeCompare(`${b.platform}|${b.kind}`),
  )
}

/**
 * 生成可 `sh` 执行的安装脚本。调用方必须已经校验 token/publicUrl；
 * 这里仍做一次防御性校验，非法输入直接抛错（不生成半可信脚本）。
 */
export function buildInstallScript(input: InstallScriptInput): string {
  if (!isSafeJoinToken(input.token)) throw new Error('refusing to render install script: unsafe token')
  const gatewayUrl = normalizePublicUrl(input.gatewayUrl)
  if (gatewayUrl === undefined) {
    throw new Error('refusing to render install script: unsafe public URL')
  }
  if (input.caPem.trim() === '' || !input.caPem.includes('BEGIN CERTIFICATE')) {
    throw new Error('refusing to render install script: missing CA certificate')
  }
  if (input.releasePublicKeys.length === 0) {
    throw new Error('refusing to render install script: no trusted release keys')
  }
  if (!/^[A-Za-z0-9._-]+$/.test(input.tmuxSocket)) {
    throw new Error('refusing to render install script: unsafe tmux socket name')
  }
  const pins = sortedPins(input.pins ?? [])

  // 显式分支在前，兜底 `*)` 只在末尾添加一次。
  const pinVersionBody = [
    ...pins.map(pin => `    '${pin.platform}|${pin.kind}') printf '%s' ${shq(pin.version)} ;;`),
    '    *) ;;',
  ]
  const pinShaBody = [
    ...pins.map(pin => `    '${pin.platform}|${pin.kind}') printf '%s' ${shq(pin.sha256)} ;;`),
    '    *) ;;',
  ]

  const lines: string[] = [
    '#!/bin/sh',
    '# generated by starhive gateway — do not edit',
    'set -eu',
    '',
    `GW=${shq(gatewayUrl)}`,
    `TOKEN=${shq(input.token)}`,
    `TMUX_SOCKET=${shq(input.tmuxSocket)}`,
    '',
    'STEP_TOTAL=11',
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
    "    6) printf '无法解析 hub 域名' ;;",
    "    7) printf '连接被拒绝' ;;",
    "    22) printf 'HTTP 错误（如 401/403/404）' ;;",
    "    28) printf '连接超时' ;;",
    "    35|60) printf 'TLS/证书校验失败' ;;",
    "    56) printf '接收数据失败' ;;",
    '    *) printf \'curl 退出码 %s\' "$1" ;;',
    '  esac',
    '}',
    "STAGING=''",
    'OS=$(uname -s)',
    'ARCH=$(uname -m)',
    'cleanup() {',
    '  status=$?',
    '  trap - EXIT HUP INT TERM',
    '  [ -z "$STAGING" ] || rm -rf "$STAGING"',
    '  if [ "$status" -ne 0 ]; then',
    '    log \'\'',
    '    log "  ✗ 安装失败（退出码 $status），卡在：$CURRENT_STEP"',
    '    log "  日志文件：$LOG_FILE"',
    '    log \'  排查建议：\'',
    '    log \'    tailscale status\'',
    '    log "    tail -n 50 $LOG_FILE"',
    '    if [ "$OS" = "Darwin" ]; then',
    '      log \'    sudo launchctl print system/com.starhive.broker\'',
    '      log \'    sudo tail -n 50 /var/log/tailscaled.log\'',
    '    else',
    '      log \'    systemctl --user status starhive-broker\'',
    '      log \'    journalctl --user -u starhive-broker -n 50\'',
    '    fi',
    '  else',
    '    log \'\'',
    '    log "  日志文件：$LOG_FILE"',
    '  fi',
    '  exit "$status"',
    '}',
    'trap cleanup EXIT',
    "trap 'exit 130' HUP INT TERM",
    'if [ "$OS" = "Darwin" ]; then',
    '  LOG_DIR="$HOME/Library/Logs/starhive"',
    'else',
    '  LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/starhive"',
    'fi',
    '(umask 077; mkdir -p "$LOG_DIR") 2>/dev/null || true',
    'chmod 700 "$LOG_DIR" 2>/dev/null || true',
    'LOG_FILE="$LOG_DIR/install.log"',
    '(umask 077; printf \'\\n=== %s install.sh 开始 ===\\n\' "$(date +\'%Y-%m-%d %H:%M:%S\')" >> "$LOG_FILE") 2>/dev/null \\',
    '  || LOG_FILE=/dev/null',
    '[ "$LOG_FILE" = /dev/null ] || chmod 600 "$LOG_FILE" 2>/dev/null || true',
    'log "日志文件：$LOG_FILE"',
    'log "  平台：$OS $ARCH"',
    '',
    '# 1. 平台映射（未知平台直接给人话退出）',
    'step "识别平台"',
    'case "$OS/$ARCH" in',
    '  Linux/x86_64|Linux/amd64) PLATFORM=linux-x64 ;;',
    '  Darwin/arm64) PLATFORM=darwin-arm64 ;;',
    '  Darwin/x86_64|Darwin/amd64) PLATFORM=darwin-x64 ;;',
    '  *) die "暂不支持该平台：$OS $ARCH（支持 Linux x86_64 与 macOS Apple/Intel 芯片）" ;;',
    'esac',
    'ok "平台：$PLATFORM"',
    '',
    '# 2. 依赖与工具',
    'step "检查依赖与工具"',
    'for cmd in curl tar sed awk head hostname; do',
    '  command -v "$cmd" >/dev/null 2>&1 || die "缺少依赖：$cmd"',
    'done',
    'if command -v sha256sum >/dev/null 2>&1; then',
    '  SHA256_TOOL=sha256sum',
    'elif command -v shasum >/dev/null 2>&1; then',
    "  SHA256_TOOL='shasum -a 256'",
    'else',
    '  die "缺少依赖：sha256sum 或 shasum"',
    'fi',
    '# tmux 绝对路径会写进 unit/plist；macOS 常见 Homebrew 路径也显式找一次。',
    'TMUX_BIN=""',
    'for candidate in "$(command -v tmux 2>/dev/null || true)" /opt/homebrew/bin/tmux /usr/local/bin/tmux; do',
    '  if [ -n "$candidate" ] && [ -x "$candidate" ]; then TMUX_BIN=$candidate; break; fi',
    'done',
    '[ -n "$TMUX_BIN" ] || die "缺少依赖：tmux（macOS 可运行 brew install tmux）"',
    'if [ "$OS" = "Darwin" ]; then',
    '  # 托管模式所有 tmux 客户端都带 -N，需要 tmux >= 3.2。',
    '  TMUX_VERSION=$("$TMUX_BIN" -V 2>/dev/null | sed -n \'s/^tmux \\([0-9][0-9]*\\)\\.\\([0-9][0-9]*\\).*/\\1.\\2/p\')',
    '  case "$TMUX_VERSION" in',
    '    ""|*[!0-9.]*) die "无法识别 tmux 版本（$TMUX_BIN -V）；请运行 brew install tmux 后重试" ;;',
    '  esac',
    '  TMUX_MAJOR=${TMUX_VERSION%%.*}',
    '  TMUX_MINOR=${TMUX_VERSION#*.}',
    '  if [ "$TMUX_MAJOR" -lt 3 ] || { [ "$TMUX_MAJOR" -eq 3 ] && [ "$TMUX_MINOR" -lt 2 ]; }; then',
    '    die "tmux 版本过低（$("$TMUX_BIN" -V 2>/dev/null)）：请运行 brew install tmux 升级到 3.2 以上"',
    '  fi',
    '  for cmd in launchctl dscl sudo; do',
    '    command -v "$cmd" >/dev/null 2>&1 || die "缺少依赖：$cmd"',
    '  done',
    'else',
    '  command -v openssl >/dev/null 2>&1 || die "缺少依赖：openssl"',
    'fi',
    '',
    'ROOT="${STARHIVE_INSTALL_ROOT:-$HOME/.local/share/starhive-broker2}"',
    'case "$ROOT" in *\'"\'*) die "STARHIVE_INSTALL_ROOT 不能包含双引号" ;; esac',
    'CA_FILE="$ROOT/state/gateway-ca.pem"',
    'CREDS="$ROOT/state/credentials.json"',
    'log "  安装根目录：$ROOT"',
    '',
    'umask 077',
    'mkdir -p "$ROOT/state" "$ROOT/releases" "$ROOT/runtime"',
    'chmod 700 "$ROOT/state"',
    '',
    '# 2.5 macOS 安装需要 sudo：先取授权；无 TTY 且需要密码时人话停止。',
    'if [ "$OS" = "Darwin" ]; then',
    '  step "sudo 授权"',
    '  log "  接下来需要输入这台电脑的登录密码（用于 sudo）"',
    '  TTY_OK=0',
    '  if ( : < /dev/tty ) 2>/dev/null; then TTY_OK=1; fi',
    '  if [ "$TTY_OK" = "1" ]; then',
    '    sudo -v < /dev/tty || die "sudo 授权失败，无法安装 LaunchDaemon" "请确认输入的是本机登录密码，并在终端中直接运行本命令"',
    '  else',
    '    sudo -n true 2>/dev/null \\',
    '      || die "需要 sudo 权限：请在终端中运行本命令（当前无 TTY，且 sudo 需要密码）"',
    '  fi',
    '  ok "sudo 授权完成"',
    'else',
    '  step "sudo 授权"',
    '  sudo -n true 2>/dev/null || true',
    'fi',
    '',
    '# 3. 先写入 CA，后续所有请求都用它严格校验 TLS',
    'step "写入 CA 证书"',
    'cat > "$CA_FILE" <<\'STARHIVE_CA_PEM\'',
    input.caPem.trim(),
    'STARHIVE_CA_PEM',
    'chmod 600 "$CA_FILE"',
    'ok "CA 已写入 $CA_FILE"',
    '',
    'STAGING="$ROOT/.install-$$"',
    'rm -rf "$STAGING"',
    'mkdir -p "$STAGING/keys"',
    '',
  ]

  input.releasePublicKeys.forEach((pem, index) => {
    lines.push(
      `cat > "$STAGING/keys/release-key-${index}.pem" <<'STARHIVE_RELEASE_KEY_${index}'`,
      pem.trim(),
      `STARHIVE_RELEASE_KEY_${index}`,
    )
  })

  lines.push(
    '',
    '# 3.5 验签方式自检：openssl 支持 ed25519 -rawin 才在本地验签，否则用 hub 代验。',
    `cat > "$STAGING/selftest-key.pem" <<'STARHIVE_SELFTEST_KEY'`,
    SELFTEST_PUBLIC_KEY,
    'STARHIVE_SELFTEST_KEY',
    `cat > "$STAGING/selftest.sig.b64" <<'STARHIVE_SELFTEST_SIG'`,
    SELFTEST_SIGNATURE,
    'STARHIVE_SELFTEST_SIG',
    `printf '%s' ${shq(SELFTEST_MESSAGE)} > "$STAGING/selftest.msg"`,
    `printf '%s' ${shq(SELFTEST_TAMPERED)} > "$STAGING/selftest.bad"`,
    'step "检测验签方式"',
    'log "  正在用内嵌向量自检 openssl 是否支持 Ed25519 -rawin…"',
    'VERIFY_MODE=hub',
    'if [ "$OS" = "Darwin" ] || command -v openssl >/dev/null 2>&1; then',
    '  if openssl base64 -d -A -in "$STAGING/selftest.sig.b64" -out "$STAGING/selftest.sig" 2>/dev/null \\',
    '    && openssl pkeyutl -verify -pubin -inkey "$STAGING/selftest-key.pem" -rawin \\',
    '      -in "$STAGING/selftest.msg" -sigfile "$STAGING/selftest.sig" >/dev/null 2>&1 \\',
    '    && ! openssl pkeyutl -verify -pubin -inkey "$STAGING/selftest-key.pem" -rawin \\',
    '      -in "$STAGING/selftest.bad" -sigfile "$STAGING/selftest.sig" >/dev/null 2>&1; then',
    '    VERIFY_MODE=openssl',
    '  fi',
    'fi',
    'if [ "$VERIFY_MODE" = "openssl" ]; then',
    '  ok "验签方式：openssl 本地验签"',
    'else',
    '  ok "验签方式：hub 代验（下载后再用 runtime 补验 Ed25519 签名）"',
    'fi',
    '',
    '# 4. 鉴权：已有凭据走设备 Bearer 修复路径，否则用一次性令牌',
    'step "准备鉴权"',
    '',
    'DEVICE_ID=""',
    'DEVICE_SECRET=""',
    'CREDS_GW=""',
    'if [ -f "$CREDS" ] && [ -s "$CREDS" ]; then',
    '  DEVICE_ID=$(sed -n \'s/.*"deviceId"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$CREDS" | head -n 1)',
    '  DEVICE_SECRET=$(sed -n \'s/.*"deviceSecret"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$CREDS" | head -n 1)',
    '  CREDS_GW=$(sed -n \'s/.*"gatewayUrl"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$CREDS" | head -n 1)',
    'fi',
    'if [ -n "$DEVICE_ID" ] && [ -n "$DEVICE_SECRET" ]; then',
    '  AUTH_HEADER="Authorization: Bearer $DEVICE_ID.$DEVICE_SECRET"',
    '  NEED_ENROLL=0',
    '  echo "检测到已有凭据：修复安装（不重复 enroll）"',
    '  ok "使用已有设备凭据（修复安装）"',
    'else',
    '  AUTH_HEADER="Authorization: Join $TOKEN"',
    '  NEED_ENROLL=1',
    '  ok "使用一次性 join token（首次安装）"',
    'fi',
    '',
    'fetch_file() {',
    '  # 鉴权头写进 0600 curl 配置，token/Bearer 不进 argv。',
    '  CURL_CONF="$STAGING/curl.conf.$$"',
    '  (umask 077; printf \'header = "%s"\\n\' "$AUTH_HEADER" > "$CURL_CONF")',
    '  CURL_RC=0',
    '  curl -fsS --noproxy \'*\' --connect-timeout 5 --max-time 20 --cacert "$CA_FILE" -K "$CURL_CONF" "$GW$1" -o "$2" \\',
    '    || CURL_RC=$?',
    '  rm -f "$CURL_CONF"',
    '  if [ "$CURL_RC" -ne 0 ]; then',
    '    die "下载失败（$(curl_reason "$CURL_RC")）：$GW$1" "检查到 hub 的网络与证书；日志见 $LOG_FILE"',
    '  fi',
    '}',
    '',
    'manifest_field() {',
    '  sed -n "s/.*\\"$2\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$1" | head -n 1',
    '}',
    '',
    'pin_version() {',
    '  case "$PLATFORM|$1" in',
    ...pinVersionBody,
    '  esac',
    '}',
    '',
    'pin_sha256() {',
    '  case "$PLATFORM|$1" in',
    ...pinShaBody,
    '  esac',
    '}',
    '',
    'verify_signature() {',
    '  # manifest.sig 是 base64 文本（ed25519 64 字节）；pkeyutl 需要二进制签名。',
    '  openssl base64 -d -A -in "$2" -out "$STAGING/manifest.sig.bin" 2>/dev/null || return 1',
    '  for key in "$STAGING"/keys/release-key-*.pem; do',
    '    [ -f "$key" ] || continue',
    '    if openssl pkeyutl -verify -pubin -inkey "$key" -rawin -in "$1" -sigfile "$STAGING/manifest.sig.bin" >/dev/null 2>&1; then',
    '      return 0',
    '    fi',
    '  done',
    '  return 1',
    '}',
    '',
    'download_artifact() {',
    '  kind=$1',
    '  dir=$2',
    '  mkdir -p "$dir"',
    '  log "  下载 $kind（3 个请求，每个最多等 20 秒）…"',
    '  # 平台参数让 hub 只下发本机架构的制品；旧 hub 会忽略未知查询参数。',
    '  fetch_file "/api/install/$kind?platform=$PLATFORM" "$dir/artifact.tgz"',
    '  fetch_file "/api/install/$kind/manifest?platform=$PLATFORM" "$dir/manifest.json"',
    '  fetch_file "/api/install/$kind/signature?platform=$PLATFORM" "$dir/manifest.sig"',
    '  if [ "$VERIFY_MODE" = "openssl" ]; then',
    '    verify_signature "$dir/manifest.json" "$dir/manifest.sig" || die "签名校验失败：$kind"',
    '    expected=$(manifest_field "$dir/manifest.json" sha256)',
    '    actual=$($SHA256_TOOL "$dir/artifact.tgz" | awk \'{print $1}\')',
    '    [ "$expected" = "$actual" ] || die "sha256 不匹配：$kind"',
    '  else',
    '    # hub 代验：版本与 sha256 由生成脚本时现场验签的 manifest 写死。',
    '    pinned_version=$(pin_version "$kind")',
    '    [ -n "$pinned_version" ] \\',
    '      || die "hub 尚未提供 $PLATFORM 的 $kind 安装包，请联系管理员"',
    '    manifest_version=$(manifest_field "$dir/manifest.json" version)',
    '    [ "$manifest_version" = "$pinned_version" ] \\',
    '      || die "安装包版本与 hub 钉扎不一致：$kind"',
    '    expected=$(pin_sha256 "$kind")',
    '    actual=$($SHA256_TOOL "$dir/artifact.tgz" | awk \'{print $1}\')',
    '    [ "$expected" = "$actual" ] || die "sha256 不匹配：$kind"',
    '  fi',
    '}',
    '',
    '# 5. 下载并校验 runtime / launcher / broker',
    'step "下载并校验制品（每个请求最多等 20 秒）"',
    'download_artifact runtime "$STAGING/runtime"',
    'download_artifact launcher "$STAGING/launcher"',
    'download_artifact broker "$STAGING/broker"',
    'mkdir -p "$STAGING/runtime-x" "$STAGING/launcher-x" "$STAGING/broker-x"',
    'log "  正在解包制品…"',
    'tar -xzf "$STAGING/runtime/artifact.tgz" -C "$STAGING/runtime-x"',
    'tar -xzf "$STAGING/launcher/artifact.tgz" -C "$STAGING/launcher-x"',
    'tar -xzf "$STAGING/broker/artifact.tgz" -C "$STAGING/broker-x"',
    '[ -f "$STAGING/runtime-x/node" ] || die "runtime 制品缺少 node"',
    '[ -f "$STAGING/launcher-x/launcher.mjs" ] || die "launcher 制品缺少 launcher.mjs"',
    '[ -f "$STAGING/broker-x/main.mjs" ] || die "broker 制品缺少 main.mjs"',
    'ok "制品已下载并通过校验"',
    '',
    '# hub 代验路径的补验脚本：用下载的 runtime 的 node crypto 验 manifest 原始字节。',
    `cat > "$STAGING/verify.mjs" <<'STARHIVE_VERIFY_JS'`,
    "import { readFileSync, readdirSync } from 'node:fs'",
    "import { createPublicKey, verify } from 'node:crypto'",
    '',
    'const [keyDir, manifestPath, sigPath] = process.argv.slice(2)',
    'const manifest = readFileSync(manifestPath)',
    "const sig = Buffer.from(readFileSync(sigPath, 'utf8').trim(), 'base64')",
    "const keys = readdirSync(keyDir).filter(name => name.endsWith('.pem'))",
    'const ok = keys.some(name => {',
    '  try {',
    "    return verify(null, manifest, createPublicKey(readFileSync(`${keyDir}/${name}`)), sig)",
    '  } catch {',
    '    return false',
    '  }',
    '})',
    'process.exit(ok ? 0 : 1)',
    'STARHIVE_VERIFY_JS',
    '',
    '# 6. 原子切换（runtime 保留 .prev）',
    'step "切换安装版本"',
    'chmod 755 "$STAGING/runtime-x/node"',
    'if [ -f "$ROOT/runtime/node" ]; then mv "$ROOT/runtime/node" "$ROOT/runtime/node.prev"; fi',
    'mv "$STAGING/runtime-x/node" "$ROOT/runtime/node"',
    'rollback_runtime() {',
    '  if [ -f "$ROOT/runtime/node.prev" ] && [ -s "$ROOT/runtime/node.prev" ]; then',
    '    mv -f "$ROOT/runtime/node.prev" "$ROOT/runtime/node"',
    '  else',
    '    rm -f "$ROOT/runtime/node"',
    '  fi',
    '}',
    '',
    'if [ "$VERIFY_MODE" = "hub" ]; then',
    '  # 安装落地前用新 runtime 对 launcher/broker manifest 补一次 Ed25519 验签；',
    '  # 失败则恢复旧 runtime，staging 由 trap 清理（不留下半安装状态）。',
    '  if ! "$ROOT/runtime/node" "$STAGING/verify.mjs" "$STAGING/keys" \\',
    '    "$STAGING/launcher/manifest.json" "$STAGING/launcher/manifest.sig"; then',
    '    rollback_runtime',
    '    die "launcher 的 Ed25519 验签失败（runtime 补验），已回滚安装"',
    '  fi',
    '  if ! "$ROOT/runtime/node" "$STAGING/verify.mjs" "$STAGING/keys" \\',
    '    "$STAGING/broker/manifest.json" "$STAGING/broker/manifest.sig"; then',
    '    rollback_runtime',
    '    die "broker 的 Ed25519 验签失败（runtime 补验），已回滚安装"',
    '  fi',
    'fi',
    '',
    'chmod 644 "$STAGING/launcher-x/launcher.mjs"',
    'mv "$STAGING/launcher-x/launcher.mjs" "$ROOT/launcher.mjs"',
    'VERSION=$(manifest_field "$STAGING/broker/manifest.json" version)',
    '[ -n "$VERSION" ] || die "broker manifest 缺少 version"',
    'case "$VERSION" in */*|..|.) die "非法 broker 版本号" ;; esac',
    'log "  制品版本：$VERSION"',
    'RELEASE_DIR="$ROOT/releases/$VERSION"',
    'rm -rf "$RELEASE_DIR"',
    'mv "$STAGING/broker-x" "$RELEASE_DIR"',
    'cp "$STAGING/broker/manifest.json" "$RELEASE_DIR/manifest.json"',
    'chmod 600 "$RELEASE_DIR/manifest.json"',
    '# 同目录临时链接 + rename(2) 原子替换：macOS 的 mv 没有 -T，BSD mv 对目录符号链接',
    '# 会“移入目录”，所以用 runtime 的 node 直接调 rename。',
    'ln -sfn "releases/$VERSION" "$ROOT/current.tmp.$$"',
    '"$ROOT/runtime/node" -e \'require("node:fs").renameSync(process.argv.slice(-2)[0], process.argv.slice(-2)[1])\' \\',
    '  "$ROOT/current.tmp.$$" "$ROOT/current"',
    'ok "已切换到版本 $VERSION"',
    '',
    '# 6.5 修复路径：凭据里的 gateway 地址与本次安装命令不一致时原子更新（只改 gatewayUrl）',
    'if [ -n "$CREDS_GW" ] && [ "$CREDS_GW" != "$GW" ]; then',
    '  echo "更新 gateway 地址：$CREDS_GW -> $GW"',
    '  "$ROOT/runtime/node" "$ROOT/current/main.mjs" set-gateway "$GW" --root "$ROOT" \\',
    '    || die "更新 gateway 地址失败"',
    'fi',
    '',
    '# 7. 信任发布公钥与 tmux 配置',
    'for key in "$STAGING"/keys/release-key-*.pem; do',
    '  [ -f "$key" ] || continue',
    '  "$ROOT/runtime/node" "$ROOT/current/main.mjs" trust add "$key" --root "$ROOT" >/dev/null',
    'done',
    'cat > "$ROOT/tmux.conf" <<\'STARHIVE_TMUX_CONF\'',
    'set -g exit-empty off',
    'set -g status off',
    'STARHIVE_TMUX_CONF',
    'chmod 600 "$ROOT/tmux.conf"',
    '',
    '# 8. enroll（令牌经 stdin）',
    'step "enroll 设备"',
    'if [ "$NEED_ENROLL" = "1" ]; then',
    '  echo "正在 enroll..."',
    '  log "  正在向 hub 注册设备（联网操作，通常几秒内完成）…"',
    '  printf \'%s\' "$TOKEN" | "$ROOT/runtime/node" "$ROOT/current/main.mjs" enroll \\',
    '    --gateway "$GW" --ca "$CA_FILE" --token-stdin --root "$ROOT" \\',
    '    || die "enroll 失败（令牌可能已被使用或过期，请在 Web 重新生成安装命令）"',
    '  ok "设备已注册"',
    'else',
    '  ok "已有凭据，跳过 enroll"',
    'fi',
    '',
    '# 9. 托管：macOS 用 LaunchDaemon（开机即运行），Linux 用 systemd user unit',
    'step "安装并启动设备服务"',
    'if [ "$OS" = "Darwin" ]; then',
    '  INSTALL_USER=$(id -un)',
    '  INSTALL_HOME=$HOME',
    '  LAUNCHD_DIR="${STARHIVE_LAUNCHD_DIR:-/Library/LaunchDaemons}"',
    '  [ -d "$LAUNCHD_DIR" ] || die "LaunchDaemon 目录不存在：$LAUNCHD_DIR"',
    '  INSTALL_SHELL=$(dscl . -read "/Users/$INSTALL_USER" UserShell 2>/dev/null | sed -n \'s/^UserShell:[[:space:]]*//p\')',
    '  [ -n "$INSTALL_SHELL" ] || INSTALL_SHELL=/bin/zsh',
    '  TMUX_TMPDIR="$ROOT/tmux"',
    '  mkdir -p "$TMUX_TMPDIR"',
    '  chmod 700 "$TMUX_TMPDIR"',
    '  LOG_DIR="$INSTALL_HOME/Library/Logs/starhive"',
    '  mkdir -p "$LOG_DIR"',
    '  chmod 700 "$LOG_DIR"',
    '  xml_escape() { printf \'%s\' "$1" | sed -e \'s/&/\\&amp;/g\' -e \'s/</\\&lt;/g\' -e \'s/>/\\&gt;/g\'; }',
    '  XML_ROOT=$(xml_escape "$ROOT")',
    '  XML_USER=$(xml_escape "$INSTALL_USER")',
    '  XML_HOME=$(xml_escape "$INSTALL_HOME")',
    '  XML_SHELL=$(xml_escape "$INSTALL_SHELL")',
    '  XML_TMUX_BIN=$(xml_escape "$TMUX_BIN")',
    '  XML_TMUX_TMPDIR=$(xml_escape "$TMUX_TMPDIR")',
    '  XML_LOG_DIR=$(xml_escape "$LOG_DIR")',
    '  cat > "$STAGING/com.starhive.tmux.plist" <<EOF',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>com.starhive.tmux</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>$XML_TMUX_BIN</string>',
    '    <string>-L</string>',
    '    <string>$TMUX_SOCKET</string>',
    '    <string>-f</string>',
    '    <string>$XML_ROOT/tmux.conf</string>',
    '    <string>-D</string>',
    '  </array>',
    '  <key>UserName</key>',
    '  <string>$XML_USER</string>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>STARHIVE_SUPERVISOR</key>',
    '    <string>launchd</string>',
    '    <key>HOME</key>',
    '    <string>$XML_HOME</string>',
    '    <key>USER</key>',
    '    <string>$XML_USER</string>',
    '    <key>LOGNAME</key>',
    '    <string>$XML_USER</string>',
    '    <key>SHELL</key>',
    '    <string>$XML_SHELL</string>',
    '    <key>PATH</key>',
    '    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
    '    <key>TMUX_TMPDIR</key>',
    '    <string>$XML_TMUX_TMPDIR</string>',
    '    <key>LANG</key>',
    '    <string>en_US.UTF-8</string>',
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    '  <string>$XML_LOG_DIR/tmux.log</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>$XML_LOG_DIR/tmux.log</string>',
    '</dict>',
    '</plist>',
    'EOF',
    '  cat > "$STAGING/com.starhive.broker.plist" <<EOF',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>com.starhive.broker</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>$XML_ROOT/runtime/node</string>',
    '    <string>$XML_ROOT/launcher.mjs</string>',
    '    <string>--root</string>',
    '    <string>$XML_ROOT</string>',
    '    <string>--</string>',
    '    <string>run</string>',
    '    <string>--root</string>',
    '    <string>$XML_ROOT</string>',
    '    <string>--tmux-socket</string>',
    '    <string>$TMUX_SOCKET</string>',
    '    <string>--tmux-managed</string>',
    '  </array>',
    '  <key>UserName</key>',
    '  <string>$XML_USER</string>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>STARHIVE_SUPERVISOR</key>',
    '    <string>launchd</string>',
    '    <key>HOME</key>',
    '    <string>$XML_HOME</string>',
    '    <key>USER</key>',
    '    <string>$XML_USER</string>',
    '    <key>LOGNAME</key>',
    '    <string>$XML_USER</string>',
    '    <key>SHELL</key>',
    '    <string>$XML_SHELL</string>',
    '    <key>PATH</key>',
    '    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
    '    <key>TMUX_TMPDIR</key>',
    '    <string>$XML_TMUX_TMPDIR</string>',
    '    <key>LANG</key>',
    '    <string>en_US.UTF-8</string>',
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>StandardOutPath</key>',
    '  <string>$XML_LOG_DIR/broker.log</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>$XML_LOG_DIR/broker.log</string>',
    '</dict>',
    '</plist>',
    'EOF',
    '  sudo install -m 644 -o root -g wheel "$STAGING/com.starhive.tmux.plist" \\',
    '    "$LAUNCHD_DIR/com.starhive.tmux.plist"',
    '  sudo install -m 644 -o root -g wheel "$STAGING/com.starhive.broker.plist" \\',
    '    "$LAUNCHD_DIR/com.starhive.broker.plist"',
    '  # 修复安装只重载 broker：tmux 已在运行时保持不动，会话不断。',
    '  RELOAD_TMUX=1',
    '  if [ "$NEED_ENROLL" = "0" ] && [ -f "$LAUNCHD_DIR/com.starhive.tmux.plist" ] \\',
    '    && sudo launchctl print system/com.starhive.tmux >/dev/null 2>&1; then',
    '    RELOAD_TMUX=0',
    '    echo "tmux 服务已在运行，保持不动"',
    '  fi',
    '  if [ "$RELOAD_TMUX" = "1" ]; then',
    '    log "  加载 tmux 服务（launchctl bootstrap 最多重试 10 秒）…"',
    '    sudo launchctl bootout system/com.starhive.tmux >/dev/null 2>&1 || true',
    '    i=0',
    '    until sudo launchctl bootstrap system "$LAUNCHD_DIR/com.starhive.tmux.plist" >/dev/null 2>&1; do',
    '      i=$((i + 1))',
    '      [ "$i" -lt 10 ] || die "超时：启动 tmux 服务在 10 秒内未完成（launchctl bootstrap）" "运行 sudo launchctl print system/com.starhive.tmux 查看"',
    '      if [ $((i % 5)) -eq 0 ]; then log "  … tmux launchctl bootstrap 重试中（$i/10 秒）"; fi',
    '      sleep 1',
    '    done',
    '    ok "tmux 服务已启动"',
    '  fi',
    '  log "  加载 broker 服务（launchctl bootstrap 最多重试 10 秒）…"',
    '  sudo launchctl bootout system/com.starhive.broker >/dev/null 2>&1 || true',
    '  i=0',
    '  until sudo launchctl bootstrap system "$LAUNCHD_DIR/com.starhive.broker.plist" >/dev/null 2>&1; do',
    '    i=$((i + 1))',
    '    [ "$i" -lt 10 ] || die "超时：启动 broker 服务在 10 秒内未完成（launchctl bootstrap）" "运行 sudo launchctl print system/com.starhive.broker 查看"',
    '    if [ $((i % 5)) -eq 0 ]; then log "  … broker launchctl bootstrap 重试中（$i/10 秒）"; fi',
    '    sleep 1',
    '  done',
    '  ok "broker 服务已启动"',
    'else',
    '  SYSTEMD=1',
    '  if [ "${STARHIVE_NO_SYSTEMD:-0}" = "1" ]; then SYSTEMD=0; fi',
    '  if [ "$SYSTEMD" = "1" ]; then',
    '    if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then',
    '      SYSTEMD=0',
    '      echo "提示：未检测到可用的 systemd user manager，已安装但未创建 unit。"',
    '    fi',
    '  fi',
    '  TMUX_UNIT="$(cat <<EOF',
    '[Unit]',
    'Description=starhive tmux server',
    'After=default.target',
    '',
    '[Service]',
    'Type=simple',
    'ExecStart="$TMUX_BIN" -L $TMUX_SOCKET -f "$ROOT/tmux.conf" -D',
    'ExecStop="$TMUX_BIN" -L $TMUX_SOCKET kill-server',
    'Restart=on-failure',
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=default.target',
    'EOF',
    ')"',
    '  BROKER_UNIT="$(cat <<EOF',
    '[Unit]',
    'Description=starhive broker',
    'Wants=starhive-tmux.service',
    'After=starhive-tmux.service network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'ExecStart="$ROOT/runtime/node" "$ROOT/launcher.mjs" --root "$ROOT" -- run --root "$ROOT" --tmux-socket $TMUX_SOCKET --tmux-managed',
    'Restart=always',
    'RestartSec=5',
    'RestartPreventExitStatus=78',
    'KillMode=mixed',
    'TimeoutStopSec=30',
    'UMask=0077',
    'NoNewPrivileges=true',
    '',
    '[Install]',
    'WantedBy=default.target',
    'EOF',
    ')"',
    '  if [ "$SYSTEMD" = "1" ]; then',
    '    UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"',
    '    mkdir -p "$UNIT_DIR"',
    '    printf \'%s\\n\' "$TMUX_UNIT" > "$UNIT_DIR/starhive-tmux.service"',
    '    printf \'%s\\n\' "$BROKER_UNIT" > "$UNIT_DIR/starhive-broker.service"',
    '    log "  启用 starhive-tmux / starhive-broker（systemctl 最多等 60 秒）…"',
    '    systemctl --user daemon-reload',
    '    if command -v timeout >/dev/null 2>&1; then',
    '      timeout 60 systemctl --user enable --now starhive-tmux.service starhive-broker.service \\',
    '        || die "超时或失败：systemctl enable 在 60 秒内未完成" "已安装文件；运行 systemctl --user status starhive-broker 查看"',
    '    else',
    '      systemctl --user enable --now starhive-tmux.service starhive-broker.service \\',
    '        || die "systemctl enable 失败；已安装文件，请检查 user manager"',
    '    fi',
    '    ok "systemd 服务已启用"',
    '  else',
    '    echo "----- starhive-tmux.service（未写入） -----"',
    '    printf \'%s\\n\' "$TMUX_UNIT"',
    '    echo "----- starhive-broker.service（未写入） -----"',
    '    printf \'%s\\n\' "$BROKER_UNIT"',
    '  fi',
    'fi',
    '',
    '# 10. 验证设备服务已连上 hub（最多等 30 秒，失败只告警不中断安装）',
    'VERIFY_SECS=${STARHIVE_INSTALL_VERIFY_SECS:-30}',
    'step "验证设备服务（最多等 ${VERIFY_SECS} 秒）"',
    'VERIFIED=0',
    'VERIFY_START=$(date +\'%s\')',
    'REPORT_AT=$((VERIFY_START + 5))',
    "ELAPSED=0",
    'RUNNING=0',
    'HELLO=0',
    'while :; do',
    '  NOW=$(date +\'%s\')',
    '  ELAPSED=$((NOW - VERIFY_START))',
    '  [ "$ELAPSED" -lt "$VERIFY_SECS" ] || break',
    '  if [ "$OS" = "Darwin" ]; then',
    '    RUNNING=$(sudo launchctl print system/com.starhive.broker 2>/dev/null | grep -c \'state = running\' || true)',
    '    HELLO=$(grep -c \'hello accepted\' "$HOME/Library/Logs/starhive/broker.log" 2>/dev/null || true)',
    '  else',
    '    RUNNING=$(systemctl --user is-active starhive-broker 2>/dev/null | grep -c \'^active\' || true)',
    '    HELLO=$(journalctl --user -u starhive-broker -n 50 --no-pager 2>/dev/null | grep -c \'hello accepted\' || true)',
    '  fi',
    '  if [ "${RUNNING:-0}" -gt 0 ] && [ "${HELLO:-0}" -gt 0 ]; then VERIFIED=1; break; fi',
    '  NOW=$(date +\'%s\')',
    '  ELAPSED=$((NOW - VERIFY_START))',
    '  if [ "$NOW" -ge "$REPORT_AT" ] && [ "$ELAPSED" -lt "$VERIFY_SECS" ]; then',
    '    log "  … 等待设备服务上线 ${ELAPSED}/${VERIFY_SECS} 秒（服务运行：${RUNNING:-0}，hello 日志：${HELLO:-0}）"',
    '    REPORT_AT=$((NOW + 5))',
    '  fi',
    '  sleep 2',
    'done',
    'if [ "$VERIFIED" = "1" ]; then',
    '  ok "设备服务已连上 hub"',
    'else',
    '  log "  ✗ 超时：等待设备服务连上 hub 在 ${VERIFY_SECS} 秒内未完成"',
    '  warn "设备文件已安装，但暂未确认服务已连上 hub（不影响安装完成）"',
    '  if [ "$OS" = "Darwin" ]; then',
    '    hint "运行 sudo launchctl print system/com.starhive.broker；查看 tail -n 50 $HOME/Library/Logs/starhive/broker.log"',
    '  else',
    '    hint "运行 systemctl --user status starhive-broker；查看 journalctl --user -u starhive-broker -n 50"',
    '  fi',
    'fi',
    '',
    'printf \'已接入：%s\\n\' "$(hostname)"',
    '',
  )

  return `${lines.join('\n')}\n`
}
