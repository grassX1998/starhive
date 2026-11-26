import { describe, expect, it } from 'vitest'

import { brokerHello, connectBroker, connectUi, enrollDevice, loginCookie, startGateway } from './test-utils.js'

const CHAT_ID = 'abcdef012345'
const AT = '2026-11-21T00:00:00.000Z'
const REQUEST_ID = 'abcdefgh-1'

function summary(lastSeq = 0) {
  return {
    chatId: CHAT_ID,
    engine: 'claude',
    cwd: '/repo',
    mode: 'default',
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: AT,
    updatedAt: AT,
    lastSeq,
  }
}

function subscribeResponse(subscriptionId: string, replayTo = 0) {
  return { subscriptionId, summary: summary(replayTo), replayTo }
}

async function subscribe(
  ui: Awaited<ReturnType<typeof connectUi>>,
  broker: Awaited<ReturnType<typeof connectBroker>>,
  requestId: string,
  deviceId: string,
  fromSeq: number,
): Promise<string> {
  ui.sendRequest(requestId, 'chat.subscribe', { deviceId, chatId: CHAT_ID, fromSeq })
  const request = await broker.nextRequest('chat.subscribe')
  const subscriptionId = request.body.subscriptionId as string
  broker.sendResponse(request.id, subscribeResponse(subscriptionId, fromSeq))
  await ui.nextResponse(requestId)
  return subscriptionId
}

const editApproval = {
  type: 'approval_req',
  requestId: REQUEST_ID,
  kind: 'edit',
  tool: 'Edit',
  summary: '修改文件',
  choices: ['once', 'reject'],
  proposal: {
    proposalId: 'p1',
    path: '/repo/a.ts',
    added: 2,
    removed: 1,
    preview: '@@ -1 +1 @@',
    baseState: 'present',
    editable: true,
  },
}

const questionRequest = {
  type: 'question_req',
  requestId: REQUEST_ID,
  ownerRef: 'owner-1',
  questions: [
    {
      key: 'scope',
      question: '覆盖哪些页面？',
      multiSelect: true,
      allowOther: false,
      required: true,
      options: [{ value: 'login', label: '登录页' }],
    },
  ],
}

describe('chat.v3 per-connection projection', () => {
  it('sends raw v3 to v3 windows and v2 projection to v2 windows on the same chat', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2', 'chat.v3'])
      const v3ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      const v2ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })
        await subscribe(v3ui, broker, 'v3-sub', credentials.deviceId, 0)
        await subscribe(v2ui, broker, 'v2-sub', credentials.deviceId, 0)
        const v2Seqs: number[] = []

        // 1) 消息关联字段：v3 原样，v2 去掉 id/clientMessageId/actions。
        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 1,
          event: {
            type: 'message',
            message: {
              role: 'user',
              text: '你好',
              at: AT,
              id: 'm1',
              clientMessageId: 'c1',
              actions: ['fork', 'revert'],
            },
          },
        })
        const v3Message = await v3ui.nextEvent('chat.event')
        expect(v3Message.body.event.message).toMatchObject({ id: 'm1', actions: ['fork', 'revert'] })
        const v2Message = await v2ui.nextEvent('chat.event')
        v2Seqs.push(v2Message.body.seq)
        expect(v2Message.body.seq).toBe(1)
        expect(v2Message.body.event.message).toEqual({ role: 'user', text: '你好', at: AT })

        // 2) edit 审批：v3 原样，v2 投影成同 seq 的 gap，不可点击。
        broker.sendEvent('chat.event', { chatId: CHAT_ID, seq: 2, event: editApproval })
        expect((await v3ui.nextEvent('chat.event')).body.event.kind).toBe('edit')
        const editGap = await v2ui.nextEvent('chat.event')
        v2Seqs.push(editGap.body.seq)
        expect(editGap.body.seq).toBe(2)
        expect(editGap.body.event).toEqual({
          type: 'gap',
          fromSeq: 2,
          toSeq: 2,
          reason: 'unsupported_event',
        })

        // 3) 普通审批：v2 保留 requestId/kind/choices，v3 的 reason/defaultToNo 被去掉。
        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 3,
          event: {
            type: 'approval_req',
            requestId: REQUEST_ID,
            kind: 'command',
            tool: 'Bash',
            summary: '运行测试',
            choices: ['once', 'reject'],
            reason: '因为',
            defaultToNo: true,
          },
        })
        const v2Approval = await v2ui.nextEvent('chat.event')
        v2Seqs.push(v2Approval.body.seq)
        expect(v2Approval.body.event).toMatchObject({
          type: 'approval_req',
          requestId: REQUEST_ID,
          kind: 'command',
          choices: ['once', 'reject'],
        })
        expect(v2Approval.body.event).not.toHaveProperty('reason')
        expect(v2Approval.body.event).not.toHaveProperty('defaultToNo')
        await v3ui.nextEvent('chat.event')

        // 4) question_req：v2 为 gap。
        broker.sendEvent('chat.event', { chatId: CHAT_ID, seq: 4, event: questionRequest })
        expect((await v3ui.nextEvent('chat.event')).body.event.type).toBe('question_req')
        const questionGap = await v2ui.nextEvent('chat.event')
        v2Seqs.push(questionGap.body.seq)
        expect(questionGap.body.event.type).toBe('gap')

        // 5) 从 req 之后回放的 res：自带 requestKind，v2 不需要见过 req 也能判定为 gap。
        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 5,
          event: {
            type: 'approval_res',
            requestId: REQUEST_ID,
            status: 'decided',
            decision: 'once',
            by: 'user',
            requestKind: 'plan',
          },
        })
        expect((await v3ui.nextEvent('chat.event')).body.event.requestKind).toBe('plan')
        const resultGap = await v2ui.nextEvent('chat.event')
        v2Seqs.push(resultGap.body.seq)
        expect(resultGap.body.event.type).toBe('gap')

        // 6) snapshot 递归投影：v3 原样保留新字段，v2 删掉并只留普通审批。
        const snapshot = {
          type: 'snapshot',
          baseSeq: 6,
          messages: [
            { role: 'assistant', text: 'hi', at: AT, id: 'm2', clientMessageId: 'c2', actions: ['fork'] },
          ],
          pending: [
            {
              type: 'approval_req',
              requestId: REQUEST_ID,
              kind: 'command',
              tool: 'Bash',
              summary: '运行测试',
              choices: ['once'],
              reason: 'r',
            },
            editApproval,
          ],
          turnState: 'idle',
          mode: 'default',
          truncated: false,
          todo: { items: [{ text: '任务', status: 'pending' }] },
          usage: { costUsd: 1 },
          queue: { items: [] },
          model: { model: 'group/main' },
          revert: { staged: true, version: 1 },
          questions: [questionRequest],
        }
        broker.sendEvent('chat.event', { chatId: CHAT_ID, seq: 6, event: snapshot })
        const v3Snapshot = await v3ui.nextEvent('chat.event')
        expect(v3Snapshot.body.event).toMatchObject({
          type: 'snapshot',
          todo: { items: [{ text: '任务', status: 'pending' }] },
        })
        expect(v3Snapshot.body.event.questions).toHaveLength(1)
        const v2Snapshot = await v2ui.nextEvent('chat.event')
        v2Seqs.push(v2Snapshot.body.seq)
        expect(v2Snapshot.body.event.type).toBe('snapshot')
        expect(v2Snapshot.body.event.messages).toEqual([{ role: 'assistant', text: 'hi', at: AT }])
        expect(v2Snapshot.body.event.pending).toHaveLength(1)
        expect(v2Snapshot.body.event.pending[0]).not.toHaveProperty('reason')
        for (const field of ['todo', 'usage', 'queue', 'model', 'revert', 'questions']) {
          expect(v2Snapshot.body.event).not.toHaveProperty(field)
        }

        // seq 连续，无缺口（投影只发生在单个事件内部）。
        expect(v2Seqs).toEqual([1, 2, 3, 4, 5, 6])
      } finally {
        broker.close()
        v3ui.close()
        v2ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('delivers projected snapshots to a v2 window that only enters via snapshot', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2', 'chat.v3'])
      const v2ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })
        v2ui.sendRequest('late-sub', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 100,
        })
        const request = await broker.nextRequest('chat.subscribe')
        broker.sendResponse(request.id, subscribeResponse(request.body.subscriptionId as string, 100))
        await v2ui.nextResponse('late-sub')

        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 100,
          event: {
            type: 'snapshot',
            baseSeq: 100,
            messages: [{ role: 'user', text: '旧消息', at: AT, id: 'm1', actions: ['revert'] }],
            pending: [editApproval],
            turnState: 'running',
            mode: 'default',
            truncated: false,
            todo: { items: [{ text: 't', status: 'pending' }] },
          },
        })
        const projected = await v2ui.nextEvent('chat.event')
        expect(projected.body.event).toMatchObject({
          type: 'snapshot',
          pending: [],
          messages: [{ role: 'user', text: '旧消息', at: AT }],
        })
        expect(projected.body.event).not.toHaveProperty('todo')
      } finally {
        broker.close()
        v2ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('chat.v3 uplink constraints', () => {
  it('attaches clientProto only to v3 brokers and derives it from the Web connection', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2', 'chat.v3'])
      const v3ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      const v2ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        v3ui.sendRequest('v3-send', 'chat.send', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          text: 'hi',
        })
        const v3Send = await broker.nextRequest('chat.send')
        expect(v3Send.body).toMatchObject({ chatId: CHAT_ID, text: 'hi', clientProto: 3 })
        broker.sendResponse(v3Send.id, {})
        await v3ui.nextResponse('v3-send')

        v2ui.sendRequest('v2-send', 'chat.send', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          text: 'hi',
        })
        const v2Send = await broker.nextRequest('chat.send')
        expect(v2Send.body.clientProto).toBe(2)
        broker.sendResponse(v2Send.id, {})
        await v2ui.nextResponse('v2-send')

        // v3 Web 的 catalog 转发；v2 Web 在 gateway 处即被拒绝。
        v3ui.sendRequest('v3-catalog', 'chat.catalog', { deviceId: credentials.deviceId, chatId: CHAT_ID })
        const catalogRequest = await broker.nextRequest('chat.catalog')
        expect(catalogRequest.body).toEqual({ chatId: CHAT_ID, clientProto: 3 })
        broker.sendResponse(catalogRequest.id, {
          configRev: 1,
          features: [],
          commands: [],
          models: [],
          current: { model: 'group/main' },
          agents: [],
          skills: [],
          mcp: [],
        })
        expect((await v3ui.nextResponse('v3-catalog')).ok).toBe(true)

        v2ui.sendRequest('v2-catalog', 'chat.catalog', { deviceId: credentials.deviceId, chatId: CHAT_ID })
        const v2CatalogResponse = await v2ui.nextResponse('v2-catalog')
        expect(v2CatalogResponse.ok).toBe(false)
        expect(v2CatalogResponse.error.code).toBe('PROTOCOL_UNSUPPORTED')
      } finally {
        broker.close()
        v3ui.close()
        v2ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects chat.catalog and omits clientProto when the broker did not negotiate chat.v3', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2'])
      const v3ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        v3ui.sendRequest('catalog', 'chat.catalog', { deviceId: credentials.deviceId, chatId: CHAT_ID })
        const response = await v3ui.nextResponse('catalog')
        expect(response.ok).toBe(false)
        expect(response.error.code).toBe('UNSUPPORTED_BY_DEVICE')

        v3ui.sendRequest('send', 'chat.send', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          text: 'hi',
        })
        const send = await broker.nextRequest('chat.send')
        expect(send.body).not.toHaveProperty('clientProto')
        broker.sendResponse(send.id, {})
        await v3ui.nextResponse('send')
      } finally {
        broker.close()
        v3ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('chat.v3 第二批上行转发', () => {
  it('forwards chat.answer / chat.setModel / chat.queueEdit with clientProto 3', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2', 'chat.v3'])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        ui.sendRequest('answer', 'chat.answer', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          requestId: REQUEST_ID,
          answers: { scope: ['login'] },
        })
        const answer = await broker.nextRequest('chat.answer')
        expect(answer.body).toEqual({
          chatId: CHAT_ID,
          requestId: REQUEST_ID,
          answers: { scope: ['login'] },
          clientProto: 3,
        })
        broker.sendResponse(answer.id, {})
        expect((await ui.nextResponse('answer')).ok).toBe(true)

        ui.sendRequest('set-model', 'chat.setModel', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          model: 'group/main',
          effort: 'high',
          thinking: true,
        })
        const setModel = await broker.nextRequest('chat.setModel')
        expect(setModel.body).toEqual({
          chatId: CHAT_ID,
          model: 'group/main',
          effort: 'high',
          thinking: true,
          clientProto: 3,
        })
        broker.sendResponse(setModel.id, {})
        expect((await ui.nextResponse('set-model')).ok).toBe(true)

        ui.sendRequest('queue-edit', 'chat.queueEdit', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          clientMessageId: 'c1',
          version: 2,
          op: 'cancel',
        })
        const queueEdit = await broker.nextRequest('chat.queueEdit')
        expect(queueEdit.body).toEqual({
          chatId: CHAT_ID,
          clientMessageId: 'c1',
          version: 2,
          op: 'cancel',
          clientProto: 3,
        })
        broker.sendResponse(queueEdit.id, {})
        expect((await ui.nextResponse('queue-edit')).ok).toBe(true)

        // v3 形状的 send / approve 也按 clientProto 3 转发。
        ui.sendRequest('send-v3', 'chat.send', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          clientMessageId: 'c2',
          input: { kind: 'prompt', text: 'hi' },
        })
        const sendV3 = await broker.nextRequest('chat.send')
        expect(sendV3.body).toMatchObject({ chatId: CHAT_ID, clientMessageId: 'c2', clientProto: 3 })
        broker.sendResponse(sendV3.id, {})
        expect((await ui.nextResponse('send-v3')).ok).toBe(true)

        ui.sendRequest('approve-v3', 'chat.approve', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          requestId: REQUEST_ID,
          decision: 'once',
          edited: { proposalId: 'p1', text: 'new' },
        })
        const approveV3 = await broker.nextRequest('chat.approve')
        expect(approveV3.body).toMatchObject({
          chatId: CHAT_ID,
          requestId: REQUEST_ID,
          decision: 'once',
          edited: { proposalId: 'p1', text: 'new' },
          clientProto: 3,
        })
        broker.sendResponse(approveV3.id, {})
        expect((await ui.nextResponse('approve-v3')).ok).toBe(true)
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects v3-only ops and v3-shaped send/approve for a broker without chat.v3', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2'])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        for (const [id, op, body] of [
          ['answer', 'chat.answer', { chatId: CHAT_ID, requestId: REQUEST_ID, cancel: true }],
          ['set-model', 'chat.setModel', { chatId: CHAT_ID, model: 'group/main' }],
          [
            'queue-edit',
            'chat.queueEdit',
            { chatId: CHAT_ID, clientMessageId: 'c1', version: 0, op: 'cancel' },
          ],
          [
            'send-v3',
            'chat.send',
            { chatId: CHAT_ID, clientMessageId: 'c1', input: { kind: 'prompt', text: 'hi' } },
          ],
          [
            'approve-v3',
            'chat.approve',
            { chatId: CHAT_ID, requestId: REQUEST_ID, decision: 'reject', message: '不' },
          ],
        ] as const) {
          ui.sendRequest(id, op, { deviceId: credentials.deviceId, ...body })
          const response = await ui.nextResponse(id)
          expect(response.ok, op).toBe(false)
          expect(response.error.code, op).toBe('UNSUPPORTED_BY_DEVICE')
        }
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects v3-only ops for a Web that did not negotiate chat.v3', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2', 'chat.v3'])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })
        ui.sendRequest('answer', 'chat.answer', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          requestId: REQUEST_ID,
          cancel: true,
        })
        const response = await ui.nextResponse('answer')
        expect(response.ok).toBe(false)
        expect(response.error.code).toBe('PROTOCOL_UNSUPPORTED')
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('chat.v3 第三批上行转发与摘要投影', () => {
  it('forwards third-batch ops with clientProto 3 and broadcasts chats.changed on fork/rename/archive', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2', 'chat.v3'])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      const v2ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        ui.sendRequest('fork', 'chat.fork', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          opId: 'op-1',
          messageId: 'm1',
          files: true,
        })
        const forkReq = await broker.nextRequest('chat.fork')
        expect(forkReq.body).toEqual({
          chatId: CHAT_ID,
          opId: 'op-1',
          messageId: 'm1',
          files: true,
          clientProto: 3,
        })
        broker.sendResponse(forkReq.id, {
          child: { chatId: '123456abcdef' },
          files: { status: 'ok' },
        })
        expect((await ui.nextResponse('fork')).body).toEqual({
          child: { chatId: '123456abcdef' },
          files: { status: 'ok' },
        })
        expect((await ui.nextEvent('chats.changed')).body.deviceId).toBe(credentials.deviceId)
        expect((await v2ui.nextEvent('chats.changed')).body.deviceId).toBe(credentials.deviceId)

        ui.sendRequest('rewind', 'chat.rewindFiles', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          opId: 'op-2',
          messageId: 'm1',
        })
        const rewindReq = await broker.nextRequest('chat.rewindFiles')
        expect(rewindReq.body).toEqual({
          chatId: CHAT_ID,
          opId: 'op-2',
          messageId: 'm1',
          clientProto: 3,
        })
        broker.sendResponse(rewindReq.id, { status: 'ok', filesChanged: ['/repo/a.ts'] })
        expect((await ui.nextResponse('rewind')).body).toEqual({
          status: 'ok',
          filesChanged: ['/repo/a.ts'],
        })

        ui.sendRequest('revert', 'chat.revert', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          opId: 'op-3',
          op: 'stage',
          messageId: 'm1',
        })
        const revertReq = await broker.nextRequest('chat.revert')
        expect(revertReq.body).toEqual({
          chatId: CHAT_ID,
          opId: 'op-3',
          op: 'stage',
          messageId: 'm1',
          clientProto: 3,
        })
        broker.sendResponse(revertReq.id, { staged: true, version: 1, messageId: 'm1' })
        expect((await ui.nextResponse('revert')).body).toEqual({
          staged: true,
          version: 1,
          messageId: 'm1',
        })

        ui.sendRequest('compact', 'chat.compact', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
        })
        const compactReq = await broker.nextRequest('chat.compact')
        expect(compactReq.body).toEqual({ chatId: CHAT_ID, clientProto: 3 })
        broker.sendResponse(compactReq.id, {})
        expect((await ui.nextResponse('compact')).ok).toBe(true)

        ui.sendRequest('rename', 'chat.rename', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          title: '新名称',
        })
        const renameReq = await broker.nextRequest('chat.rename')
        expect(renameReq.body).toEqual({ chatId: CHAT_ID, title: '新名称', clientProto: 3 })
        broker.sendResponse(renameReq.id, {})
        expect((await ui.nextResponse('rename')).ok).toBe(true)
        await ui.nextEvent('chats.changed')
        await v2ui.nextEvent('chats.changed')

        ui.sendRequest('archive', 'chat.archive', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          archived: true,
        })
        const archiveReq = await broker.nextRequest('chat.archive')
        expect(archiveReq.body).toEqual({ chatId: CHAT_ID, archived: true, clientProto: 3 })
        broker.sendResponse(archiveReq.id, {})
        expect((await ui.nextResponse('archive')).ok).toBe(true)
        await ui.nextEvent('chats.changed')
        await v2ui.nextEvent('chats.changed')

        ui.sendRequest('mcp', 'chat.mcp', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          op: 'toggle',
          name: 'github',
          enabled: false,
        })
        const mcpReq = await broker.nextRequest('chat.mcp')
        expect(mcpReq.body).toEqual({
          chatId: CHAT_ID,
          op: 'toggle',
          name: 'github',
          enabled: false,
          clientProto: 3,
        })
        broker.sendResponse(mcpReq.id, { servers: [{ name: 'github', state: 'disabled' }] })
        expect((await ui.nextResponse('mcp')).body).toEqual({
          servers: [{ name: 'github', state: 'disabled' }],
        })

        ui.sendRequest('export', 'chat.export', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          format: 'markdown',
        })
        const exportReq = await broker.nextRequest('chat.export')
        expect(exportReq.body).toEqual({ chatId: CHAT_ID, format: 'markdown', clientProto: 3 })
        const blob = { blobId: 'b1', bytes: 10, sha256: 'a'.repeat(64), mime: 'text/markdown' }
        broker.sendResponse(exportReq.id, { blob })
        expect((await ui.nextResponse('export')).body).toEqual({ blob })

        ui.sendRequest('diff', 'chat.diff', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          scope: 'turn',
        })
        const diffReq = await broker.nextRequest('chat.diff')
        expect(diffReq.body).toEqual({ chatId: CHAT_ID, scope: 'turn', clientProto: 3 })
        broker.sendResponse(diffReq.id, { patch: '+x', added: 1, removed: 0 })
        expect((await ui.nextResponse('diff')).body).toEqual({ patch: '+x', added: 1, removed: 0 })

        ui.sendRequest('child', 'chat.childHistory', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          childRef: 'sub-1',
        })
        const childReq = await broker.nextRequest('chat.childHistory')
        expect(childReq.body).toEqual({ chatId: CHAT_ID, childRef: 'sub-1', clientProto: 3 })
        broker.sendResponse(childReq.id, { messages: [] })
        expect((await ui.nextResponse('child')).body).toEqual({ messages: [] })

        // chat.list 带 archived 字段：v3 窗口原样保留，v2 窗口剥离 archived。
        ui.sendRequest('v3-list', 'chat.list', {
          deviceId: credentials.deviceId,
          includeArchived: true,
        })
        const v3ListReq = await broker.nextRequest('chat.list')
        expect(v3ListReq.body).toEqual({ includeArchived: true, clientProto: 3 })
        broker.sendResponse(v3ListReq.id, {
          chats: [{ ...summary(1), archived: true }],
        })
        expect((await ui.nextResponse('v3-list')).body.chats[0]).toMatchObject({ archived: true })

        v2ui.sendRequest('v2-list', 'chat.list', { deviceId: credentials.deviceId })
        const v2ListReq = await broker.nextRequest('chat.list')
        expect(v2ListReq.body).toEqual({ clientProto: 2 })
        broker.sendResponse(v2ListReq.id, {
          chats: [{ ...summary(1), archived: true }],
        })
        const v2ListRes = await v2ui.nextResponse('v2-list')
        expect(v2ListRes.ok).toBe(true)
        expect(v2ListRes.body.chats[0]).not.toHaveProperty('archived')
      } finally {
        broker.close()
        ui.close()
        v2ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects third-batch ops for v2 Web or non-v3 broker', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['chat.v2'])
      const v3ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      const v2ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })

        for (const [id, op, body] of [
          ['fork', 'chat.fork', { chatId: CHAT_ID, opId: 'o1', messageId: 'm1' }],
          ['rewind', 'chat.rewindFiles', { chatId: CHAT_ID, opId: 'o1', messageId: 'm1' }],
          ['revert', 'chat.revert', { chatId: CHAT_ID, opId: 'o1', op: 'clear' }],
          ['compact', 'chat.compact', { chatId: CHAT_ID }],
          ['rename', 'chat.rename', { chatId: CHAT_ID, title: 'x' }],
          ['archive', 'chat.archive', { chatId: CHAT_ID, archived: true }],
          ['mcp', 'chat.mcp', { chatId: CHAT_ID, op: 'status' }],
          ['export', 'chat.export', { chatId: CHAT_ID }],
          ['diff', 'chat.diff', { chatId: CHAT_ID, scope: 'turn' }],
          ['child', 'chat.childHistory', { chatId: CHAT_ID, childRef: 's1' }],
          ['list-arch', 'chat.list', { includeArchived: true }],
        ] as const) {
          v3ui.sendRequest(`b-${id}`, op, { deviceId: credentials.deviceId, ...body })
          const bRes = await v3ui.nextResponse(`b-${id}`)
          expect(bRes.ok, op).toBe(false)
          expect(bRes.error.code, op).toBe('UNSUPPORTED_BY_DEVICE')

          v2ui.sendRequest(`u-${id}`, op, { deviceId: credentials.deviceId, ...body })
          const uRes = await v2ui.nextResponse(`u-${id}`)
          expect(uRes.ok, op).toBe(false)
          expect(uRes.error.code, op).toBe('PROTOCOL_UNSUPPORTED')
        }
      } finally {
        broker.close()
        v3ui.close()
        v2ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('projects chat.lazy.v1 events and chat.history for non-lazy v3 UI connections', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, [
        'chat.v2',
        'chat.v3',
        'chat.lazy.v1',
      ])
      const lazyUi = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
        'chat.lazy.v1',
      ])
      const oldV3Ui = await connectUi(test.gateway, cookie, test.gateway.url, ['chat.v2', 'chat.v3'])
      const blobRef = {
        blobId: 'b-lazy-1',
        bytes: 42,
        sha256: 'b'.repeat(64),
        mime: 'text/plain; charset=utf-8',
      }
      try {
        await brokerHello(broker, { protocol: 2, caps: ['chat'] })
        await subscribe(lazyUi, broker, 'lazy-sub', credentials.deviceId, 0)
        await subscribe(oldV3Ui, broker, 'oldv3-sub', credentials.deviceId, 0)

        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 10,
          event: { type: 'reasoning_start', blockId: 'rb-1' },
        })
        expect((await lazyUi.nextEvent('chat.event')).body.event).toEqual({
          type: 'reasoning_start',
          blockId: 'rb-1',
        })
        expect((await oldV3Ui.nextEvent('chat.event')).body.event).toEqual({
          type: 'gap',
          fromSeq: 10,
          toSeq: 10,
          reason: 'unsupported_event',
        })

        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 11,
          event: { type: 'reasoning_end', blockId: 'rb-1', durationMs: 900, textRef: blobRef },
        })
        expect((await lazyUi.nextEvent('chat.event')).body.event).toHaveProperty('textRef', blobRef)
        const oldEnd = await oldV3Ui.nextEvent('chat.event')
        expect(oldEnd.body.event).toEqual({ type: 'reasoning_end', blockId: 'rb-1', durationMs: 900 })
        expect(oldEnd.body.event).not.toHaveProperty('textRef')

        broker.sendEvent('chat.event', {
          chatId: CHAT_ID,
          seq: 12,
          event: { type: 'file_diff', path: '/repo/a.ts', added: 1, removed: 0, patchRef: blobRef },
        })
        expect((await lazyUi.nextEvent('chat.event')).body.event).toHaveProperty('patchRef', blobRef)
        const oldDiff = await oldV3Ui.nextEvent('chat.event')
        expect(oldDiff.body.event).toEqual({
          type: 'file_diff',
          path: '/repo/a.ts',
          added: 1,
          removed: 0,
        })
        expect(oldDiff.body.event).not.toHaveProperty('patchRef')

        // chat.history 响应同样按连接是否协商 chat.lazy.v1 做逐条目投影。
        oldV3Ui.sendRequest('hist-old', 'chat.history', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          beforeSeq: 20,
        })
        const histReq = await broker.nextRequest('chat.history')
        broker.sendResponse(histReq.id, {
          events: [
            { seq: 10, event: { type: 'reasoning_start', blockId: 'rb-1' } },
            {
              seq: 11,
              event: {
                type: 'tool_call',
                id: 't1',
                name: 'Edit',
                status: 'succeeded',
                summary: '编辑',
                kind: 'edit',
                inputRef: blobRef,
              },
            },
          ],
          hasMore: false,
        })
        const histRes = await oldV3Ui.nextResponse('hist-old')
        expect(histRes.ok).toBe(true)
        expect(histRes.body.events).toEqual([
          { seq: 10, event: { type: 'gap', fromSeq: 10, toSeq: 10, reason: 'unsupported_event' } },
          {
            seq: 11,
            event: {
              type: 'tool_call',
              id: 't1',
              name: 'Edit',
              status: 'succeeded',
              summary: '编辑',
              kind: 'edit',
            },
          },
        ])

        // chat.childHistory 对未协商 chat.childEvents.v1 的旧 UI 剥离 events 字段，避免 strict 解析失败。
        oldV3Ui.sendRequest('child-old', 'chat.childHistory', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          childRef: 'sub-1',
        })
        const childReq = await broker.nextRequest('chat.childHistory')
        broker.sendResponse(childReq.id, {
          messages: [{ id: 'm1', role: 'assistant', text: 'done', at: AT }],
          events: [
            {
              type: 'tool_call',
              id: 't1',
              name: 'Read',
              status: 'succeeded',
              summary: '读取文件 /repo/a.ts',
              kind: 'read',
              detail: { path: '/repo/a.ts' },
            },
          ],
        })
        const childRes = await oldV3Ui.nextResponse('child-old')
        expect(childRes.ok).toBe(true)
        expect(childRes.body).toEqual({
          messages: [{ id: 'm1', role: 'assistant', text: 'done', at: AT }],
        })
        expect(childRes.body).not.toHaveProperty('events')
      } finally {
        broker.close()
        lazyUi.close()
        oldV3Ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
