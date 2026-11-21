import { describe, expect, it } from 'vitest'

import {
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  loginCookie,
  startGateway,
  waitDeviceStatus,
} from './test-utils.js'

const CHAT_ID = 'abcdef012345'
const AT = '2026-11-21T00:00:00.000Z'

function summary() {
  return {
    chatId: CHAT_ID,
    engine: 'claude',
    cwd: '/repo',
    mode: 'default',
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: AT,
    updatedAt: AT,
    lastSeq: 0,
  }
}

function subscribeResponse(subscriptionId: string, replayTo: number) {
  return { subscriptionId, summary: summary(), replayTo }
}

/**
 * B3：gateway 只做路由。交付顺序（回执 → snapshot → 回放至 replayTo → 实时帧）
 * 由 host 保证；回执前到达的实时帧由 Web 按 seq 暂存合并。gateway 不保存游标。
 */
describe('chat replay routing', () => {
  it('routes replay and realtime frames and drops stale bindings after broker generation change', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      const first = await connectBroker(test.gateway, credentials)
      await brokerHello(first, { protocol: 2, caps: ['chat'] })

      // 窗口给的 fromSeq 原样透传，gateway 不保存/改写游标。
      ui.sendRequest('sub-1', 'chat.subscribe', {
        deviceId: credentials.deviceId,
        chatId: CHAT_ID,
        fromSeq: 42,
      })
      const sub = await first.nextRequest('chat.subscribe')
      expect(sub.body).toMatchObject({ chatId: CHAT_ID, fromSeq: 42 })
      expect(typeof sub.body.subscriptionId).toBe('string')
      first.sendResponse(sub.id, subscribeResponse(sub.body.subscriptionId, 42))
      await ui.nextResponse('sub-1')

      // 定向回放帧：带 subscriptionId，只发给发起订阅的窗口。
      first.sendEvent('chat.event', {
        chatId: CHAT_ID,
        seq: 42,
        event: { type: 'text_delta', text: 'replay' },
        subscriptionId: sub.body.subscriptionId,
      })
      const replay = await ui.nextEvent('chat.event')
      expect(replay.body).toMatchObject({ seq: 42, subscriptionId: sub.body.subscriptionId })

      // 实时帧：不带 subscriptionId，按 (deviceId, chatId) 广播给订阅者。
      first.sendEvent('chat.event', {
        chatId: CHAT_ID,
        seq: 43,
        event: { type: 'text_delta', text: 'live' },
      })
      expect((await ui.nextEvent('chat.event')).body.seq).toBe(43)

      // broker 换代：旧连接的订阅与回放屏障全部作废。
      first.close()
      await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'offline')
      const second = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(second, { protocol: 2, caps: ['chat'] })

        // 旧 subscriptionId 的回放帧不得路由；未重订阅前实时帧也不投递。
        second.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 44,
          event: { type: 'text_delta', text: 'stale replay' },
          subscriptionId: sub.body.subscriptionId,
        })
        await expect(ui.nextEvent('chat.event', 150)).rejects.toThrow(/timed out/)
        second.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 45,
          event: { type: 'text_delta', text: 'stale live' },
        })
        await expect(ui.nextEvent('chat.event', 150)).rejects.toThrow(/timed out/)

        // 窗口用自己已应用的 seq 重新订阅；gateway 用新的 fromSeq 重新取屏障。
        ui.sendRequest('sub-2', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 43,
        })
        const resub = await second.nextRequest('chat.subscribe')
        expect(resub.body.fromSeq).toBe(43)
        expect(resub.body.subscriptionId).not.toBe(sub.body.subscriptionId)
        second.sendResponse(resub.id, subscribeResponse(resub.body.subscriptionId, 43))
        await ui.nextResponse('sub-2')

        second.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 46,
          event: { type: 'text_delta', text: 'fresh' },
        })
        expect((await ui.nextEvent('chat.event')).body.seq).toBe(46)
      } finally {
        second.close()
      }
      ui.close()
    } finally {
      await test.cleanup()
    }
  })
})
