import type { ChatCatalogMcp, McpServer } from '@starhive/protocol'

import { safeName, uniqueSafeNames } from '../../../../shared/naming.js'
import type { AcpMcpServer } from '../../../contracts.js'

export type AcpMcpSecretLookup = (secretId: string) => string | undefined

/** ACP `mcpServers` 条目（与 `chat/contracts` 的 `AcpMcpServer` 同形）。 */
export type AcpMcpServerEntry = AcpMcpServer

/** 将协议层 McpServer 配置转换为 ACP `session/new.mcpServers` 列表（仅 stdio / http，密钥仅在内存解析）。 */
export function buildAcpMcpServers(
  servers: readonly McpServer[],
  secrets: AcpMcpSecretLookup,
): AcpMcpServerEntry[] {
  const names = uniqueSafeNames(servers.map(server => server.name))
  const result: AcpMcpServerEntry[] = []
  servers.forEach((server, index) => {
    const name = names[index] ?? safeName(server.id)
    const transport = server.transport
    const pairs = (
      values: Record<string, { literal: string } | { secret: { secretId: string } }> | undefined,
    ) => {
      const entries: Array<{ name: string; value: string }> = []
      for (const [key, value] of Object.entries(values ?? {})) {
        const resolved = 'literal' in value ? value.literal : secrets(value.secret.secretId)
        if (resolved !== undefined) entries.push({ name: key, value: resolved })
      }
      return entries
    }
    if (transport.type === 'stdio') {
      result.push({
        name,
        command: transport.command,
        args: [...(transport.args ?? [])],
        env: pairs(transport.env),
      })
    } else if (transport.type === 'http') {
      result.push({ type: 'http', name, url: transport.url, headers: pairs(transport.headers) })
    }
  })
  return result
}

/** 将会话注入的 ACP MCP 配置转为 `catalog.mcp` 状态列表。 */
export function buildAcpMcpCatalog(servers: readonly AcpMcpServer[] | undefined): ChatCatalogMcp[] {
  if (servers === undefined || servers.length === 0) return []
  return servers.slice(0, 256).map(server => ({
    name: server.name.slice(0, 128),
    state: 'connected' as const,
  }))
}
