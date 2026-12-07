/**
 * `install.sh` 与 `join.sh` 共用的脚本安全转义、HTTPS 校验与进度日志片段。
 */
import { shellQuote } from '../lib/common.mjs';

export const JOIN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
export const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,128}$/;
import { X509Certificate } from 'node:crypto';

export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const shq = shellQuote;
export function isSafeJoinToken(token) {
    return JOIN_TOKEN_PATTERN.test(token);
}
export function isSafeVersion(value) {
    return VERSION_PATTERN.test(value) && value !== '.' && value !== '..';
}
/** https origin（无凭据/查询/片段/前缀路径），非法返回 undefined。 */
export function normalizePublicUrl(raw) {
    if (raw === undefined)
        return undefined;
    const value = raw.trim();
    if (value === '' || /[\s'"`\\]/.test(value))
        return undefined;
    let parsed;
    try {
        parsed = new URL(value);
    }
    catch {
        return undefined;
    }
    if (parsed.protocol !== 'https:')
        return undefined;
    if (parsed.username !== '' || parsed.password !== '')
        return undefined;
    if (parsed.search !== '' || parsed.hash !== '')
        return undefined;
    if (parsed.hostname === '')
        return undefined;
    // 安装脚本固定挂在根路径（/i/<token>），不接受前缀路径。
    if (parsed.pathname !== '/' && parsed.pathname !== '')
        return undefined;
    return parsed.origin;
}
export function assertHttpsOrigin(value, field, scriptName = 'join script') {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new Error(`refusing to render ${scriptName}: invalid ${field}`);
    }
    if (url.protocol !== 'https:' ||
        url.username !== '' ||
        url.password !== '' ||
        url.search !== '' ||
        url.hash !== '' ||
        url.hostname === '') {
        throw new Error(`refusing to render ${scriptName}: unsafe ${field}`);
    }
    return url.origin;
}
/** 同 assertHttpsOrigin，但保留路径（下载地址用）。 */
export function assertHttpsUrl(value, field, scriptName = 'join script') {
    assertHttpsOrigin(value, field, scriptName);
    const href = new URL(value).href;
    if (/[\s'"\\`$]/.test(href)) {
        throw new Error(`refusing to render ${scriptName}: unsafe ${field}`);
    }
    return href;
}
/** 生成 POSIX sh 共用的步骤进度、日志与 curl 错误翻译函数。 */
export function shellLogAndCurlHelpers(stepTotal, dnsFailureLabel) {
    return [
        `STEP_TOTAL=${stepTotal}`,
        'STEP_NO=0',
        "CURRENT_STEP='启动'",
        'LOG_FILE=/dev/null',
        'LOG_TTY=0',
        'if ( : < /dev/tty ) 2>/dev/null; then LOG_TTY=1; fi',
        'log() {',
        "  line=$(printf '%s' \"$*\")",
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
        `    6) printf '${dnsFailureLabel}' ;;`,
        "    7) printf '连接被拒绝' ;;",
        "    22) printf 'HTTP 错误（如 401/403/404）' ;;",
        "    28) printf '连接超时' ;;",
        "    35|60) printf 'TLS/证书校验失败' ;;",
        "    56) printf '接收数据失败' ;;",
        '    *) printf \'curl 退出码 %s\' "$1" ;;',
        '  esac',
        '}',
    ];
}

/** 严格校验嵌入 join.sh 的 CA PEM 证书（阻断 heredoc 逃逸与非法内容）。 */
export function assertValidCaPem(rawPem, allowDryRunCa = false) {
    const caPem = typeof rawPem === 'string' ? rawPem.trim() : '';
    if (allowDryRunCa && caPem === '-----BEGIN CERTIFICATE-----\nDRY RUN\n-----END CERTIFICATE-----') {
        return caPem;
    }
    if (
        caPem === '' ||
        caPem.includes('STARHIVE_NET_CA') ||
        !/^(?:-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/]{1,76}={0,2}\r?\n)+-----END CERTIFICATE-----(?:\r?\n)*)+$/.test(caPem)
    ) {
        throw new Error('refusing to render join script: invalid CA certificate PEM');
    }
    const blocks = caPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
    if (blocks.length === 0) {
        throw new Error('refusing to render join script: missing CA certificate');
    }
    for (const block of blocks) {
        try {
            new X509Certificate(block);
        } catch {
            throw new Error('refusing to render join script: invalid X.509 CA certificate');
        }
    }
    return caPem;
}
