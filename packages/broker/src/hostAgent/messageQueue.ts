import {
  MAX_HOST_AGENT_QUEUE_ITEMS,
  type ChatAttachment,
  type HostAgentDelivery,
  type HostAgentQueueItem,
  type HostAgentReplyContext,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'

/**
 * Host Agent 运行中插话 / 排队的内存队列（hostAgent.queue.v1）。
 *
 * 纯数据结构，不依赖 store / 事件总线，便于单测：
 * - `queue` 项在轮次之间 FIFO 消费；
 * - `steer` 项等待当前用户轮的下一次模型调用被 drain；
 * - 未消费的 `steer` 在轮次收尾时按原顺序降级并移到队首。
 */

export interface HostQueueEntry {
  readonly clientMessageId: string
  delivery: HostAgentDelivery
  text: string
  attachments?: readonly ChatAttachment[]
  replyTo?: HostAgentReplyContext
  version: number
}

const QUEUE_ACTIONS = ['cancel', 'steer', 'replace'] as const
const STEER_ACTIONS = ['cancel', 'replace'] as const
const PREVIEW_LIMIT = 500

/**
 * 队列项可执行动作：
 * - 活动轮为事件轮时不允许 'steer'（`allowSteer=false`）；
 * - 文本超过 preview 上限时不提供 'replace'（前端只能拿到截断的 preview）。
 */
function actionsFor(
  entry: HostQueueEntry,
  allowSteer: boolean,
): HostAgentQueueItem['actions'] {
  const actions: HostAgentQueueItem['actions'][number][] =
    entry.delivery === 'steer' ? [...STEER_ACTIONS] : [...QUEUE_ACTIONS]
  if (!allowSteer) {
    const index = actions.indexOf('steer')
    if (index !== -1) actions.splice(index, 1)
  }
  if (entry.text.length > PREVIEW_LIMIT) {
    const index = actions.indexOf('replace')
    if (index !== -1) actions.splice(index, 1)
  }
  return actions
}

function previewOf(text: string): string {
  return text.slice(0, PREVIEW_LIMIT)
}

export class HostAgentMessageQueue {
  private entries: HostQueueEntry[] = []
  private pausedFlag = false

  get paused(): boolean {
    return this.pausedFlag
  }

  get size(): number {
    return this.entries.length
  }

  isEmpty(): boolean {
    return this.entries.length === 0
  }

  setPaused(paused: boolean): void {
    this.pausedFlag = paused
  }

  find(clientMessageId: string): HostQueueEntry | undefined {
    return this.entries.find(entry => entry.clientMessageId === clientMessageId)
  }

  enqueue(input: {
    clientMessageId: string
    text: string
    delivery: HostAgentDelivery
    attachments?: readonly ChatAttachment[]
    replyTo?: HostAgentReplyContext
  }): HostQueueEntry {
    if (this.entries.length >= MAX_HOST_AGENT_QUEUE_ITEMS) {
      throw new BrokerRequestError(
        'CONFLICT',
        `Host Agent 队列已满（最多 ${MAX_HOST_AGENT_QUEUE_ITEMS} 条）`,
      )
    }
    const entry: HostQueueEntry = {
      clientMessageId: input.clientMessageId,
      delivery: input.delivery,
      text: input.text,
      ...(input.attachments !== undefined && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
      version: 1,
    }
    this.entries.push(entry)
    return entry
  }

  snapshot(options: { allowSteer?: boolean } = {}): HostAgentQueueItem[] {
    const allowSteer = options.allowSteer ?? true
    return this.entries.map(entry => ({
      clientMessageId: entry.clientMessageId,
      preview: previewOf(entry.text),
      delivery: entry.delivery,
      state: 'queued',
      version: entry.version,
      actions: actionsFor(entry, allowSteer),
    }))
  }

  remove(clientMessageId: string): HostQueueEntry | undefined {
    const index = this.entries.findIndex(entry => entry.clientMessageId === clientMessageId)
    if (index === -1) return undefined
    return this.entries.splice(index, 1)[0]
  }

  /** 放回队首（用于启动失败时恢复已出队项）。 */
  unshift(entry: HostQueueEntry): void {
    this.entries.unshift(entry)
  }

  /** 查看队首普通排队项但不移除。 */
  peekFirst(): HostQueueEntry | undefined {
    return this.entries.find(entry => entry.delivery === 'queue')
  }

  /** 当前全部待注入插话项（按原顺序，不移除）。 */
  steerEntries(): HostQueueEntry[] {
    return this.entries.filter(entry => entry.delivery === 'steer')
  }

  replaceText(clientMessageId: string, text: string): HostQueueEntry | undefined {
    const entry = this.find(clientMessageId)
    if (entry === undefined) return undefined
    entry.text = text
    entry.version += 1
    return entry
  }

  markSteer(clientMessageId: string): HostQueueEntry | undefined {
    const entry = this.find(clientMessageId)
    if (entry === undefined) return undefined
    entry.delivery = 'steer'
    entry.version += 1
    return entry
  }

  /** 取出队首普通排队项（steer 项不应被 FIFO 消费）。 */
  takeFirst(): HostQueueEntry | undefined {
    const index = this.entries.findIndex(entry => entry.delivery === 'queue')
    if (index === -1) return undefined
    return this.entries.splice(index, 1)[0]
  }

  /** 取出全部待注入插话项（保持原有顺序）。 */
  takeAllSteers(): HostQueueEntry[] {
    const steers: HostQueueEntry[] = []
    const rest: HostQueueEntry[] = []
    for (const entry of this.entries) {
      if (entry.delivery === 'steer') steers.push(entry)
      else rest.push(entry)
    }
    this.entries = rest
    return steers
  }

  /** 轮次结束：未消费的 steer 降级为普通排队项，并按原顺序移到队首。 */
  demoteSteersToFront(): void {
    const steers: HostQueueEntry[] = []
    const rest: HostQueueEntry[] = []
    for (const entry of this.entries) {
      if (entry.delivery === 'steer') {
        entry.delivery = 'queue'
        entry.version += 1
        steers.push(entry)
      } else {
        rest.push(entry)
      }
    }
    this.entries = [...steers, ...rest]
  }

  clear(): void {
    this.entries = []
    this.pausedFlag = false
  }
}
