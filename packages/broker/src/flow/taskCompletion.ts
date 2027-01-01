import { loadChatState, readChatMeta } from '../chat/log.js'

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface WaitForTaskCompletionResult {
  finalAssistantText: string
  timedOut: boolean
  aborted: boolean
  errorMessage?: string
}

/**
 * 轮询等待本地 Task/Chat 会话收敛（非 running 且无挂起审批/提问），并返回最终助手回复文本。
 * 供 `ScenarioFlowEngine` 的 `dispatch_task (awaitCompletion: true)` 复用。
 */
export async function waitForTaskCompletion(input: {
  brokerRoot: string
  chatId: string
  timeoutMs: number
  pollIntervalMs?: number
  signal?: AbortSignal
}): Promise<WaitForTaskCompletionResult> {
  const { brokerRoot, chatId, signal } = input
  const pollIntervalMs = input.pollIntervalMs ?? 2_000
  const deadline = Date.now() + input.timeoutMs

  let sawStartedOrMessages = false
  let finalAssistantText = ''
  let timedOut = false
  let aborted = false

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      aborted = true
      break
    }
    await sleep(pollIntervalMs, signal)
    if (signal?.aborted) {
      aborted = true
      break
    }
    const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
    if (meta === null) {
      return {
        finalAssistantText,
        timedOut: false,
        aborted: false,
        errorMessage: `定时任务会话元数据意外丢失：${chatId}`,
      }
    }
    const loaded = await loadChatState(brokerRoot, meta).catch(() => null)
    const state = loaded?.state
    if (state === undefined || loaded === null) continue
    const hasErrorEvent = loaded.log.events.some(entry => entry.event.type === 'error')
    const assistantMsgs = state.messages.filter(m => m.role === 'assistant')
    if (
      state.turnState === 'running' ||
      assistantMsgs.length > 0 ||
      state.turnState === 'interrupted' ||
      hasErrorEvent
    ) {
      sawStartedOrMessages = true
    }
    if (assistantMsgs.length > 0) {
      finalAssistantText = assistantMsgs[assistantMsgs.length - 1]!.text
    }
    if (state.pending.size > 0 || state.questions.size > 0) {
      sawStartedOrMessages = true
      continue
    }
    if (meta.closedAt !== undefined) break
    if (sawStartedOrMessages && state.turnState !== 'running') {
      if (hasErrorEvent && assistantMsgs.length === 0) {
        const lastErr = [...loaded.log.events].reverse().find(e => e.event.type === 'error')
        const errMsg = lastErr?.event.type === 'error' ? lastErr.event.message : '未知错误'
        return {
          finalAssistantText,
          timedOut: false,
          aborted: false,
          errorMessage: `定时任务会话发生错误：${errMsg}`,
        }
      }
      break
    }
  }

  if (!aborted && Date.now() >= deadline) {
    const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
    const loaded = meta !== null ? await loadChatState(brokerRoot, meta).catch(() => null) : null
    if (loaded === null) {
      timedOut = true
    } else {
      const assistantMsgs = loaded.state.messages.filter(m => m.role === 'assistant')
      const hasErrorEvent = loaded.log.events.some(entry => entry.event.type === 'error')
      if (
        loaded.state.turnState === 'running' ||
        assistantMsgs.length > 0 ||
        hasErrorEvent ||
        meta?.closedAt !== undefined
      ) {
        sawStartedOrMessages = true
      }
      if (assistantMsgs.length > 0) {
        finalAssistantText = assistantMsgs[assistantMsgs.length - 1]!.text
      }
      if (
        loaded.state.turnState === 'running' ||
        loaded.state.pending.size > 0 ||
        loaded.state.questions.size > 0 ||
        (!sawStartedOrMessages && meta?.closedAt === undefined)
      ) {
        timedOut = true
      } else if (hasErrorEvent && assistantMsgs.length === 0) {
        const lastErr = [...loaded.log.events].reverse().find(e => e.event.type === 'error')
        const errMsg = lastErr?.event.type === 'error' ? lastErr.event.message : '未知错误'
        return {
          finalAssistantText,
          timedOut: false,
          aborted: false,
          errorMessage: `定时任务会话发生错误：${errMsg}`,
        }
      }
    }
  }

  return { finalAssistantText, timedOut, aborted }
}
