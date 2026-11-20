import { DEFAULT_ARTIFACT_PLATFORM } from '@starhive/protocol'

/** gateway 地址规范化：去掉查询、片段与尾部斜杠。 */export function normalizeGatewayUrl(input: string): string {
  const url = new URL(input)
  url.hash = ''
  url.search = ''
  url.pathname = url.pathname.replace(/\/+$/, '')
  const href = url.toString()
  return href.endsWith('/') ? href.slice(0, -1) : href
}

/** POST /api/enroll 的完整地址。 */
export function enrollUrl(gatewayUrl: string): string {
  const url = new URL(normalizeGatewayUrl(gatewayUrl))
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported gateway protocol for enroll: ${url.protocol}`)
  }
  return `${normalizeGatewayUrl(gatewayUrl)}/api/enroll`
}

/** broker 出站连接地址：http(s) → ws(s)，路径固定为 /ws/broker。 */
export function brokerUrl(gatewayUrl: string): string {
  const url = new URL(normalizeGatewayUrl(gatewayUrl))
  if (url.protocol === 'http:') url.protocol = 'ws:'
  else if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`unsupported gateway protocol for broker: ${url.protocol}`)
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/ws/broker`
  url.search = ''
  url.hash = ''
  return url.toString()
}

/** broker 制品下载地址。gateway 侧路径约定的唯一拼接点（见 docs/architecture.md §3）。 */
export interface BrokerArtifactUrls {
  /** tgz 本体：GET /api/artifacts/broker/<version> */
  tgz: string
  /** manifest：GET /api/artifacts/broker/<version>/manifest */
  manifest: string
  /** ed25519 签名：GET /api/artifacts/broker/<version>/signature */
  sig: string
}

/**
 * 拼接 broker 制品的三个下载地址。设备 Bearer 鉴权由调用方加在请求头。
 * `platform` 缺省 linux-x64（旧 broker 不带参数时行为不变）。
 * 与 gateway `server.ts` 的 `/api/artifacts/broker/:version[/manifest|/signature]`
 * 路由对齐；若协议 DTO 调整，只改这里。
 */
export function brokerArtifactUrls(
  gatewayUrl: string,
  version: string,
  platform: string = DEFAULT_ARTIFACT_PLATFORM,
): BrokerArtifactUrls {
  const base = `${normalizeGatewayUrl(gatewayUrl)}/api/artifacts/broker/${encodeURIComponent(version)}`
  const query = `?platform=${encodeURIComponent(platform)}`
  return {
    tgz: `${base}${query}`,
    manifest: `${base}/manifest${query}`,
    sig: `${base}/signature${query}`,
  }
}
