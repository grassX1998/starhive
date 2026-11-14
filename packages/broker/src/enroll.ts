import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises'
import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os'
import { dirname, join } from 'node:path'

import { PROTOCOL_VERSION, enrollRequestSchema, enrollResponseSchema } from '@starhive/protocol'

import { enrollUrl, normalizeGatewayUrl } from './url.js'
import { getBrokerVersion } from './version.js'

/** 长期设备凭据；state/credentials.json 的内容。 */
export interface Credentials {
  gatewayUrl: string
  deviceId: string
  deviceSecret: string
}

export interface EnrollOptions {
  gatewayUrl: string
  token: string
  root: string
  version?: string
  hostname?: string
  os?: string
  arch?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export function credentialsPath(root: string): string {
  return join(root, 'state', 'credentials.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCredentials(value: unknown): value is Credentials {
  if (!isRecord(value)) return false
  return (
    typeof value.gatewayUrl === 'string' &&
    value.gatewayUrl.length > 0 &&
    typeof value.deviceId === 'string' &&
    value.deviceId.length > 0 &&
    typeof value.deviceSecret === 'string' &&
    value.deviceSecret.length > 0
  )
}

/**
 * 原子写入凭据：临时文件（0600）→ fsync → rename → fsync 目录。
 * state 目录权限固定为 0700。
 */
export async function writeCredentials(root: string, credentials: Credentials): Promise<string> {
  const file = credentialsPath(root)
  const stateDir = dirname(file)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await chmod(stateDir, 0o700)

  const tmp = join(
    stateDir,
    `.credentials.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  const handle = await open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmp, file)

  const dirHandle = await open(stateDir, 'r')
  try {
    await dirHandle.sync()
  } finally {
    await dirHandle.close()
  }
  return file
}

export async function readCredentials(root: string): Promise<Credentials> {
  const file = credentialsPath(root)
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch (error) {
    throw new Error(`failed to read credentials at ${file}: ${(error as Error).message}`)
  }
  if (!isCredentials(parsed)) {
    throw new Error(`invalid credentials file at ${file}`)
  }
  return parsed
}

/**
 * 用一次性 join token 换取 deviceId/deviceSecret，并原子落盘。
 * 返回凭据；错误信息不包含 token 或 secret。
 */
export async function enrollDevice(options: EnrollOptions): Promise<Credentials> {
  const request = enrollRequestSchema.parse({
    token: options.token,
    hostname: options.hostname ?? osHostname(),
    os: options.os ?? osPlatform(),
    arch: options.arch ?? osArch(),
    version: options.version ?? getBrokerVersion(),
    protocol: PROTOCOL_VERSION,
  })

  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(enrollUrl(options.gatewayUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  })

  if (!response.ok) {
    throw new Error(`enroll failed: HTTP ${response.status}`)
  }

  let body: unknown
  try {
    body = (await response.json()) as unknown
  } catch {
    throw new Error('enroll failed: response is not valid JSON')
  }
  const parsed = enrollResponseSchema.safeParse(body)
  if (!parsed.success) {
    throw new Error('enroll failed: invalid response body')
  }

  const credentials: Credentials = {
    gatewayUrl: normalizeGatewayUrl(options.gatewayUrl),
    deviceId: parsed.data.deviceId,
    deviceSecret: parsed.data.deviceSecret,
  }
  await writeCredentials(options.root, credentials)
  return credentials
}
