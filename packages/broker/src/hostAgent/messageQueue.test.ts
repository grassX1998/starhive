import { describe, expect, it } from 'vitest'

import { HostAgentMessageQueue } from './messageQueue.js'
import { BrokerRequestError } from '../shared/errors.js'

describe('HostAgentMessageQueue', () => {
  it('按 FIFO 消费普通排队项，并按 delivery 给出 actions', () => {
    const q = new HostAgentMessageQueue()
    q.enqueue({ clientMessageId: 'a', text: 'A', delivery: 'queue' })
    q.enqueue({ clientMessageId: 'b', text: 'B', delivery: 'queue' })
    expect(q.snapshot()).toEqual([
      { clientMessageId: 'a', preview: 'A', delivery: 'queue', state: 'queued', version: 1, actions: ['cancel', 'steer', 'replace'] },
      { clientMessageId: 'b', preview: 'B', delivery: 'queue', state: 'queued', version: 1, actions: ['cancel', 'steer', 'replace'] },
    ])
    expect(q.takeFirst()?.clientMessageId).toBe('a')
    expect(q.takeFirst()?.clientMessageId).toBe('b')
    expect(q.takeFirst()).toBeUndefined()
  })

  it('markSteer 把排队项转为插话（version+1，actions 收窄），takeFirst 不消费插话项', () => {
    const q = new HostAgentMessageQueue()
    q.enqueue({ clientMessageId: 's', text: 'S', delivery: 'queue' })
    q.markSteer('s')
    expect(q.snapshot()[0]).toMatchObject({ delivery: 'steer', version: 2, actions: ['cancel', 'replace'] })
    expect(q.takeFirst()).toBeUndefined()
    expect(q.takeAllSteers().map(e => e.clientMessageId)).toEqual(['s'])
    expect(q.isEmpty()).toBe(true)
  })

  it('demoteSteersToFront 把未消费插话降级为排队并移到队首（保持原顺序）', () => {
    const q = new HostAgentMessageQueue()
    q.enqueue({ clientMessageId: 'q1', text: 'Q1', delivery: 'queue' })
    q.enqueue({ clientMessageId: 's1', text: 'S1', delivery: 'steer' })
    q.enqueue({ clientMessageId: 's2', text: 'S2', delivery: 'steer' })
    q.demoteSteersToFront()
    expect(q.snapshot().map(i => [i.clientMessageId, i.delivery, i.version])).toEqual([
      ['s1', 'queue', 2],
      ['s2', 'queue', 2],
      ['q1', 'queue', 1],
    ])
  })

  it('replaceText 更新文本与 preview 并 version+1，preview 截断到 500 字符', () => {
    const q = new HostAgentMessageQueue()
    q.enqueue({ clientMessageId: 'a', text: 'old', delivery: 'queue' })
    q.replaceText('a', 'x'.repeat(600))
    const [item] = q.snapshot()
    expect(item?.version).toBe(2)
    expect(item?.preview).toHaveLength(500)
  })

  it('超过 preview 上限的项不提供 replace 动作', () => {
    const q = new HostAgentMessageQueue()
    q.enqueue({ clientMessageId: 'long', text: 'x'.repeat(600), delivery: 'queue' })
    q.enqueue({ clientMessageId: 'long-steer', text: 'y'.repeat(600), delivery: 'steer' })
    expect(q.snapshot().map(item => item.actions)).toEqual([['cancel', 'steer'], ['cancel']])
  })

  it('allowSteer=false 时排队项不提供 steer 动作', () => {
    const q = new HostAgentMessageQueue()
    q.enqueue({ clientMessageId: 'a', text: 'A', delivery: 'queue' })
    expect(q.snapshot({ allowSteer: false })[0]?.actions).toEqual(['cancel', 'replace'])
    expect(q.snapshot()[0]?.actions).toEqual(['cancel', 'steer', 'replace'])
  })

  it('超过 64 项时以 CONFLICT 拒绝入队', () => {
    const q = new HostAgentMessageQueue()
    for (let i = 0; i < 64; i += 1) q.enqueue({ clientMessageId: `m${i}`, text: 't', delivery: 'queue' })
    try {
      q.enqueue({ clientMessageId: 'overflow', text: 't', delivery: 'queue' })
      throw new Error('expected overflow error')
    } catch (error) {
      expect(error).toBeInstanceOf(BrokerRequestError)
      expect((error as BrokerRequestError).code).toBe('CONFLICT')
    }
  })

  it('clear 同时清空队列与暂停标记', () => {
    const q = new HostAgentMessageQueue()
    q.enqueue({ clientMessageId: 'a', text: 'A', delivery: 'queue' })
    q.setPaused(true)
    q.clear()
    expect(q.isEmpty()).toBe(true)
    expect(q.paused).toBe(false)
  })
})
