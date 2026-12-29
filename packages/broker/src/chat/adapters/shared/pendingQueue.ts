import { randomUUID } from 'node:crypto'

import type { ChatQueueItem, ChatSendDelivery } from '@starhive/protocol'

import type { SendPayload } from '../../contracts.js'
import { previewText } from './parse.js'

export interface AdapterQueuedItem {
  clientMessageId: string
  version: number
  preview: string
  delivery: ChatSendDelivery
  payload: SendPayload
  state: 'queued' | 'sending'
}

export interface AdapterPendingQueueOptions {
  engineLabel: string
  previewLimit?: number
  formatPreviewSource?: (payload: SendPayload) => string
}

function defaultPreviewSource(payload: SendPayload): string {
  if (payload.shell !== undefined) return `!${payload.shell.command}`
  if (payload.command !== undefined) {
    const args = payload.command.args
    return `/${payload.command.name}${args !== undefined && args.length > 0 ? ` ${args}` : ''}`
  }
  return payload.text
}

/**
 * 适配层通用待发送队列（轮末按序出队，支持 cancel / replace / steer / interrupt / restoreQueued）。
 * 由 Codex 与 Agy 等需要适配层排队管理的引擎共用。
 */
export class AdapterPendingQueue {
  private readonly items: AdapterQueuedItem[] = []
  private readonly engineLabel: string
  private readonly previewLimit: number
  private readonly formatPreviewSource: (payload: SendPayload) => string

  constructor(options: AdapterPendingQueueOptions) {
    this.engineLabel = options.engineLabel
    this.previewLimit = options.previewLimit ?? 500
    this.formatPreviewSource = options.formatPreviewSource ?? defaultPreviewSource
  }

  isEmpty(): boolean {
    return this.items.length === 0
  }

  peek(): AdapterQueuedItem | undefined {
    return this.items[0]
  }

  peekQueued(): AdapterQueuedItem | undefined {
    return this.items.find(entry => entry.state === 'queued')
  }

  hasInterrupt(): boolean {
    return this.items.some(entry => entry.delivery === 'interrupt')
  }

  enqueue(payload: SendPayload): AdapterQueuedItem {
    const previewSource = this.formatPreviewSource(payload)
    const delivery = payload.delivery ?? 'queue'
    const item: AdapterQueuedItem = {
      clientMessageId: payload.clientMessageId ?? randomUUID(),
      version: 1,
      preview: previewText(previewSource, this.previewLimit),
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

  requireQueued(clientMessageId: string): { index: number; item: AdapterQueuedItem } {
    const index = this.items.findIndex(entry => entry.clientMessageId === clientMessageId)
    if (index < 0) {
      throw new Error(`${this.engineLabel} adapter has no queued message ${clientMessageId}`)
    }
    const item = this.items[index]!
    if (item.state !== 'queued') {
      throw new Error(`${this.engineLabel} queued message ${clientMessageId} is already sending`)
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
    item.preview = previewText(nextText, this.previewLimit)
    item.version += 1
  }

  markSending(item: AdapterQueuedItem): void {
    item.state = 'sending'
  }

  restoreQueued(item: AdapterQueuedItem): boolean {
    if (!this.items.includes(item)) return false
    item.state = 'queued'
    return true
  }

  remove(item: AdapterQueuedItem): void {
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
