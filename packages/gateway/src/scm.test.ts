import { describe, expect, it } from 'vitest'

import { brokerHello, connectBroker, connectUi, enrollDevice, loginCookie, startGateway } from './test-utils.js'
import type { Logger } from './types.js'

const AT = '2026-11-25T00:00:00.000Z'
const CHAT_ID = 'abcdef012345'

function taskSummaryWithRemote() {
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
    remoteStatus: {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/repo',
      branch: 'feat/1',
      baseBranch: 'main',
      pr: {
        number: 12,
        title: 'Add SCM',
        url: 'https://github.com/org/repo/pull/12',
        state: 'open',
        draft: false,
      },
      ci: {
        state: 'running',
        total: 1,
        passed: 0,
        failed: 0,
        pending: 1,
        checks: [{ id: '1', name: 'ci', status: 'in_progress' }],
      },
      mergedIntoBase: false,
      syncedAt: AT,
    },
    createdAt: AT,
    updatedAt: AT,
    lastSeq: 1,
  }
}

describe('gateway scm.v1 forwarding, gating, projections, and log safety', () => {
  it('forwards scm.v1 ops without logging tokens, emits chats.changed on prCreate, and strips remoteStatus for old UI', async () => {
    const logs: string[] = []
    const logger: Logger = {
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
      error: msg => logs.push(msg),
    }

    const test = await startGateway({ logger })
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
        'scm.v1',
      ])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
        'scm.v1',
      ])
      const tasksOnlyUi = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
      ])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs', 'git', 'chat'] })

        // 1) scm.accountPut passes plaintext PAT only broker-bound and leaves zero trace in gateway logs
        const secretPat = 'ghp_ultra_secret_gateway_pat_9999'
        ui.sendRequest('acc-put', 'scm.accountPut', {
          deviceId: credentials.deviceId,
          provider: 'github',
          name: 'Work GH',
          host: 'github.com',
          token: secretPat,
          proxyMode: 'auto',
        })
        const brokerPut = await broker.nextRequest('scm.accountPut')
        expect(brokerPut.body).toMatchObject({ provider: 'github', token: secretPat })
        broker.sendResponse(brokerPut.id, {
          account: {
            accountId: 'scm_1',
            provider: 'github',
            name: 'Work GH',
            host: 'github.com',
            apiBaseUrl: 'https://api.github.com',
            tokenSet: true,
            tokenHint: '••••9999',
            proxyMode: 'auto',
            updatedAt: AT,
          },
        })
        const putRes = await ui.nextResponse('acc-put')
        expect(putRes.ok).toBe(true)

        // 2) git.remoteInfo & git.push forward cleanly
        ui.sendRequest('g-info', 'git.remoteInfo', { deviceId: credentials.deviceId, root: '/repo' })
        const brokerInfo = await broker.nextRequest('git.remoteInfo')
        broker.sendResponse(brokerInfo.id, { remotes: [], defaultBranch: 'main' })
        expect((await ui.nextResponse('g-info')).ok).toBe(true)

        // 3) scm.prCreate forwards and triggers chats.changed
        ui.sendRequest('pr-1', 'scm.prCreate', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          title: 'Add SCM',
        })
        const brokerPr = await broker.nextRequest('scm.prCreate')
        const remoteStatus = taskSummaryWithRemote().remoteStatus
        broker.sendResponse(brokerPr.id, { pr: remoteStatus.pr, remoteStatus })
        expect((await ui.nextResponse('pr-1')).ok).toBe(true)
        await ui.nextEvent('chats.changed')

        // 3.5) task.refreshRemote / task.failedCheckLog forwarding + task.remoteStatus push gated by scm.v1
        ui.sendRequest('t-refresh', 'task.refreshRemote', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
        })
        const brokerRefresh = await broker.nextRequest('task.refreshRemote')
        broker.sendResponse(brokerRefresh.id, { remoteStatus })
        expect((await ui.nextResponse('t-refresh')).ok).toBe(true)

        ui.sendRequest('t-log', 'task.failedCheckLog', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          checkId: '1',
        })
        const brokerLog = await broker.nextRequest('task.failedCheckLog')
        broker.sendResponse(brokerLog.id, { name: 'ci', excerpt: 'error output', truncated: false })
        expect((await ui.nextResponse('t-log')).ok).toBe(true)

        broker.sendEvent('task.remoteStatus', { chatId: CHAT_ID, status: remoteStatus })
        const uiRemoteEvt = await ui.nextEvent('task.remoteStatus')
        expect(uiRemoteEvt.body).toMatchObject({ deviceId: credentials.deviceId, chatId: CHAT_ID })

        // 4) UI with tasks.v1 but without scm.v1 gets PROTOCOL_UNSUPPORTED and stripped remoteStatus
        tasksOnlyUi.sendRequest('bad-refresh', 'task.refreshRemote', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
        })
        const refreshErr = await tasksOnlyUi.nextResponse('bad-refresh')
        expect(refreshErr.ok).toBe(false)
        if (!refreshErr.ok) expect(refreshErr.error.code).toBe('PROTOCOL_UNSUPPORTED')

        tasksOnlyUi.sendRequest('bad-push', 'git.push', {
          deviceId: credentials.deviceId,
          root: '/wt/repo/feat-1',
        })
        const pushErr = await tasksOnlyUi.nextResponse('bad-push')
        expect(pushErr.ok).toBe(false)
        if (!pushErr.ok) expect(pushErr.error.code).toBe('PROTOCOL_UNSUPPORTED')

        tasksOnlyUi.sendRequest('list-old', 'chat.list', { deviceId: credentials.deviceId })
        const brokerList = await broker.nextRequest('chat.list')
        broker.sendResponse(brokerList.id, { chats: [taskSummaryWithRemote()] })
        const listOld = await tasksOnlyUi.nextResponse('list-old')
        expect(listOld.ok).toBe(true)
        if (listOld.ok) {
          const item = (listOld.body as { chats: Array<Record<string, unknown>> }).chats[0]!
          expect(item.kind).toBe('task')
          expect(item).not.toHaveProperty('remoteStatus')
        }

        // New UI receives full remoteStatus in chat.list and chat.subscribe
        ui.sendRequest('sub-new', 'chat.subscribe', {
          deviceId: credentials.deviceId,
          chatId: CHAT_ID,
          fromSeq: 0,
        })
        const brokerSub = await broker.nextRequest('chat.subscribe')
        broker.sendResponse(brokerSub.id, {
          subscriptionId: brokerSub.body.subscriptionId as string,
          summary: taskSummaryWithRemote(),
          replayTo: 1,
        })
        const subNew = await ui.nextResponse('sub-new')
        expect(subNew.ok).toBe(true)
        if (subNew.ok) {
          const subBody = subNew.body as { summary: { remoteStatus?: { pr?: { number: number } } } }
          expect(subBody.summary.remoteStatus?.pr?.number).toBe(12)
        }

        expect(logs.join('\n')).not.toContain(secretPat)
      } finally {
        await broker.close()
        await ui.close()
        await tasksOnlyUi.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects scm.v1 ops with UNSUPPORTED_BY_DEVICE when broker lacks scm.v1', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const oldBroker = await connectBroker(test.gateway, credentials, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
      ])
      const ui = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'chat.v3',
        'tasks.v1',
        'scm.v1',
      ])
      try {
        await brokerHello(oldBroker, { protocol: 2, caps: ['fs', 'git', 'chat'] })
        ui.sendRequest('scm-list', 'scm.accountList', {
          deviceId: credentials.deviceId,
        })
        const res = await ui.nextResponse('scm-list')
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
})
