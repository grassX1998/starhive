import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os'
import { dirname, join } from 'node:path'

import { PROTOCOL_VERSION, enrollRequestSchema, enrollResponseSchema } from '@starhive/protocol'

import { gatewayRequest } from './http.js'
import { gatewayCaPath } from './tls.js'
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
  /** 钉扎的 gateway CA PEM；https 网关必须提供（严格校验）。 */
  ca?: string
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

interface StateFile {
  path: string
  data: string
  mode: number
}

interface StagedStateFile extends StateFile {
  tmp: string
  previous: Buffer | null
  renamed: boolean
}

async function readIfExists(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function fsyncDir(dir: string): Promise<void> {
  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * 把一组 state 文件作为一个事务落盘：先全部写临时文件并 fsync，再依次 rename；
 * 任一 rename/fsync 失败时回滚已替换的文件（恢复旧内容或删除新文件），
 * 保证不会留下「只有凭据没有 CA」或反之的半套状态。
 */
async function commitStateFiles(stateDir: string, files: StateFile[]): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await chmod(stateDir, 0o700)

  const staged: StagedStateFile[] = []
  try {
    for (const file of files) {
      const previous = await readIfExists(file.path)
      const tmp = join(
        stateDir,
        `.${file.path.split('/').pop() ?? 'state'}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
      )
      try {
        const handle = await open(tmp, 'wx', file.mode)
        try {
          await handle.writeFile(file.data, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
      } catch (error) {
        try {
          await unlink(tmp)
        } catch {
          // 临时文件可能尚未创建。
        }
        throw error
      }
      staged.push({
        ...file,
        tmp,
        previous,
        renamed: false,
      })
    }

    for (const file of staged) {
      await rename(file.tmp, file.path)
      file.renamed = true
    }
    await fsyncDir(stateDir)
  } catch (error) {
    for (const file of staged) {
      if (file.renamed) {
        try {
          if (file.previous !== null) {
            const restore = `${file.tmp}.restore`
            const handle = await open(restore, 'wx', file.mode)
            try {
              await handle.writeFile(file.previous)
              await handle.sync()
            } finally {
              await handle.close()
            }
            await rename(restore, file.path)
          } else {
            await unlink(file.path)
          }
        } catch {
          // 回滚尽力而为；保留原始错误更有诊断价值。
        }
      } else {
        try {
          await unlink(file.tmp)
        } catch {
          // 临时文件可能尚未创建。
        }
      }
    }
    throw error
  }
}

/**
 * 原子写入凭据：临时文件（0600）→ fsync → rename → fsync 目录。
 * state 目录权限固定为 0700。
 */
export async function writeCredentials(root: string, credentials: Credentials): Promise<string> {
  const file = credentialsPath(root)
  await commitStateFiles(dirname(file), [
    { path: file, data: `${JSON.stringify(credentials, null, 2)}\n`, mode: 0o600 },
  ])
  return file
}

/**
 * 凭据与钉扎 CA 一起落盘（CA 先 rename、凭据后 rename；失败回滚两者）。
 * 没有 CA 时行为等同 writeCredentials。
 */
export async function writeEnrollmentState(
  root: string,
  credentials: Credentials,
  caPem: string | null,
): Promise<string> {
  const credentialsFile = credentialsPath(root)
  const stateDir = dirname(credentialsFile)
  const files: StateFile[] = []
  if (caPem !== null) {
    files.push({ path: gatewayCaPath(root), data: caPem, mode: 0o600 })
  }
  files.push({
    path: credentialsFile,
    data: `${JSON.stringify(credentials, null, 2)}\n`,
    mode: 0o600,
  })
  await commitStateFiles(stateDir, files)
  return credentialsFile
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
 * 原子覆写 credentials.json 的 gatewayUrl（保留 deviceId/deviceSecret）。
 * 用于修复路径与本地回退（`main.mjs set-gateway <url>`）。
 */
export async function updateGatewayUrl(root: string, rawUrl: string): Promise<Credentials> {
  const normalized = normalizeGatewayUrl(rawUrl)
  const protocol = new URL(normalized).protocol
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`unsupported gateway protocol: ${protocol}`)
  }
  const existing = await readCredentials(root)
  const next: Credentials = { ...existing, gatewayUrl: normalized }
  const file = credentialsPath(root)
  await commitStateFiles(dirname(file), [
    { path: file, data: `${JSON.stringify(next, null, 2)}\n`, mode: 0o600 },
  ])
  return next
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

  const timeoutMs = options.timeoutMs ?? 15_000
  const url = enrollUrl(options.gatewayUrl)
  let body: unknown

  if (options.fetchImpl !== undefined) {
    // 测试注入路径：保持原有 fetch 语义。
    const response = await options.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      throw new Error(`enroll failed: HTTP ${response.status}`)
    }
    try {
      body = (await response.json()) as unknown
    } catch {
      throw new Error('enroll failed: response is not valid JSON')
    }
  } else {
    const response = await gatewayRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
      timeoutMs,
    })
    if (response.status < 200 || response.status > 299) {
      throw new Error(`enroll failed: HTTP ${response.status}`)
    }
    try {
      body = JSON.parse(response.body.toString('utf8')) as unknown
    } catch {
      throw new Error('enroll failed: response is not valid JSON')
    }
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
  await writeEnrollmentState(options.root, credentials, options.ca ?? null)
  return credentials
}
