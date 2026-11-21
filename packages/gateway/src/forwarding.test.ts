import { describe, expect, it } from 'vitest'

import { MAX_TEXT_FRAME_BYTES } from '@starhive/protocol'

import {
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  fetchDevices,
  loginCookie,
  startGateway,
  waitDeviceStatus,
  waitFor,
  type DeviceCredentials,
  type TestGateway,
  type WsClient,
} from './test-utils.js'

const CHAT_ID = 'abcdef012345'
const CHAT_SUMMARY = {
  chatId: CHAT_ID,
  engine: 'claude',
  cwd: '/repo',
  mode: 'default',
  turnState: 'idle',
  pendingApprovals: 0,
  createdAt: '2026-11-21T00:00:00.000Z',
  updatedAt: '2026-11-21T00:00:00.000Z',
  lastSeq: 0,
}
const subscribeResponse = (subscriptionId: string, replayTo = 0): unknown => ({
  subscriptionId,
  summary: CHAT_SUMMARY,
  replayTo,
})

interface Fixture {
  test: TestGateway
  cookie: string
  credentials: DeviceCredentials
  ui: WsClient
  broker: WsClient
}

async function withCapsBroker(
  run: (fixture: Fixture) => Promise<void>,
  caps: readonly string[] = ['fs', 'git', 'chat'],
): Promise<void> {
  const test = await startGateway()
  try {
    const cookie = await loginCookie(test.gateway)
    const credentials = await enrollDevice(test.gateway, cookie)
    const ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
    const broker = await connectBroker(test.gateway, credentials)
    try {
      await brokerHello(broker, { protocol: 2, caps })
      await run({ test, cookie, credentials, ui, broker })
    } finally {
      broker.close()
      ui.close()
    }
  } finally {
    await test.cleanup()
  }
}

describe('capability negotiation', () => {
  it('accepts a v1 broker without caps or tools.opencode and keeps legacy tools', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        const hello = await brokerHello(broker, {
          protocol: 1,
          tools: { codex: true, claude: false },
        })
        expect(hello.ok).toBe(true)

        const online = await waitDeviceStatus(
          test.gateway,
          cookie,
          credentials.deviceId,
          'online',
        )
        expect(online.protocol).toBe(1)
        expect(online.caps).toBeUndefined()
        expect(online.tools).toEqual({ codex: true, claude: false })
      } finally {
        broker.close()
      }

      // 旧 SQLite 行（tools 不含 opencode）在离线后仍能正常读取。
      const offline = await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'offline')
      expect(offline.tools).toEqual({ codex: true, claude: false })
      expect(offline.caps).toBeUndefined()
    } finally {
      await test.cleanup()
    }
  })

  it('persists caps and exposes them in device summaries and status pushes', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        ui.sendRequest('sub-1', 'devices.subscribe', {
          deviceIds: [credentials.deviceId],
        })
        await ui.nextResponse('sub-1')

        await brokerHello(broker, { protocol: 2, caps: ['fs', 'chat'] })
        const status = await ui.nextEvent('device.status')
        expect(status.body.device.deviceId).toBe(credentials.deviceId)
        expect(status.body.device.caps).toEqual(['fs', 'chat'])

        const online = await waitDeviceStatus(
          test.gateway,
          cookie,
          credentials.deviceId,
          'online',
        )
        expect(online.caps).toEqual(['fs', 'chat'])
      } finally {
        broker.close()
        ui.close()
      }

      const offline = await waitFor(
        async () => {
          const list = await fetchDevices(test.gateway, cookie)
          const device = list.find(item => item.deviceId === credentials.deviceId)
          return device?.status === 'offline' ? device : undefined
        },
        { label: 'device offline with caps' },
      )
      expect(offline.caps).toEqual(['fs', 'chat'])
    } finally {
      await test.cleanup()
    }
  })

  it('rejects fs/git/chat requests to an online v1 broker without forwarding them', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker, { protocol: 1 })

        ui.sendRequest('fs-1', 'fs.list', { deviceId: credentials.deviceId, path: '/tmp' })
        const fsResponse = await ui.nextResponse('fs-1')
        expect(fsResponse.ok).toBe(false)
        expect(fsResponse.error.code).toBe('UNSUPPORTED_BY_DEVICE')

        ui.sendRequest('git-1', 'git.status', { deviceId: credentials.deviceId, root: '/tmp' })
        const gitResponse = await ui.nextResponse('git-1')
        expect(gitResponse.ok).toBe(false)
        expect(gitResponse.error.code).toBe('UNSUPPORTED_BY_DEVICE')

        ui.sendRequest('chat-1', 'chat.create', {
          deviceId: credentials.deviceId,
          engine: 'claude',
          cwd: '/tmp',
          mode: 'default',
        })
        const chatResponse = await ui.nextResponse('chat-1')
        expect(chatResponse.ok).toBe(false)
        expect(chatResponse.error.code).toBe('UNSUPPORTED_BY_DEVICE')

        // 老 broker 不应收到任何转发请求。
        await expect(broker.nextRequest('fs.list', 150)).rejects.toThrow(/timed out/)
        await expect(broker.nextRequest('git.status', 150)).rejects.toThrow(/timed out/)
        await expect(broker.nextRequest('chat.create', 150)).rejects.toThrow(/timed out/)
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('fs / git / chat forwarding', () => {
  it('strips deviceId, forwards fs requests, and returns responses verbatim', async () => {
    await withCapsBroker(async ({ credentials, ui, broker }) => {
      ui.sendRequest('list-1', 'fs.list', { deviceId: credentials.deviceId, path: '/srv' })
      const listReq = await broker.nextRequest('fs.list')
      expect(listReq.body).toEqual({ path: '/srv' })
      broker.sendResponse(listReq.id, {
        entries: [{ name: 'a.txt', type: 'file', size: 3, mtimeMs: 1 }],
      })
      const listResponse = await ui.nextResponse('list-1')
      expect(listResponse.ok).toBe(true)
      expect(listResponse.body.entries).toHaveLength(1)

      ui.sendRequest('read-1', 'fs.read', {
        deviceId: credentials.deviceId,
        path: '/srv/a.txt',
        offset: 0,
        length: 10,
      })
      const readReq = await broker.nextRequest('fs.read')
      expect(readReq.body).toEqual({ path: '/srv/a.txt', offset: 0, length: 10 })
      broker.sendResponse(readReq.id, { data: 'aGk=', eof: true, totalSize: 2 })
      const readResponse = await ui.nextResponse('read-1')
      expect(readResponse.body).toEqual({ data: 'aGk=', eof: true, totalSize: 2 })
    })
  })

  it('passes CONFLICT errors from the broker back to the browser', async () => {
    await withCapsBroker(async ({ credentials, ui, broker }) => {
      ui.sendRequest('commit-1', 'fs.writeCommit', {
        deviceId: credentials.deviceId,
        uploadId: 'upload-1',
      })
      const commitReq = await broker.nextRequest('fs.writeCommit')
      expect(commitReq.body).toEqual({ uploadId: 'upload-1' })
      broker.sendErrorResponse(commitReq.id, 'CONFLICT', 'file changed since baseSha256')

      const response = await ui.nextResponse('commit-1')
      expect(response.ok).toBe(false)
      expect(response.error).toEqual({
        code: 'CONFLICT',
        message: 'file changed since baseSha256',
      })
    })
  })

  it('forwards git requests and returns git responses', async () => {
    await withCapsBroker(async ({ credentials, ui, broker }) => {
      ui.sendRequest('git-1', 'git.status', { deviceId: credentials.deviceId, root: '/repo' })
      const statusReq = await broker.nextRequest('git.status')
      expect(statusReq.body).toEqual({ root: '/repo' })
      broker.sendResponse(statusReq.id, {
        branch: 'main',
        ahead: 1,
        behind: 0,
        changes: [],
      })
      const statusResponse = await ui.nextResponse('git-1')
      expect(statusResponse.body).toEqual({
        branch: 'main',
        ahead: 1,
        behind: 0,
        changes: [],
      })

      ui.sendRequest('stage-1', 'git.stage', {
        deviceId: credentials.deviceId,
        root: '/repo',
        paths: ['a.txt'],
      })
      const stageReq = await broker.nextRequest('git.stage')
      expect(stageReq.body).toEqual({ root: '/repo', paths: ['a.txt'] })
      broker.sendResponse(stageReq.id, {})
      expect((await ui.nextResponse('stage-1')).body).toEqual({})
    })
  })

  it('forwards chat requests and returns chat responses', async () => {
    await withCapsBroker(async ({ credentials, ui, broker }) => {
      ui.sendRequest('create-1', 'chat.create', {
        deviceId: credentials.deviceId,
        engine: 'claude',
        cwd: '/repo',
        mode: 'default',
      })
      const createReq = await broker.nextRequest('chat.create')
      expect(createReq.body).toEqual({ engine: 'claude', cwd: '/repo', mode: 'default' })
      broker.sendResponse(createReq.id, { chatId: CHAT_ID })
      expect((await ui.nextResponse('create-1')).body).toEqual({ chatId: CHAT_ID })

      ui.sendRequest('send-1', 'chat.send', {
        deviceId: credentials.deviceId,
        chatId: CHAT_ID,
        text: 'hello',
      })
      const sendReq = await broker.nextRequest('chat.send')
      expect(sendReq.body).toEqual({ chatId: CHAT_ID, text: 'hello' })
      broker.sendResponse(sendReq.id, {})
      expect((await ui.nextResponse('send-1')).body).toEqual({})
    })
  })
})

describe('fs.watch routing', () => {
  it('routes fs.changed only to the UI that owns the watch and unwatches on disconnect', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui1 = await connectUi(test.gateway, cookie)
      const ui2 = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs'] })

        ui1.sendRequest('watch-1', 'fs.watch', {
          deviceId: credentials.deviceId,
          path: '/repo/a.txt',
        })
        const watchReq = await broker.nextRequest('fs.watch')
        expect(watchReq.body).toEqual({ path: '/repo/a.txt' })
        broker.sendResponse(watchReq.id, { watchId: 'watch-1' })
        expect((await ui1.nextResponse('watch-1')).body).toEqual({ watchId: 'watch-1' })

        broker.sendEvent('fs.changed', {
          watchId: 'watch-1',
          path: '/repo/a.txt',
          kind: 'modified',
        })
        const event = await ui1.nextEvent('fs.changed')
        expect(event.body).toEqual({
          deviceId: credentials.deviceId,
          watchId: 'watch-1',
          path: '/repo/a.txt',
          kind: 'modified',
        })

        // 未持有该 watchId 的连接不应收到事件。
        await expect(ui2.nextEvent('fs.changed', 150)).rejects.toThrow(/timed out/)

        // UI 断线：引用归零后向 broker 释放 watch。
        ui1.close()
        const unwatchReq = await broker.nextRequest('fs.unwatch')
        expect(unwatchReq.body).toEqual({ watchId: 'watch-1' })
        broker.sendResponse(unwatchReq.id, {})

        broker.sendEvent('fs.changed', {
          watchId: 'watch-1',
          path: '/repo/a.txt',
          kind: 'modified',
        })
        await expect(ui2.nextEvent('fs.changed', 150)).rejects.toThrow(/timed out/)
      } finally {
        broker.close()
        ui1.close()
        ui2.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('stops routing after an explicit fs.unwatch', async () => {
    await withCapsBroker(async ({ credentials, ui, broker }) => {
      ui.sendRequest('watch-1', 'fs.watch', {
        deviceId: credentials.deviceId,
        path: '/repo/a.txt',
      })
      const watchReq = await broker.nextRequest('fs.watch')
      broker.sendResponse(watchReq.id, { watchId: 'watch-x' })
      await ui.nextResponse('watch-1')

      ui.sendRequest('unwatch-1', 'fs.unwatch', {
        deviceId: credentials.deviceId,
        watchId: 'watch-x',
      })
      const unwatchReq = await broker.nextRequest('fs.unwatch')
      expect(unwatchReq.body).toEqual({ watchId: 'watch-x' })
      broker.sendResponse(unwatchReq.id, {})
      expect((await ui.nextResponse('unwatch-1')).body).toEqual({})

      broker.sendEvent('fs.changed', {
        watchId: 'watch-x',
        path: '/repo/a.txt',
        kind: 'modified',
      })
      await expect(ui.nextEvent('fs.changed', 150)).rejects.toThrow(/timed out/)
    })
  })
})

describe('chat subscription routing', () => {
  it('routes chat.event to subscribers and unsubscribes only when the last UI leaves', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui1 = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      const ui2 = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        ui1.sendRequest('sub-1', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 0,
        })
        const sub1 = await broker.nextRequest('chat.subscribe')
        expect(sub1.body).toEqual({
          chatId: CHAT_ID,
          fromSeq: 0,
          subscriptionId: expect.any(String),
        })
        broker.sendResponse(sub1.id, subscribeResponse('sub-1'))
        expect((await ui1.nextResponse('sub-1')).body).toEqual(subscribeResponse('sub-1'))

        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 1,
          event: { type: 'text_delta', text: 'hi' },
        })
        const event = await ui1.nextEvent('chat.event')
        expect(event.body).toEqual({
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          seq: 1,
          event: { type: 'text_delta', text: 'hi' },
        })
        await expect(ui2.nextEvent('chat.event', 150)).rejects.toThrow(/timed out/)

        // 第二个 UI 订阅同一对话：broker 再收一次 subscribe。
        ui2.sendRequest('sub-2', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 0,
        })
        const sub2 = await broker.nextRequest('chat.subscribe')
        broker.sendResponse(sub2.id, subscribeResponse('sub-2'))
        expect((await ui2.nextResponse('sub-2')).body).toEqual(subscribeResponse('sub-2'))

        // ui1 离开时 ui2 仍是订阅者，不应通知 broker。
        ui1.close()
        await expect(broker.nextRequest('chat.unsubscribe', 150)).rejects.toThrow(/timed out/)

        // 最后一个 UI 离开时通知 broker。
        ui2.close()
        const unsubscribe = await broker.nextRequest('chat.unsubscribe')
        expect(unsubscribe.body).toEqual({ chatId: CHAT_ID })
        broker.sendResponse(unsubscribe.id, {})
      } finally {
        broker.close()
        ui1.close()
        ui2.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('does not establish v2 chat subscriptions for unnegotiated UI connections', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        // B2：旧窗口订阅只回旧形状空回执，不向 broker 建立 v2 订阅。
        ui.sendRequest('sub-legacy', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 0,
        })
        expect((await ui.nextResponse('sub-legacy')).body).toEqual({})
        await expect(broker.nextRequest('chat.subscribe', 150)).rejects.toThrow(/timed out/)

        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 1,
          event: { type: 'text_delta', text: 'legacy?' },
        })
        await expect(ui.nextEvent('chat.event', 150)).rejects.toThrow(/timed out/)

        // resume 的 chats 也明确失败，而不是悄悄省略。
        ui.sendRequest('resume-legacy', 'resume', {
          chats: [{ deviceId: credentials.deviceId, chatId: CHAT_ID, fromSeq: 0 }],
        })
        const resume = await ui.nextResponse('resume-legacy')
        expect(resume.ok).toBe(true)
        expect(resume.body.failedChats).toEqual([
          {
            deviceId: credentials.deviceId,
            chatId: CHAT_ID,
            error: { code: 'PROTOCOL_UNSUPPORTED', message: expect.any(String) },
          },
        ])
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('only routes replay frames to the subscribing window; realtime frames go to all', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui1 = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      const ui2 = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        ui1.sendRequest('sub-a', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 0,
        })
        const reqA = await broker.nextRequest('chat.subscribe')
        broker.sendResponse(reqA.id, subscribeResponse('sub-a', 2))
        await ui1.nextResponse('sub-a')

        ui2.sendRequest('sub-b', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 0,
        })
        const reqB = await broker.nextRequest('chat.subscribe')
        broker.sendResponse(reqB.id, subscribeResponse('sub-b', 2))
        await ui2.nextResponse('sub-b')

        // 两个窗口的定向回放互不串台。
        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 1,
          event: { type: 'text_delta', text: 'for-a' },
          subscriptionId: 'sub-a',
        })
        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 2,
          event: { type: 'text_delta', text: 'for-b' },
          subscriptionId: 'sub-b',
        })
        const replayA = await ui1.nextEvent('chat.event')
        expect(replayA.body).toEqual({
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          seq: 1,
          event: { type: 'text_delta', text: 'for-a' },
          subscriptionId: 'sub-a',
        })
        const replayB = await ui2.nextEvent('chat.event')
        expect(replayB.body).toEqual({
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          seq: 2,
          event: { type: 'text_delta', text: 'for-b' },
          subscriptionId: 'sub-b',
        })

        // 实时帧不带 subscriptionId，两个窗口都收到。
        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 3,
          event: { type: 'text_delta', text: 'live' },
        })
        expect((await ui1.nextEvent('chat.event')).body).toEqual({
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          seq: 3,
          event: { type: 'text_delta', text: 'live' },
        })
        expect((await ui2.nextEvent('chat.event')).body).toEqual({
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          seq: 3,
          event: { type: 'text_delta', text: 'live' },
        })
      } finally {
        broker.close()
        ui1.close()
        ui2.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('stops routing after an explicit chat.unsubscribe', async () => {
    await withCapsBroker(async ({ credentials, ui, broker }) => {
      ui.sendRequest('sub-1', 'chat.subscribe', {
        deviceId: credentials.deviceId,
        chatId: CHAT_ID,
        fromSeq: 3,
      })
      const sub = await broker.nextRequest('chat.subscribe')
      expect(sub.body).toEqual({
        chatId: CHAT_ID,
        fromSeq: 3,
        subscriptionId: expect.any(String),
      })
      broker.sendResponse(sub.id, subscribeResponse('sub-1', 7))
      expect((await ui.nextResponse('sub-1')).body).toEqual(subscribeResponse('sub-1', 7))

      ui.sendRequest('unsub-1', 'chat.unsubscribe', {
        deviceId: credentials.deviceId,
        chatId: CHAT_ID,
      })
      const unsub = await broker.nextRequest('chat.unsubscribe')
      expect(unsub.body).toEqual({ chatId: CHAT_ID })
      broker.sendResponse(unsub.id, {})
      expect((await ui.nextResponse('unsub-1')).body).toEqual({})

      broker.sendEvent('chat.event', {
        chatId: CHAT_ID,
        seq: 4,
        event: { type: 'text_delta', text: 'later' },
      })
      await expect(ui.nextEvent('chat.event', 150)).rejects.toThrow(/timed out/)
    })
  })

  it('clears subscriptions when the broker disconnects without sending unsubscribe', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      const first = await connectBroker(test.gateway, credentials)
      await brokerHello(first, { protocol: 2, caps: ['fs', 'chat'] })

      ui.sendRequest('watch-1', 'fs.watch', { deviceId: credentials.deviceId, path: '/a' })
      const watchReq = await first.nextRequest('fs.watch')
      first.sendResponse(watchReq.id, { watchId: 'watch-d' })
      await ui.nextResponse('watch-1')

      ui.sendRequest('sub-1', 'chat.subscribe', {
        deviceId: credentials.deviceId,
        chatId: CHAT_ID,
        fromSeq: 0,
      })
      const sub = await first.nextRequest('chat.subscribe')
      first.sendResponse(sub.id, subscribeResponse('sub-1'))
      await ui.nextResponse('sub-1')

      first.close()
      await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'offline')

      // 设备重连后，旧连接登记的 watch/订阅不能残留：同 watchId / chatId 的事件不再投递。
      const second = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(second, { protocol: 2, caps: ['fs', 'chat'] })
        second.sendEvent('fs.changed', {
          watchId: 'watch-d',
          path: '/a',
          kind: 'modified',
        })
        await expect(ui.nextEvent('fs.changed', 150)).rejects.toThrow(/timed out/)

        second.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 2,
          event: { type: 'text_delta', text: 'stale' },
        })
        await expect(ui.nextEvent('chat.event', 150)).rejects.toThrow(/timed out/)
      } finally {
        second.close()
      }

      // 已清理的订阅再次 unsubscribe 是幂等的（不要求 broker 在线）。
      ui.sendRequest('unsub-1', 'chat.unsubscribe', {
        deviceId: credentials.deviceId,
        chatId: CHAT_ID,
      })
      expect((await ui.nextResponse('unsub-1')).ok).toBe(true)

      ui.close()
    } finally {
      await test.cleanup()
    }
  })
})

describe('resume extensions', () => {
  it('omits watches/chats fields when the request does not include them', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const ui = await connectUi(test.gateway, cookie)
      try {
        ui.sendRequest('resume-plain', 'resume', {})
        const response = await ui.nextResponse('resume-plain')
        expect(response.ok).toBe(true)
        expect(Object.prototype.hasOwnProperty.call(response.body, 'watches')).toBe(false)
        expect(Object.prototype.hasOwnProperty.call(response.body, 'failedWatches')).toBe(false)
        expect(Object.prototype.hasOwnProperty.call(response.body, 'chats')).toBe(false)
        expect(Object.prototype.hasOwnProperty.call(response.body, 'failedChats')).toBe(false)
      } finally {
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('reopens watches and chat subscriptions and reports failures separately', async () => {
    await withCapsBroker(async ({ credentials, ui, broker }) => {
      ui.sendRequest('resume-1', 'resume', {
        watches: [
          { deviceId: credentials.deviceId, path: '/repo/a.txt' },
          { deviceId: 'missing-device', path: '/repo/b.txt' },
        ],
        chats: [
          { deviceId: credentials.deviceId, chatId: CHAT_ID, fromSeq: 5 },
          { deviceId: 'missing-device', chatId: CHAT_ID, fromSeq: 0 },
        ],
      })

      const watchReq = await broker.nextRequest('fs.watch')
      expect(watchReq.body).toEqual({ path: '/repo/a.txt' })
      broker.sendResponse(watchReq.id, { watchId: 'resume-watch' })

      const subReq = await broker.nextRequest('chat.subscribe')
      expect(subReq.body).toEqual({
        chatId: CHAT_ID,
        fromSeq: 5,
        subscriptionId: expect.any(String),
      })
      broker.sendResponse(subReq.id, subscribeResponse('sub-1', 5))

      const response = await ui.nextResponse('resume-1')
      expect(response.ok).toBe(true)
      expect(response.body.watches).toEqual([
        { deviceId: credentials.deviceId, path: '/repo/a.txt', watchId: 'resume-watch' },
      ])
      expect(response.body.failedWatches).toEqual([
        {
          deviceId: 'missing-device',
          path: '/repo/b.txt',
          error: { code: 'BROKER_DISCONNECTED', message: expect.any(String) },
        },
      ])
      expect(response.body.chats).toEqual([
        {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          subscriptionId: 'sub-1',
          summary: CHAT_SUMMARY,
          replayTo: 5,
        },
      ])
      expect(response.body.failedChats).toEqual([
        {
          deviceId: 'missing-device',
          chatId: CHAT_ID,
          error: { code: 'BROKER_DISCONNECTED', message: expect.any(String) },
        },
      ])

      // resume 重开的订阅立即可用。
      broker.sendEvent('fs.changed', {
        watchId: 'resume-watch',
        path: '/repo/a.txt',
        kind: 'modified',
      })
      const fsEvent = await ui.nextEvent('fs.changed')
      expect(fsEvent.body.deviceId).toBe(credentials.deviceId)

      broker.sendEvent('chat.event', {
        chatId: CHAT_ID,
        seq: 6,
        event: { type: 'text_delta', text: 'resumed' },
      })
      const chatEvent = await ui.nextEvent('chat.event')
      expect(chatEvent.body).toMatchObject({ deviceId: credentials.deviceId, seq: 6 })
    })
  })
})

describe('frame size limit', () => {
  it('closes /ws/ui on a text frame over 1 MiB', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const ui = await connectUi(test.gateway, cookie)
      ui.ws.send('x'.repeat(MAX_TEXT_FRAME_BYTES + 1))
      expect(await ui.waitClose(3000)).toBe(1009)
    } finally {
      await test.cleanup()
    }
  })

  it('closes /ws/broker on a text frame over 1 MiB', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      await brokerHello(broker)
      broker.ws.send('x'.repeat(MAX_TEXT_FRAME_BYTES + 1))
      expect(await broker.waitClose(3000)).toBe(1009)
    } finally {
      await test.cleanup()
    }
  })
})
