import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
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
  /** tailscale 静态包下载地址（同一前门 /bootstrap/<file>）。 */
  tailscaleUrl: string
  tailscaleSha256: string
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
  const tailscaleUrl = assertHttpsOrigin(input.tailscaleUrl, 'tailscale URL')
  if (!SHA256_PATTERN.test(input.tailscaleSha256)) {
    throw new Error('refusing to render join script: unsafe tailscale sha256')
  }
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
    `TAILSCALE_URL=${shq(tailscaleUrl)}`,
    `TAILSCALE_SHA256=${shq(input.tailscaleSha256)}`,
    `HUB_URL=${shq(hubTailnetUrl)}`,
    `HUB_PIN=${shq(input.hubPin)}`,
    '',
    'die() { printf \'xmvwldxe join: %s\\n\' "$*" >&2; exit 1; }',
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
    'DECODED=$(printf \'%s\' "$CODE" | cut -d. -f2 | base64 -d 2>/dev/null) \\',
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
    '',
    '# 3. 平台与依赖',
    '[ "$(uname -s)" = "Linux" ] || die "仅支持 Linux"',
    'case "$(uname -m)" in',
    '  x86_64|amd64) ;;',
    '  *) die "仅支持 x86_64（当前 $(uname -m)）" ;;',
    'esac',
    'for cmd in curl sha256sum tar base64 sed awk grep; do',
    '  command -v "$cmd" >/dev/null 2>&1 || die "缺少依赖：$cmd"',
    'done',
    '',
    'TMP=$(mktemp -d)',
    'trap \'rm -rf "$TMP"\' EXIT HUP INT TERM',
    '',
    '# 4. 校验 sha256 后安装 tailscale 静态包到 /usr/local/bin',
    'curl -fsSk --noproxy \'*\' --pinnedpubkey "$BOOTSTRAP_PIN" \\',
    '  --resolve "$CONTROL_HOST:$CONTROL_PORT:$CONTROL_IP" \\',
    '  -o "$TMP/tailscale.tgz" "$TAILSCALE_URL" \\',
    '  || die "下载 tailscale 安装包失败"',
    'printf \'%s  %s\\n\' "$TAILSCALE_SHA256" "$TMP/tailscale.tgz" | sha256sum -c - >/dev/null 2>&1 \\',
    '  || die "tailscale 安装包 sha256 校验失败"',
    'tar -xzf "$TMP/tailscale.tgz" -C "$TMP" tailscale tailscaled \\',
    '  || die "tailscale 安装包内容不正确"',
    'sudo install -m 755 "$TMP/tailscale" /usr/local/bin/tailscale',
    'sudo install -m 755 "$TMP/tailscaled" /usr/local/bin/tailscaled',
    '',
    '# 5. 安装 CA 到系统信任，写 /etc/hosts 托管块与 tailscaled.service',
    `cat > "$TMP/ca.crt" <<'STARHIVE_NET_CA'`,
    input.caPem.trim(),
    'STARHIVE_NET_CA',
    'sudo install -d -m 755 /usr/local/share/ca-certificates',
    'sudo install -m 644 "$TMP/ca.crt" /usr/local/share/ca-certificates/starhive-net.crt',
    'sudo update-ca-certificates >/dev/null 2>&1 || sudo update-ca-certificates || die "安装 CA 失败"',
    '',
    '# 读不到现有 hosts 时停止，绝不用只含托管块的文件覆盖它',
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
    '',
    'cat > "$TMP/tailscaled.service" <<EOF',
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
    'sudo install -d -m 755 /var/lib/tailscale /run/tailscale',
    'sudo install -m 644 "$TMP/tailscaled.service" /etc/systemd/system/tailscaled.service',
    'sudo systemctl daemon-reload',
    'sudo systemctl enable --now tailscaled.service || die "启动 tailscaled 失败"',
    '',
    '# 6. 入网（已入网则跳过）；authkey 只写入 0600 临时文件',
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
    '  HOSTNAME_VALUE=$(hostname 2>/dev/null | tr \'[:upper:]\' \'[:lower:]\' | tr -cd \'a-z0-9-\' | cut -c1-63)',
    '  [ -n "$HOSTNAME_VALUE" ] || HOSTNAME_VALUE=starhive-device',
    '  sudo -n tailscale up --login-server="$CONTROL_URL" --auth-key="file:$AUTH_FILE" \\',
    '    --hostname="$HOSTNAME_VALUE" --accept-dns=false \\',
    '    || { rm -f "$AUTH_FILE"; die "加入 tailnet 失败（authkey 可能已过期或已使用）"; }',
    '  rm -f "$AUTH_FILE"',
    'fi',
    '',
    '# 7. 等待 hub 的 tailnet 地址可达',
    'i=0',
    'while [ "$i" -lt 60 ]; do',
    '  if curl -fsSk --noproxy \'*\' --cacert "$TMP/ca.crt" --pinnedpubkey "$HUB_PIN" "$HUB_URL/" >/dev/null 2>&1; then',
    '    break',
    '  fi',
    '  i=$((i + 1))',
    '  sleep 2',
    'done',
    '',
    'if [ "$MODE" = "net" ]; then',
    '  printf \'已加入 tailnet（未安装 starhive）\\n\'',
    '  exit 0',
    'fi',
    '[ -n "$JOIN_TOKEN" ] || die "接入码缺少 join token"',
    '',
    '# 8. 用 curl -K 0600 配置文件获取并执行 install.sh（token 不进 argv）',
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
