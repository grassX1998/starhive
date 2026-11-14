/** gateway 地址规范化：去掉查询、片段与尾部斜杠。 */
export function normalizeGatewayUrl(input: string): string {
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
