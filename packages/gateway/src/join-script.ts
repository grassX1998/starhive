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
    'die() { printf \'starhive join: %s\\n\' "$*" >&2; exit 1; }',
    'warn() { printf \'starhive join: %s\\n\' "$*" >&2; }',
    '',
    '# 0. 平台识别与安装包选择（无副作用，先于 sudo）',
    'OS=$(uname -s)',
    'ARCH=$(uname -m)',
    'case "$OS/$ARCH" in',
    '  Linux/x86_64|Linux/amd64) PLATFORM=linux-amd64 ;;',
    '  Darwin/arm64) PLATFORM=darwin-arm64 ;;',
    '  Darwin/x86_64) PLATFORM=darwin-amd64 ;;',
    '  *) die "暂不支持该平台：$OS $ARCH（支持 Linux x86_64 与 macOS）" ;;',
    'esac',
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
    'if [ "$TTY_OK" = "1" ]; then',
    '  sudo -v < /dev/tty || die "sudo 授权失败，无法继续安装"',
    'else',
    '  sudo -n true 2>/dev/null \\',
    '    || die "需要 sudo 权限：请在终端中运行本命令（当前无 TTY，且 sudo 需要密码）"',
    'fi',
    '',
    '# 2. 从终端隐藏读取接入码（自动化场景可用 0600 文件，仅供测试/无人值守）',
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
    'if [ "$OS" = "Darwin" ] && [ "$MODE" = "full" ]; then',
    '  die "macOS 目前只支持「只加入网络」：请在「添加设备」里勾选后重新生成接入码"',
    'fi',
    '',
    'TMP=$(mktemp -d)',
    'trap \'rm -rf "$TMP"\' EXIT HUP INT TERM',
    '',
    '# 3. 校验 sha256 后安装 tailscale 静态包到 /usr/local/bin',
    'curl -fsSk --noproxy \'*\' --pinnedpubkey "$BOOTSTRAP_PIN" \\',
    '  --resolve "$CONTROL_HOST:$CONTROL_PORT:$CONTROL_IP" \\',
    '  -o "$TMP/tailscale.tgz" "$TAILSCALE_URL" \\',
    '  || die "下载 tailscale 安装包失败"',
    'printf \'%s  %s\\n\' "$TAILSCALE_SHA256" "$TMP/tailscale.tgz" | $SHA256_TOOL -c - >/dev/null 2>&1 \\',
    '  || die "tailscale 安装包 sha256 校验失败"',
    'tar -xzf "$TMP/tailscale.tgz" -C "$TMP" tailscale tailscaled \\',
    '  || die "tailscale 安装包内容不正确"',
    'sudo install -d -m 755 /usr/local/bin',
    'sudo install -m 755 "$TMP/tailscale" /usr/local/bin/tailscale',
    'sudo install -m 755 "$TMP/tailscaled" /usr/local/bin/tailscaled',
    '',
    '# 4. 安装 CA 到系统信任',
    `cat > "$TMP/ca.crt" <<'STARHIVE_NET_CA'`,
    input.caPem.trim(),
    'STARHIVE_NET_CA',
    'if [ "$OS" = "Darwin" ]; then',
    '  # 已信任则跳过，避免每次重跑都弹系统授权框',
    '  if ! security verify-cert -c "$TMP/ca.crt" >/dev/null 2>&1; then',
    '    printf \'即将把 starhive 私有 CA 加入系统钥匙串，macOS 会弹窗要求确认（输入密码或指纹）\\n\'',
    '    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$TMP/ca.crt" \\',
    '      || die "安装 CA 失败：请在 Mac 本机的终端运行（不要经 SSH），并在弹窗中确认"',
    '  fi',
    'else',
    '  sudo install -d -m 755 /usr/local/share/ca-certificates',
    '  sudo install -m 644 "$TMP/ca.crt" /usr/local/share/ca-certificates/starhive-net.crt',
    '  sudo update-ca-certificates >/dev/null 2>&1 || sudo update-ca-certificates || die "安装 CA 失败"',
    'fi',
    '',
    '# 5. /etc/hosts 托管块：读不到现有 hosts 时停止，绝不用只含托管块的文件覆盖它',
    ': > "$TMP/hosts"',
    'if [ -e /etc/hosts ]; then',
    '  sudo cat /etc/hosts \\',
    '    | awk \'BEGIN{skip=0} /^# starhive-net begin$/{skip=1;next} /^# starhive-net end$/{skip=0;next} !skip\' \\',
    '    > "$TMP/hosts" || die "读取 /etc/hosts 失败"',
    '  [ -s "$TMP/hosts" ] || die "/etc/hosts 内容为空或无法读取，已停止以免覆盖"',
    'fi',
    'printf \'%s\\n\' \'# starhive-net begin\' "$CONTROL_IP $CONTROL_HOST" \'# starhive-net end\' \\',
    '  >> "$TMP/hosts"',
    'sudo install -m 644 "$TMP/hosts" /etc/hosts',
    'if [ "$OS" = "Darwin" ]; then',
    '  sudo dscacheutil -flushcache 2>/dev/null || true',
    '  sudo killall -HUP mDNSResponder 2>/dev/null || true',
    'fi',
    '',
    '# 6. tailscaled 系统服务（Linux systemd / macOS launchd）',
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
    '</dict>',
    '</plist>',
    'EOF',
    '  sudo install -d -m 700 /Library/Tailscale',
    '  sudo install -m 644 -o root -g wheel "$TMP/tailscaled.plist" "$PLIST"',
    '  # 先卸再装：确保用上新二进制与新 plist；bootout 收尾是异步的，bootstrap 需重试',
    '  sudo launchctl bootout system/com.tailscale.tailscaled >/dev/null 2>&1 || true',
    '  i=0',
    '  until sudo launchctl bootstrap system "$PLIST" >/dev/null 2>&1; do',
    '    i=$((i + 1))',
    '    [ "$i" -lt 10 ] || die "启动 tailscaled 失败（launchctl bootstrap）"',
    '    sleep 1',
    '  done',
    '  i=0',
    '  until sudo -n tailscale version --daemon >/dev/null 2>&1; do',
    '    i=$((i + 1))',
    '    [ "$i" -lt 30 ] || die "tailscaled 启动后 30 秒仍未就绪"',
    '    sleep 1',
    '  done',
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
    '  sudo systemctl daemon-reload',
    '  sudo systemctl enable --now tailscaled.service || die "启动 tailscaled 失败"',
    'fi',
    '',
    '# 7. 入网（已入网则跳过）；authkey 只写入 0600 临时文件',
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
    '  sudo -n tailscale up --login-server="$CONTROL_URL" --auth-key="file:$AUTH_FILE" \\',
    '    --hostname="$HOSTNAME_VALUE" --accept-dns=false \\',
    '    || { rm -f "$AUTH_FILE"; die "加入 tailnet 失败（authkey 可能已过期或已使用）"; }',
    '  rm -f "$AUTH_FILE"',
    'fi',
    '',
    '# 8. 等待 hub 的 tailnet 地址可达',
    'HUB_OK=0',
    'i=0',
    'while [ "$i" -lt 60 ]; do',
    '  if curl -fsSk --noproxy \'*\' --cacert "$TMP/ca.crt" --pinnedpubkey "$HUB_PIN" "$HUB_URL/" >/dev/null 2>&1; then',
    '    HUB_OK=1',
    '    break',
    '  fi',
    '  i=$((i + 1))',
    '  sleep 2',
    'done',
    '[ "$HUB_OK" = "1" ] || warn "已入网，但 2 分钟内没连上 hub（$HUB_URL）；可运行 tailscale status 查看"',
    '',
    'if [ "$MODE" = "net" ]; then',
    '  printf \'已加入 tailnet（未安装 starhive）；浏览器打开 %s 即可使用\\n\' "$HUB_URL"',
    '  exit 0',
    'fi',
    '[ -n "$JOIN_TOKEN" ] || die "接入码缺少 join token"',
    '',
    '# 9. 用 curl -K 0600 配置文件获取并执行 install.sh（token 不进 argv）',
    'CONF="$TMP/curl.conf"',
    '(umask 077',
    ' printf \'url = "%s"\\n\' "$HUB_URL/i/$JOIN_TOKEN" > "$CONF"',
    ' printf \'header = "Authorization: Join %s"\\n\' "$JOIN_TOKEN" >> "$CONF"',
    ' printf \'cacert = "%s"\\n\' "$TMP/ca.crt" >> "$CONF"',
    ' printf \'pinnedpubkey = "%s"\\n\' "$HUB_PIN" >> "$CONF"',
    ')',
    'curl -fsSk --noproxy \'*\' -K "$CONF" -o "$TMP/install.sh" || die "获取 starhive 安装脚本失败"',
    'rm -f "$CONF"',
    'sh "$TMP/install.sh"',
    '',
    'printf \'完成：设备已加入 tailnet 并接入 starhive\\n\'',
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
