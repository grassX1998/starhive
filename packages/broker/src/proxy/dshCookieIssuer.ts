import { createHash, createHmac } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { ProxyIssueUpstreamAuthResponse } from '@starhive/protocol'

import { BrokerRequestError } from '../rpc/router.js'

export const DEFAULT_DSH_COOKIE_TTL_MS = 15 * 60 * 1000
export const DSH_BROWSER_NONCE_BYTES = 16
const DSH_SECRET_BYTES = 32
const DSH_COOKIE_PREFIX = 'dsh-auth-'
const DSH_COOKIE_PAYLOAD_VERSION = 1
const DSH_STORED_SECRET_VERSION = 1
const DSH_CREDENTIALS_FILENAME = '.credentials.yaml'
const DSH_AUTH_RECORD_KEY = 'client-connection/browser-session'
const POSIX_GROUP_OTHER_MASK = 0o077
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/

export interface IssueDshBrowserCookieInput {
  authority: string
  dshHome?: string
  homeDir?: string
  brokerRoot?: string | null
  selfDeviceId: string
  nowMs?: number
  ttlMs?: number
  /** 测试可注入平台（默认 `process.platform`）。 */
  platform?: NodeJS.Platform
  /** 测试可注入本机网卡地址列表（默认来自 `os.networkInterfaces()`）。 */
  localAddresses?: readonly string[]
}

function encodeBase64Url(value: Buffer): string {
  return value.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - (value.length % 4)) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

function normalizeHostLiteral(raw: string): string {
  let host = raw.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  const zoneIdx = host.indexOf('%')
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx)
  }
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length)
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) {
      return tail
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
    if (hexMatch !== null) {
      const hi = Number.parseInt(hexMatch[1]!, 16)
      const lo = Number.parseInt(hexMatch[2]!, 16)
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
    }
  }
  if (host === '0:0:0:0:0:0:0:1') return '::1'
  return host
}

function isLoopbackHost(normalizedHost: string): boolean {
  if (normalizedHost === 'localhost' || normalizedHost === '::1') return true
  const parts = normalizedHost.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

export function collectLocalNetworkAddresses(): string[] {
  const ifaces = os.networkInterfaces()
  const result: string[] = []
  for (const entries of Object.values(ifaces)) {
    if (entries === undefined) continue
    for (const entry of entries) {
      if (typeof entry.address === 'string' && entry.address.length > 0) {
        result.push(entry.address)
      }
    }
  }
  return result
}

/**
 * 校验并提取 `authority` 的主机部分：
 * - HTTPS 下为 `https://host[:port]`（与 dsh `BrowserAuth` `url.origin` 一致）；
 * - HTTP 下为 `host[:port]`（与 dsh `BrowserAuth` `url.host` 一致）；
 * - 拒绝任何非规范形式、路径/凭据注入或非本机归属地址。
 */
export function parseAndAssertLocalAuthority(
  authority: string,
  localAddresses?: readonly string[],
): { canonicalAuthority: string; host: string } {
  const trimmed = authority.trim()
  if (trimmed === '' || trimmed !== authority || /\s/.test(authority)) {
    throw new BrokerRequestError('BAD_REQUEST', 'invalid dsh authority format')
  }

  let parsed: URL
  if (authority.startsWith('https://')) {
    try {
      parsed = new URL(authority)
    } catch {
      throw new BrokerRequestError('BAD_REQUEST', 'invalid https dsh authority')
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.origin !== authority
    ) {
      throw new BrokerRequestError('BAD_REQUEST', 'non-canonical https dsh authority')
    }
  } else {
    if (/[/@?#]/.test(authority) || authority.includes('://')) {
      throw new BrokerRequestError('BAD_REQUEST', 'invalid http dsh authority')
    }
    try {
      parsed = new URL(`http://${authority}`)
    } catch {
      throw new BrokerRequestError('BAD_REQUEST', 'invalid http dsh authority')
    }
    if (
      parsed.protocol !== 'http:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.host !== authority
    ) {
      throw new BrokerRequestError('BAD_REQUEST', 'non-canonical http dsh authority')
    }
  }

  const host = normalizeHostLiteral(parsed.hostname)
  if (!isLoopbackHost(host)) {
    const localSet = new Set(
      (localAddresses ?? collectLocalNetworkAddresses()).map(normalizeHostLiteral),
    )
    if (!localSet.has(host)) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `authority host "${host}" does not belong to this node`,
      )
    }
  }

  return { canonicalAuthority: authority, host }
}

function isPathInside(candidate: string, parentDir: string, platform: NodeJS.Platform): boolean {
  const normCandidate = platform === 'win32' ? candidate.toLowerCase() : candidate
  const normParent = platform === 'win32' ? parentDir.toLowerCase() : parentDir
  const rel = path.relative(normParent, normCandidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function resolveDshCredentialsPath(
  dshHome: string | undefined,
  homeDir: string,
  brokerRoot: string | null | undefined,
  platform: NodeJS.Platform,
): string {
  let baseDir: string
  if (dshHome === undefined) {
    baseDir = path.join(homeDir, '.dsh')
  } else {
    if (dshHome.includes('\0')) {
      throw new BrokerRequestError('BAD_REQUEST', 'invalid dshHome path')
    }
    const trimmed = dshHome.trim()
    if (trimmed === '') {
      throw new BrokerRequestError('BAD_REQUEST', 'dshHome cannot be empty')
    }
    if (trimmed === '~') {
      baseDir = homeDir
    } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      baseDir = path.join(homeDir, trimmed.slice(2))
    } else {
      baseDir = path.resolve(trimmed)
    }
  }

  const credentialsPath = path.resolve(baseDir, DSH_CREDENTIALS_FILENAME)

  if (brokerRoot !== null && brokerRoot !== undefined && brokerRoot.trim() !== '') {
    const stateDir = path.resolve(brokerRoot, 'state')
    if (isPathInside(credentialsPath, stateDir, platform)) {
      throw new BrokerRequestError('UNAUTHORIZED', 'reading credentials from Starhive state directory is forbidden')
    }
    try {
      const realCred = realpathSync(credentialsPath)
      const realState = realpathSync(stateDir)
      if (isPathInside(realCred, realState, platform)) {
        throw new BrokerRequestError('UNAUTHORIZED', 'reading credentials from Starhive state directory is forbidden')
      }
    } catch (err) {
      if (err instanceof BrokerRequestError) throw err
      // ENOENT on stateDir or credentialsPath is checked later by statSync
    }
  }

  return credentialsPath
}

function stripYamlInlineComment(raw: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim()
    }
  }
  return raw.trim()
}

function parseYamlScalar(raw: string): string {
  const cleaned = stripYamlInlineComment(raw)
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    try {
      const parsed = JSON.parse(cleaned) as unknown
      return typeof parsed === 'string' ? parsed : cleaned.slice(1, -1)
    } catch {
      return cleaned.slice(1, -1)
    }
  }
  if (cleaned.length >= 2 && cleaned.startsWith("'") && cleaned.endsWith("'")) {
    return cleaned.slice(1, -1).replaceAll("''", "'")
  }
  return cleaned
}

function splitYamlKeyValue(content: string): { key: string; value: string } | null {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && content[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === ':' && !inSingle && !inDouble) {
      const next = content[i + 1]
      if (next === undefined || next === ' ' || next === '\t') {
        const key = parseYamlScalar(content.slice(0, i))
        const value = content.slice(i + 1).trim()
        return key.length > 0 ? { key, value } : null
      }
    }
  }
  return null
}

/**
 * 仅从 `$DSH_HOME/.credentials.yaml` 提取 `records['client-connection/browser-session']` 的签名密钥：
 * - 绝不读取、缓存或透出 `refs` 或其他 `records` 凭据；
 * - 任何错误消息绝不回显文件内容或原始 secret。
 */
export function extractDshBrowserSessionSecret(yamlText: string): Buffer {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n')

  let docVersion: string | undefined
  let recordsIndent: number | null = null
  let targetRecordIndent: number | null = null
  let payloadIndent: number | null = null

  let recordKind: string | undefined
  let payloadVersion: string | undefined
  let secretRaw: string | undefined

  for (const rawLine of lines) {
    if (rawLine.trim() === '' || rawLine.trimStart().startsWith('#')) continue
    const indent = rawLine.length - rawLine.trimStart().length
    const trimmed = rawLine.trimStart()

    // 退出更深层块
    if (payloadIndent !== null && indent <= payloadIndent) {
      payloadIndent = null
    }
    if (targetRecordIndent !== null && indent <= targetRecordIndent) {
      targetRecordIndent = null
    }
    if (recordsIndent !== null && indent <= recordsIndent) {
      recordsIndent = null
    }

    const kv = splitYamlKeyValue(trimmed)
    if (kv === null) continue

    if (indent === 0) {
      if (kv.key === 'version') {
        docVersion = parseYamlScalar(kv.value)
      } else if (kv.key === 'records' && stripYamlInlineComment(kv.value) === '') {
        recordsIndent = indent
      }
      continue
    }

    if (recordsIndent !== null && targetRecordIndent === null) {
      if (kv.key === DSH_AUTH_RECORD_KEY && stripYamlInlineComment(kv.value) === '') {
        targetRecordIndent = indent
      }
      continue
    }

    if (targetRecordIndent !== null && payloadIndent === null) {
      if (kv.key === 'kind') {
        recordKind = parseYamlScalar(kv.value)
      } else if (kv.key === 'payload' && stripYamlInlineComment(kv.value) === '') {
        payloadIndent = indent
      }
      continue
    }

    if (payloadIndent !== null) {
      if (kv.key === 'version') {
        payloadVersion = parseYamlScalar(kv.value)
      } else if (kv.key === 'secret') {
        secretRaw = parseYamlScalar(kv.value)
      }
    }
  }

  if (docVersion !== '1') {
    throw new BrokerRequestError('BAD_REQUEST', 'dsh credentials document version is missing or unsupported')
  }
  if (recordKind !== 'grant' || payloadVersion !== String(DSH_STORED_SECRET_VERSION) || secretRaw === undefined) {
    throw new BrokerRequestError('NOT_FOUND', 'dsh browser-session credential record not found or invalid')
  }

  const secret = decodeBase64Url(secretRaw)
  if (secret === undefined || secret.byteLength !== DSH_SECRET_BYTES) {
    throw new BrokerRequestError('BAD_REQUEST', 'dsh browser-session secret has invalid encoding or length')
  }
  return secret
}

export function computeDshCookieName(authority: string): string {
  return DSH_COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest())
}

export function computeStableDshNonce(selfDeviceId: string, authority: string): string {
  return encodeBase64Url(
    createHash('sha256')
      .update(`starhive-dsh-proxy:v1:${selfDeviceId}:${authority}`)
      .digest()
      .subarray(0, DSH_BROWSER_NONCE_BYTES),
  )
}

/**
 * 在目标节点原地读取 `$DSH_HOME/.credentials.yaml` 中的 `client-connection/browser-session` 密钥，
 * 并按 `@deepseek-ai/dsh` `BrowserAuth` v1 规范签发绑定 `authority` 的 15 分钟短效 Cookie。
 * 原始 secret 永不离机、永不写入日志。
 */
export function issueDshBrowserCookie(
  input: IssueDshBrowserCookieInput,
): ProxyIssueUpstreamAuthResponse {
  const platform = input.platform ?? process.platform
  const homeDir = input.homeDir ?? os.homedir()
  const ttlMs = input.ttlMs ?? DEFAULT_DSH_COOKIE_TTL_MS
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new BrokerRequestError('BAD_REQUEST', 'invalid cookie ttlMs')
  }

  const { canonicalAuthority } = parseAndAssertLocalAuthority(
    input.authority,
    input.localAddresses,
  )

  const credentialsPath = resolveDshCredentialsPath(
    input.dshHome,
    homeDir,
    input.brokerRoot,
    platform,
  )

  let st: ReturnType<typeof statSync>
  try {
    st = statSync(credentialsPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      throw new BrokerRequestError('NOT_FOUND', 'dsh credentials file not found on target node')
    }
    throw new BrokerRequestError('INTERNAL', 'failed to stat dsh credentials file')
  }

  if (!st.isFile()) {
    throw new BrokerRequestError('BAD_REQUEST', 'dsh credentials path is not a regular file')
  }

  // Windows 节点不具备 POSIX permission bits（ACL 不可通过 mode 表示），仅在 POSIX 平台校验权限不过宽
  if (platform !== 'win32' && (st.mode & POSIX_GROUP_OTHER_MASK) !== 0) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      'dsh credentials file is readable beyond owner; expected chmod 600',
    )
  }

  let yamlText: string
  try {
    yamlText = readFileSync(credentialsPath, 'utf8')
  } catch {
    throw new BrokerRequestError('INTERNAL', 'failed to read dsh credentials file')
  }

  const secret = extractDshBrowserSessionSecret(yamlText)
  const issuedAt = input.nowMs ?? Date.now()
  const expiresAt = issuedAt + ttlMs
  const nonce = computeStableDshNonce(input.selfDeviceId, canonicalAuthority)

  const payload = {
    version: DSH_COOKIE_PAYLOAD_VERSION,
    authority: canonicalAuthority,
    issuedAt,
    expiresAt,
    nonce,
  }
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = encodeBase64Url(createHmac('sha256', secret).update(body).digest())

  return {
    cookieName: computeDshCookieName(canonicalAuthority),
    cookieValue: `v${DSH_COOKIE_PAYLOAD_VERSION}.${body}.${sig}`,
    expiresAt: new Date(expiresAt).toISOString(),
  }
}
