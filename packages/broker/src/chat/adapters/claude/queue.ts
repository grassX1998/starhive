import type { ChatQueueItem, ChatSendDelivery } from '@starhive/protocol'

import { QUEUE_PREVIEW_LIMIT, previewText } from './helpers.js'
import type { CommandRecord } from './types.js'

/** 管理 Claude 原生排队项的生命周期记录与协议队列投影。 */
export class ClaudeDeliveryQueue {
  private readonly records = new Map<string, CommandRecord>()
  private readonly order: string[] = []

  add(params: {
    uuid: string
    clientMessageId: string
    text: string
    delivery: ChatSendDelivery
  }): CommandRecord {
    const record: CommandRecord = {
      uuid: params.uuid,
      clientMessageId: params.clientMessageId,
      preview: previewText(params.text),
      delivery: params.delivery,
      state: 'queued',
      finished: false,
    }
    this.records.set(params.uuid, record)
    this.order.push(params.uuid)
    return record
  }

  get(uuid: string): CommandRecord | undefined {
    return this.records.get(uuid)
  }

  findByClientMessageId(clientMessageId: string): CommandRecord | undefined {
    for (const record of this.records.values()) {
      if (record.clientMessageId === clientMessageId) return record
    }
    return undefined
  }

  markFinished(uuid: string | undefined): void {
    if (uuid === undefined) return
    const record = this.records.get(uuid)
    if (record !== undefined) record.finished = true
  }

  remove(uuid: string): void {
    this.records.delete(uuid)
    const index = this.order.indexOf(uuid)
    if (index >= 0) this.order.splice(index, 1)
  }

  clear(): void {
    this.records.clear()
    this.order.length = 0
  }

  toProtocolItems(queueCancelSupported: boolean): ChatQueueItem[] {
    const items: ChatQueueItem[] = []
    for (const uuid of this.order) {
      const record = this.records.get(uuid)
      if (record === undefined) continue
      items.push({
        clientMessageId: record.clientMessageId.slice(0, 128),
        preview: record.preview.slice(0, QUEUE_PREVIEW_LIMIT),
        delivery: record.delivery,
        state: record.state,
        version: 1,
        actions: record.state === 'queued' && queueCancelSupported ? ['cancel'] : [],
      })
    }
    return items.slice(-64)
  }
}
