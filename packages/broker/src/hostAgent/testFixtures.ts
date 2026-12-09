import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { ChatManager } from '../chat/manager.js'

export const MOCK_HOST_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-magpie',
}

/** 注册临时目录工厂，在每个测试用例结束时自动递归清理。 */
export function useTempRoots(defaultPrefix = 'starhive-host-test-'): (prefix?: string) => string {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })
  return (prefix = defaultPrefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }
}

/** 创建轻量级 Fake ChatManager，记录所有 dispatch 调用并在 task.create 时返回模拟 worktree。 */
export function makeFakeHostChat(ops: Array<{ op: string; body: unknown }> = []): ChatManager {
  return {
    start: async () => undefined,
    stop: async () => undefined,
    onAgentConfigApplied: () => undefined,
    hasRunningChatInCheckout: async () => false,
    syncWorktreeBranch: async () => undefined,
    dispatch: async (op, body) => {
      ops.push({ op, body })
      if (op === 'task.create') {
        return {
          chatId: `task-${ops.length}`,
          worktree: { path: '/tmp/wt', branch: 'task/auto', baseBranch: 'main' },
        }
      }
      return { ok: true }
    },
  }
}

export function createDeferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
