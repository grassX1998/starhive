import { createHash, X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  TAG_CLIENT,
  tailnetIssueClientPreAuthKeyResponseSchema,
  type TailnetIssueClientPreAuthKeyResponse,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { isLoopbackIp } from '../tailnet.js'
import { computeCertSpkiPin } from '../workspace/pairing.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  BrokerHeadscaleError,
  MAX_PRE_AUTH_KEY_TTL_MS,
  type BrokerHeadscaleClient,
  type TailnetControlMetadata,
} from './headscaleClient.js'

/** 计算私有 CA X.509 证书 DER 字节的 SHA-256（32B base64url，无填充）。 */
export function computeCaSha256Base64Url(caPemOrDer: string | Buffer): string {
  const cert = new X509Certificate(caPemOrDer)
  return createHash('sha256').update(cert.raw).digest('base64url')
}

interface StoredTailnetConfigSection {
  controlUrl?: unknown
  controlHost?: unknown
  bootstrapPin?: unknown
  entries?: unknown
}

function parseControlUrl(raw: unknown): { host?: string; port?: number } {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = new URL(raw.trim())
    const port = parsed.port !== '' ? Number(parsed.port) : 443
    return {
      ...(parsed.hostname !== '' ? { host: parsed.hostname } : {}),
      ...(Number.isInteger(port) && port >= 1 && port <= 65535 ? { port } : {}),
    }
  } catch {
    return {}
  }
}

function extractFirstPublicEntryIp(entries: unknown): string | undefined {
  if (!Array.isArray(entries)) return undefined
  for (const item of entries) {
    if (typeof item !== 'object' || item === null) continue
    const ip = (item as { publicIp?: unknown }).publicIp
    if (typeof ip === 'string' && ip.trim() !== '' && !isLoopbackIp(ip.trim())) {
      return ip.trim()
    }
  }
  return undefined
}

function extractFirstDerpIpv4(derpYamlPath: string): string | undefined {
  if (!existsSync(derpYamlPath)) return undefined
  try {
    const text = readFileSync(derpYamlPath, 'utf8')
    const matches = text.matchAll(/^\s*ipv4:\s*['"]?([0-9.]+)['"]?/gm)
    for (const m of matches) {
      const ip = m[1]?.trim()
      if (ip !== undefined && ip !== '' && !isLoopbackIp(ip)) return ip
    }
  } catch {
    // 忽略无法读取的 derp.yaml
  }
  return undefined
}

function extractServerUrlFromHeadscaleYaml(configYamlPath: string): string | undefined {
  if (!existsSync(configYamlPath)) return undefined
  try {
    const text = readFileSync(configYamlPath, 'utf8')
    const match = /^server_url:\s*['"]?([^\s'"]+)['"]?/m.exec(text)
    return match?.[1]?.trim()
  } catch {
    return undefined
  }
}

/**
 * 解析本机 `tailnet-admin` 节点的控制面引导元数据（`controlHost` / `controlIp` / `controlPort` / `controlPin` / `caSha256`）：
 * 1. 优先使用显式注入或 `tailnet-provider.json` 中的 `control` 字段；
 * 2. 回退读取 `<root>/state/config.json`（`install-net.mjs init` 生成）与 `~/.local/share/starhive-net/` 证书/配置。
 */
export function resolveTailnetControlMetadata(input: {
  root: string
  home?: string
  explicit?: TailnetControlMetadata
}): TailnetControlMetadata | null {
  if (input.explicit !== undefined) return input.explicit

  const home = input.home ?? homedir()
  const netDir = join(home, '.local', 'share', 'starhive-net')

  let controlHost: string | undefined
  let controlIp: string | undefined
  let controlPort: number | undefined
  let controlPin: string | undefined

  const configJsonPath = join(input.root, 'state', 'config.json')
  if (existsSync(configJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configJsonPath, 'utf8')) as {
        tailnet?: StoredTailnetConfigSection
      }
      const tn = parsed.tailnet
      if (tn !== undefined) {
        const fromUrl = parseControlUrl(tn.controlUrl)
        controlHost =
          typeof tn.controlHost === 'string' && tn.controlHost.trim() !== ''
            ? tn.controlHost.trim()
            : fromUrl.host
        controlPort = fromUrl.port
        if (typeof tn.bootstrapPin === 'string' && tn.bootstrapPin.trim() !== '') {
          controlPin = tn.bootstrapPin.trim()
        }
        controlIp = extractFirstPublicEntryIp(tn.entries)
      }
    } catch {
      // 忽略损坏的 config.json
    }
  }

  if (controlHost === undefined || controlPort === undefined) {
    const fromYaml = parseControlUrl(extractServerUrlFromHeadscaleYaml(join(netDir, 'config.yaml')))
    controlHost ??= fromYaml.host
    controlPort ??= fromYaml.port
  }

  if (controlPin === undefined) {
    const frontCertPath = join(netDir, 'front', 'control.crt')
    if (existsSync(frontCertPath)) {
      try {
        controlPin = computeCertSpkiPin(readFileSync(frontCertPath, 'utf8'))
      } catch {
        // 忽略损坏证书
      }
    }
  }

  controlIp ??= extractFirstDerpIpv4(join(netDir, 'derp.yaml'))

  let caSha256: string | undefined
  const caCandidates = [
    join(input.root, 'state', 'net', 'bootstrap', 'ca.crt'),
    join(input.root, 'state', 'tls', 'ca.crt'),
    join(home, '.config', 'starhive-broker2', 'ca', 'ca.crt'),
  ]
  for (const candidate of caCandidates) {
    if (!existsSync(candidate)) continue
    try {
      caSha256 = computeCaSha256Base64Url(readFileSync(candidate, 'utf8'))
      break
    } catch {
      // 尝试下一个候选路径
    }
  }

  if (
    controlHost === undefined ||
    controlIp === undefined ||
    controlPort === undefined ||
    controlPin === undefined ||
    caSha256 === undefined
  ) {
    return null
  }
  return { controlHost, controlIp, controlPort, controlPin, caSha256 }
}

/**
 * 签发一次性客户端 `preAuthKey` 并组装控制面元数据：
 * - 强制锁定 `aclTags: ['tag:starhive-client']`、`reusable: false`、`ephemeral: false`；
 * - TTL 强制钳制在 ≤ 15 分钟；绝不打印 `preAuthKey`。
 */
export async function issueClientTailnetPreAuthKey(input: {
  client: BrokerHeadscaleClient
  root: string
  home?: string
  explicitControlMetadata?: TailnetControlMetadata
  workspace?: WorkspaceRuntime | null
  callerDeviceId?: string
  ttlMs?: number
  now?: () => Date
  logger?: Logger
}): Promise<TailnetIssueClientPreAuthKeyResponse> {
  if (input.workspace !== null && input.workspace !== undefined) {
    const caller = input.callerDeviceId ?? ''
    const role =
      typeof input.workspace.getRoleOf === 'function'
        ? input.workspace.getRoleOf(caller)
        : input.workspace.isTrustedRole(caller)
          ? 'member'
          : 'unknown'
    if (role !== 'root' && role !== 'member') {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `设备 ${caller} 未入域或已吊销，无权签发客户端 Tailnet 入网凭证`,
      )
    }
  }

  const controlMetadata = resolveTailnetControlMetadata({
    root: input.root,
    ...(input.home !== undefined ? { home: input.home } : {}),
    ...(input.explicitControlMetadata !== undefined
      ? { explicit: input.explicitControlMetadata }
      : {}),
  })
  if (controlMetadata === null) {
    throw new BrokerRequestError(
      'SERVICE_UNAVAILABLE',
      '当前 tailnet-admin 节点缺少控制面引导元数据（controlHost / controlIp / controlPin / caSha256）',
    )
  }

  const clampedTtlMs =
    input.ttlMs === undefined
      ? MAX_PRE_AUTH_KEY_TTL_MS
      : Math.min(Math.max(1_000, Math.floor(input.ttlMs)), MAX_PRE_AUTH_KEY_TTL_MS)

  let issued
  try {
    issued = await input.client.createPreAuthKey({
      ttlMs: clampedTtlMs,
      aclTags: [TAG_CLIENT],
      reusable: false,
      ephemeral: false,
    })
  } catch (error) {
    const detail =
      error instanceof BrokerHeadscaleError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error)
    throw new BrokerRequestError('SERVICE_UNAVAILABLE', `签发客户端 Tailnet preAuthKey 失败：${detail}`)
  }

  const nowMs = (input.now?.() ?? new Date()).getTime()
  const expiresAt = issued.expiration ?? new Date(nowMs + clampedTtlMs).toISOString()
  input.logger?.info(
    `issued client tailnet preAuthKey for caller=${input.callerDeviceId ?? 'local'} expiresAt=${expiresAt}`,
  )

  return tailnetIssueClientPreAuthKeyResponseSchema.parse({
    ...controlMetadata,
    preAuthKey: issued.key,
    expiresAt,
  })
}
