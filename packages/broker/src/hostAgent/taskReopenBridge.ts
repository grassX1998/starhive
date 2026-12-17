import type {
  HostAgentScope,
  TaskRecyclePolicy,
  TaskReopenRecyclePolicy,
  TaskReopenResponse,
} from '@starhive/protocol'

import { ChatOpError } from '../chat/errors.js'
import { readChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { canAccessHostTask } from './botUiWorkspaceAuth.js'

export interface HostReopenTaskDeps {
  brokerRoot: string
  deviceWorkspacePath: string
  listManagedProjects: () => string[]
  selfBotId?: string
  getChat: () => ChatManager | null
  invalidateStateBoardCache: () => void
}

export interface HostReopenTaskInput {
  chatId: string
  scope: HostAgentScope
  recyclePolicy?: TaskReopenRecyclePolicy
}

export interface HostReopenTaskResult {
  ok: boolean
  chatId?: string
  recyclePolicy?: TaskRecyclePolicy
  alreadyActive?: boolean
  reason?: string
}

export async function reopenTaskImpl(
  deps: HostReopenTaskDeps,
  input: HostReopenTaskInput,
): Promise<HostReopenTaskResult> {
  const chat = deps.getChat()
  if (chat === null) throw new Error('ChatManager 未初始化')
  const meta = await readChatMeta(deps.brokerRoot, input.chatId)
  if (
    meta === null ||
    !canAccessHostTask({
      brokerRoot: deps.brokerRoot,
      deviceWorkspacePath: deps.deviceWorkspacePath,
      listManagedProjects: deps.listManagedProjects,
      ...(deps.selfBotId !== undefined ? { selfBotId: deps.selfBotId } : {}),
      meta,
      scope: input.scope,
    })
  ) {
    throw new Error(`任务不存在或越界：${input.chatId}`)
  }
  try {
    const res = (await chat.dispatch('task.reopen', {
      chatId: input.chatId,
      ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
      clientProto: 3,
    })) as TaskReopenResponse
    deps.invalidateStateBoardCache()
    return {
      ok: true,
      chatId: res.chatId,
      recyclePolicy: res.recyclePolicy,
      ...(res.alreadyActive === true ? { alreadyActive: true } : {}),
    }
  } catch (error) {
    if (error instanceof ChatOpError) {
      return { ok: false, reason: error.message }
    }
    throw error
  }
}
