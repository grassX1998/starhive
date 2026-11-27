import { randomUUID } from 'node:crypto'

import type { ChatQueueItem } from '@starhive/protocol'

import type { SendPayload } from '../../contracts.js'
import { codexQueuePreview, type CodexQueuedItem } from './helpers.js'

/** 适配层待发送队列（轮末按序出队，支持 cancel / replace / steer / interrupt）。 */
export class CodexPendingQueue {
  private readonly items: CodexQueuedItem[] = []

  isEmpty(): boolean {
    return this.items.length === 0
  }

  peek(): CodexQueuedItem | undefined {
    return this.items[0]
  }

  hasInterrupt(): boolean {
    return this.items.some(entry => entry.delivery === 'interrupt')
  }

  enqueue(payload: SendPayload): CodexQueuedItem {
    const previewSource =
      payload.shell !== undefined
        ? `!${payload.shell.command}`
        : payload.command !== undefined
          ? `/${payload.command.name}${payload.command.args !== undefined && payload.command.args.length > 0 ? ` ${payload.command.args}` : ''}`
          : payload.text
    const delivery = payload.delivery ?? 'queue'
    const item: CodexQueuedItem = {
      clientMessageId: payload.clientMessageId ?? randomUUID(),
      version: 1,
      preview: codexQueuePreview(previewSource),
      delivery,
      payload: { ...payload },
      state: 'queued',
    }
    if (delivery === 'interrupt') {
      const insertAt = this.items.findIndex(entry => entry.delivery !== 'interrupt')
      if (insertAt < 0) this.items.push(item)
      else this.items.splice(insertAt, 0, item)
    } else {
      this.items.push(item)
    }
    return item
  }

  requireQueued(clientMessageId: string): { index: number; item: CodexQueuedItem } {
    const index = this.items.findIndex(entry => entry.clientMessageId === clientMessageId)
    if (index < 0) {
      throw new Error(`codex adapter has no queued message ${clientMessageId}`)
    }
    const item = this.items[index]!
    if (item.state !== 'queued') {
      throw new Error(`codex queued message ${clientMessageId} is already sending`)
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
    item.preview = codexQueuePreview(nextText)
    item.version += 1
  }

  markSending(item: CodexQueuedItem): void {
    item.state = 'sending'
  }

  remove(item: CodexQueuedItem): void {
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
