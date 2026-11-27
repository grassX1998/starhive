import { randomUUID } from 'node:crypto'

import type { ChatQueueItem } from '@starhive/protocol'

import type { SendPayload } from '../../contracts.js'
import { queuePreview, type AgyQueuedItem } from './helpers.js'

/**
 * 适配层待发送队列（轮末按序出队，支持 cancel / replace / steer / interrupt）。
 */
export class AgyPendingQueue {
  private readonly items: AgyQueuedItem[] = []

  isEmpty(): boolean {
    return this.items.length === 0
  }

  peek(): AgyQueuedItem | undefined {
    return this.items[0]
  }

  hasInterrupt(): boolean {
    return this.items.some(entry => entry.delivery === 'interrupt')
  }

  enqueue(payload: SendPayload): AgyQueuedItem {
    const previewSource =
      payload.command !== undefined
        ? `/${payload.command.name}${payload.command.args !== undefined && payload.command.args.length > 0 ? ` ${payload.command.args}` : ''}`
        : payload.text
    const delivery = payload.delivery ?? 'queue'
    const item: AgyQueuedItem = {
      clientMessageId: payload.clientMessageId ?? randomUUID(),
      version: 1,
      preview: queuePreview(previewSource),
      delivery,
      payload: { ...payload },
      state: 'queued',
    }
    if (delivery === 'interrupt') {
      // 立即发送：插在普通排队项之前（紧随已有 interrupt 项）。
      const insertAt = this.items.findIndex(entry => entry.delivery !== 'interrupt')
      if (insertAt < 0) this.items.push(item)
      else this.items.splice(insertAt, 0, item)
    } else {
      this.items.push(item)
    }
    return item
  }

  requireQueued(clientMessageId: string): { index: number; item: AgyQueuedItem } {
    const index = this.items.findIndex(entry => entry.clientMessageId === clientMessageId)
    if (index < 0) {
      throw new Error(`agy adapter has no queued message ${clientMessageId}`)
    }
    const item = this.items[index]!
    if (item.state !== 'queued') {
      throw new Error(`agy queued message ${clientMessageId} is already sending`)
    }
    return { index, item }
  }

  cancel(clientMessageId: string): void {
    const { index } = this.requireQueued(clientMessageId)
    this.items.splice(index, 1)
  }

  replace(clientMessageId: string, nextText: string): void {
    const { item } = this.requireQueued(clientMessageId)
    item.payload = { ...item.payload, text: nextText }
    item.preview = queuePreview(nextText)
    item.version += 1
  }

  markSending(item: AgyQueuedItem): void {
    item.state = 'sending'
  }

  restoreQueued(item: AgyQueuedItem): boolean {
    if (!this.items.includes(item)) return false
    item.state = 'queued'
    return true
  }

  remove(item: AgyQueuedItem): void {
    const index = this.items.indexOf(item)
    if (index >= 0) this.items.splice(index, 1)
  }

  clear(): boolean {
    if (this.items.length === 0) return false
    this.items.length = 0
    return true
  }

  toProtocolItems(): ChatQueueItem[] {
    return this.items.map(item => ({
      clientMessageId: item.clientMessageId,
      preview: item.preview,
      delivery: item.delivery,
      state: item.state,
      version: item.version,
      actions: item.state === 'queued' ? ['cancel', 'replace', 'steer'] : [],
    }))
  }
}
