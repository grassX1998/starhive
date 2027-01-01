import { AsyncLocalStorage } from 'node:async_hooks'

import { ChatOpError } from '../errors.js'
import type { ChatMeta } from '../log.js'
import { KeyedLock } from '../shared/keyed-lock.js'
import type { ChatManagerOpsContext } from './types.js'

export type ReentrantKeyedLockRunner = <T>(key: string, action: () => Promise<T>) => Promise<T>

/**
 * 基于 KeyedLock + AsyncLocalStorage 的同异步调用链可重入互斥锁。
 *
 * 用于按 chatId 串行化任务生命周期关键区（promote / setIntent / archive / close / reopen），
 * 同时允许 archiveTaskInternal → closeChatInternal 同链重入而不自死锁。
 */
export function createReentrantKeyedLock(): ReentrantKeyedLockRunner {
  const lock = new KeyedLock()
  const storage = new AsyncLocalStorage<ReadonlySet<string>>()

  return function runReentrant<T>(key: string, action: () => Promise<T>): Promise<T> {
    const held = storage.getStore()
    if (held?.has(key) === true) {
      return action()
    }
    const nextHeld = new Set(held)
    nextHeld.add(key)
    return lock.run(key, () => storage.run(nextHeld, action))
  }
}

const fallbackLifecycleLock = createReentrantKeyedLock()
const fallbackCwdLock = new KeyedLock()
const fallbackInFlightMutations = new Set<string>()

/** 判断对话/任务是否已归档或已关闭（严禁再覆写活跃状态或拉起 agent-host）。 */
export function isChatInactive(meta: Pick<ChatMeta, 'archived' | 'closedAt'>): boolean {
  return meta.archived === true || meta.closedAt !== undefined
}

/** 获取 Level 1 生命周期锁（优先使用 ChatManager 实例锁，孤立单测按 `(root, chatId)` fallback）。 */
export function runWithChatLifecycleLock<T>(
  ctx: ChatManagerOpsContext,
  chatId: string,
  action: () => Promise<T>,
): Promise<T> {
  if (typeof ctx.withChatLifecycleLock === 'function') {
    return ctx.withChatLifecycleLock(chatId, action)
  }
  return fallbackLifecycleLock(`${ctx.root}\0${chatId}`, action)
}

/** 获取 Level 2 目录锁（兼容未 mock `withCwdLock` 的存量单元测试）。 */
export function runWithCwdLock<T>(
  ctx: ChatManagerOpsContext,
  cwd: string,
  action: () => Promise<T>,
): Promise<T> {
  if (typeof ctx.withCwdLock === 'function') {
    return ctx.withCwdLock(cwd, action)
  }
  return fallbackCwdLock.run(`${ctx.root}\0${cwd}`, action)
}

/**
 * 防止同一任务并发执行多个工作区/意图写变迁（如重复 promoteWorkspace 或与 setIntent 并发）。
 * 优先使用 ChatManager 实例级集合，孤立单测按 `(root, chatId)` 隔离。
 */
export async function withInFlightTaskMutation<T>(
  ctx: ChatManagerOpsContext,
  chatId: string,
  conflictMessage: string,
  action: () => Promise<T>,
): Promise<T> {
  const registry = ctx.inFlightTaskMutations ?? fallbackInFlightMutations
  const key = ctx.inFlightTaskMutations !== undefined ? chatId : `${ctx.root}\0${chatId}`
  if (registry.has(key)) {
    throw new ChatOpError('CONFLICT', conflictMessage)
  }
  registry.add(key)
  try {
    return await action()
  } finally {
    registry.delete(key)
  }
}
