import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { atomicWriteFile } from '@starhive/launcher/txn'

import { silentLogger, type Logger } from './log.js'

interface PersistedTokenFile {
  version: 1
  tokens: Record<string, string>
}

export interface PersistedChatTokenStore {
  /** 从磁盘重新加载持久化令牌表（容忍文件不存在或损坏）。 */
  reload(): void
  /** 为指定会话签发或复用已持久化的令牌。 */
  issue(chatId: string): string
  /** 吊销指定会话令牌并同步落盘，避免重启后复活。 */
  revoke(chatId: string): void
  /** 常量时间校验令牌并返回关联的 chatId，无效返回 null。 */
  resolve(rawToken: string): string | null
  /** 仅清空进程内缓存（供服务 stop 时使用，不删除磁盘持久化状态）。 */
  clearMemory(): void
}

/**
 * 基于 `<brokerRoot>/state/*.json`（0o600 原子落盘）的 `chatId <-> token` 持久令牌存储。
 * 用于保障 Broker 保状态热更/重启后，tmux 中继续存活的 agent-host / MCP 子进程所持旧令牌仍可平滑鉴权。
 */
export function createPersistedChatTokenStore(
  filePath: string,
  logger: Logger = silentLogger,
): PersistedChatTokenStore {
  const chatToToken = new Map<string, string>()
  const tokenToChat = new Map<string, string>()

  function reload(): void {
    chatToToken.clear()
    tokenToChat.clear()
    let raw: string
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      logger.warn(`failed to read persisted IPC tokens (${filePath}): ${(error as Error).message}`)
      return
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedTokenFile> | null
      const entries =
        parsed !== null &&
        typeof parsed === 'object' &&
        parsed.tokens !== null &&
        typeof parsed.tokens === 'object' &&
        !Array.isArray(parsed.tokens)
          ? Object.entries(parsed.tokens)
          : []
      for (const [chatId, token] of entries) {
        if (chatId.length === 0 || typeof token !== 'string' || token.length === 0) continue
        if (tokenToChat.has(token)) continue
        chatToToken.set(chatId, token)
        tokenToChat.set(token, chatId)
      }
    } catch (error) {
      logger.warn(`corrupted persisted IPC tokens (${filePath}): ${(error as Error).message}`)
    }
  }

  function persist(): void {
    const tokens: Record<string, string> = {}
    for (const [chatId, token] of chatToToken.entries()) {
      tokens[chatId] = token
    }
    const payload: PersistedTokenFile = { version: 1, tokens }
    try {
      atomicWriteFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    } catch (error) {
      logger.warn(`failed to persist IPC tokens (${filePath}): ${(error as Error).message}`)
    }
  }

  function issue(chatId: string): string {
    const existing = chatToToken.get(chatId)
    if (existing !== undefined) return existing
    const token = randomBytes(24).toString('hex')
    chatToToken.set(chatId, token)
    tokenToChat.set(token, chatId)
    persist()
    return token
  }

  function revoke(chatId: string): void {
    const token = chatToToken.get(chatId)
    if (token === undefined) return
    chatToToken.delete(chatId)
    tokenToChat.delete(token)
    persist()
  }

  function resolve(rawToken: string): string | null {
    const trimmed = rawToken.trim()
    if (trimmed.length === 0) return null
    const rawBuf = Buffer.from(trimmed, 'utf8')
    for (const [token, chatId] of tokenToChat.entries()) {
      const tokBuf = Buffer.from(token, 'utf8')
      if (tokBuf.length === rawBuf.length && timingSafeEqual(tokBuf, rawBuf)) {
        return chatId
      }
    }
    return null
  }

  function clearMemory(): void {
    chatToToken.clear()
    tokenToChat.clear()
  }

  reload()

  return {
    reload,
    issue,
    revoke,
    resolve,
    clearMemory,
  }
}
