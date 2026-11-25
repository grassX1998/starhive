import { describe, expect, it } from 'vitest'

import { brokerHello, connectBroker, connectUi, enrollDevice, loginCookie, startGateway } from './test-utils.js'

const AT = '2026-11-25T00:00:00.000Z'
const CHAT_ID = 'abcdef012345'

function taskSummary() {
  return {
    chatId: CHAT_ID,
    engine: 'claude',
    cwd: '/wt/repo/feat-1',
    mode: 'bypassPermissions',
    turnState: 'idle',
    pendingApprovals: 0,
    archived: false,
    kind: 'task',
    projectPath: '/repo',
    worktree: {
      path: '/wt/repo/feat-1',
      branch: 'feat/1',
      baseBranch: 'main',
      managed: true,
    },
    createdAt: AT,
    updatedAt: AT,
    lastSeq: 1,
  }
}

describe('gateway tasks.v1 forwarding, gating, and projections', () => {
  it('forwards task.* and new git.* ops when both broker and UI negotiated tasks.v1', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
      ])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
      ])
      const legacyV3Ui = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
      ])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs', 'git', 'chat'] })

        // 1) task.create forwards with clientProto: 3 and emits chats.changed on success
        ui.sendRequest('t-create', 'task.create', {
          deviceId: credentials.deviceId,
          opId: 'op-1',
          projectPath: '/repo',
          engine: 'claude',
          baseRef: 'main',
          branch: 'feat/1',
        })
        const brokerCreate = await broker.nextRequest('task.create')
        expect(brokerCreate.body).toMatchObject({ opId: 'op-1', clientProto: 3 })
        broker.sendEvent('task.setupProgress', {
          opId: 'op-1',
          phase: 'running',
          stages: [{ id: 'checkout', status: 'running' }],
        })
        const evt = await ui.nextEvent('task.setupProgress')
        expect(evt.body).toMatchObject({ deviceId: credentials.deviceId, opId: 'op-1' })

        broker.sendResponse(brokerCreate.id, {
          chatId: CHAT_ID,
          worktree: { path: '/wt/repo/feat-1', branch: 'feat/1', baseBranch: 'main' },
        })
        const uiRes = await ui.nextResponse('t-create')
        expect(uiRes.ok).toBe(true)
        await ui.nextEvent('chats.changed')

        // 2) git.diffBranch forwards cleanly
        ui.sendRequest('g-diff', 'git.diffBranch', {
          deviceId: credentials.deviceId,
          root: '/wt/repo/feat-1',
          baseRef: 'main',
        })
        const brokerDiff = await broker.nextRequest('git.diffBranch')
        broker.sendResponse(brokerDiff.id, { baseRef: 'main', aheadCommits: [], files: [] })
        expect((await ui.nextResponse('g-diff')).ok).toBe(true)

        // 3) UI without tasks.v1 gets PROTOCOL_UNSUPPORTED and stripped ChatSummary
        legacyV3Ui.sendRequest('bad-task', 'task.archive', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
        })
        const legacyErr = await legacyV3Ui.nextResponse('bad-task')
        expect(legacyErr.ok).toBe(false)
        if (!legacyErr.ok) expect(legacyErr.error.code).toBe('PROTOCOL_UNSUPPORTED')

        legacyV3Ui.sendRequest('bad-merge-base', 'git.diffBase', {
          deviceId: credentials.deviceId,
          root: '/wt/repo/feat-1',
          path: 'a.ts',
          ref: 'MERGE_BASE',
          baseRef: 'main',
        })
        const mbErr = await legacyV3Ui.nextResponse('bad-merge-base')
        expect(mbErr.ok).toBe(false)
        if (!mbErr.ok) expect(mbErr.error.code).toBe('PROTOCOL_UNSUPPORTED')

        legacyV3Ui.sendRequest('list-1', 'chat.list', { deviceId: credentials.deviceId })
        const brokerList = await broker.nextRequest('chat.list')
        broker.sendResponse(brokerList.id, { chats: [taskSummary()] })
        const listRes = await legacyV3Ui.nextResponse('list-1')
        expect(listRes.ok).toBe(true)
        if (listRes.ok) {
          const item = (listRes.body as { chats: Array<Record<string, unknown>> }).chats[0]!
          expect(item).not.toHaveProperty('kind')
          expect(item).not.toHaveProperty('projectPath')
          expect(item).not.toHaveProperty('worktree')
          expect(item.archived).toBe(false)
        }
      } finally {
        await broker.close()
        await ui.close()
        await legacyV3Ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects tasks.v1 ops with UNSUPPORTED_BY_DEVICE when broker lacks tasks.v1', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const oldBroker = await connectBroker(test.gateway, credentials, ['chat.v2', 'chat.v3'])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
      ])
      try {
        await brokerHello(oldBroker, { protocol: 2, caps: ['fs', 'git', 'chat'] })
        ui.sendRequest('wt-list', 'git.worktreeList', {
          deviceId: credentials.deviceId,
          root: '/repo',
        })
        const res = await ui.nextResponse('wt-list')
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED_BY_DEVICE')
      } finally {
        await oldBroker.close()
        await ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects image attachments on task.create and v3 chat.send when broker lacks chat.images.v1', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
      ])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
        'chat.images.v1',
        'tasks.v1',
      ])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs', 'git', 'chat'] })
        ui.sendRequest('t-img', 'task.create', {
          deviceId: credentials.deviceId,
          opId: 'op-img',
          projectPath: '/repo',
          engine: 'claude',
          baseRef: 'main',
          initialInput: {
            clientMessageId: 'm-img-1',
            text: '',
            attachments: [{ kind: 'image', path: '/home/a/pic.png', mimeType: 'image/png' }],
          },
        })
        const taskRes = await ui.nextResponse('t-img')
        expect(taskRes.ok).toBe(false)
        if (!taskRes.ok) expect(taskRes.error.code).toBe('UNSUPPORTED_BY_DEVICE')

        ui.sendRequest('c-img', 'chat.send', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          clientMessageId: 'm-img-2',
          input: {
            kind: 'prompt',
            text: '',
            attachments: [{ kind: 'image', path: '/home/a/pic.png', mimeType: 'image/png' }],
          },
        })
        const chatRes = await ui.nextResponse('c-img')
        expect(chatRes.ok).toBe(false)
        if (!chatRes.ok) expect(chatRes.error.code).toBe('UNSUPPORTED_BY_DEVICE')
      } finally {
        await broker.close()
        await ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
