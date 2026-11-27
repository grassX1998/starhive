import { describe, expect, it } from 'vitest'

import { ENGINE_LOCK, FEATURE_HEADER } from '@starhive/protocol'

import { emptyAgentConfig } from './agentConfigStore.js'
import {
  api,
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  loginCookie,
  startGateway,
  waitDeviceStatus,
  type WsClient,
} from './test-utils.js'

/**
 * engines.v2（A4）：系统引擎 agy 只在两跳都协商时出现；
 * 未协商 engines.v2 的 Web（当前线上 chat.v3 + engines.v1）一律按旧引擎集合投影。
 */

const AT = '2026-11-22T00:00:00.000Z'
const AGY_CHAT = 'agyagyagy000'
const CLAUDE_CHAT = 'claude000000'

// 版本与锁表一致：auto 策略不会下发 engines.ensure。
const MANAGED = {
  claude: { status: 'ready', activeVersion: ENGINE_LOCK.claude['linux-x64'].version },
  codex: { status: 'ready', activeVersion: ENGINE_LOCK.codex['linux-x64'].version },
  opencode: { status: 'ready', activeVersion: ENGINE_LOCK.opencode['linux-x64'].version },
} as const

const WITH_AGY = {
  ...MANAGED,
  agy: { status: 'ready', activeVersion: ENGINE_LOCK.agy['linux-x64'].version },
} as const

const V1 = ['chat.v2', 'chat.v3', 'agentConfig.v1', 'agentConfig.v2', 'engines.v1']
const V2 = [...V1, 'engines.v2']

function summary(chatId: string, engine: string, mode: string) {
  return {
    chatId,
    engine,
    cwd: '/repo',
    mode,
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: AT,
    updatedAt: AT,
    lastSeq: 0,
  }
}

const agySummary = summary(AGY_CHAT, 'agy', 'default')
const claudeSummary = summary(CLAUDE_CHAT, 'claude', 'default')

async function setup(brokerFeatures: string[]) {
  const test = await startGateway()
  const cookie = await loginCookie(test.gateway)
  const credentials = await enrollDevice(test.gateway, cookie)
  const broker = await connectBroker(test.gateway, credentials, brokerFeatures)
  await brokerHello(broker, { protocol: 2, caps: ['fs', 'chat'], engines: WITH_AGY })
  await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
  return { test, cookie, deviceId: credentials.deviceId, broker }
}

async function answerSubscribe(broker: WsClient, chatSummary: Record<string, unknown>) {
  const req = await broker.nextRequest('chat.subscribe')
  broker.sendResponse(req.id, {
    subscriptionId: req.body.subscriptionId,
    summary: chatSummary,
    replayTo: 0,
  })
  return req
}

describe('engines.v2：引擎状态投影', () => {
  it('两跳都协商才带 agy；未协商 engines.v2 的 Web 在 WS 与 REST 上都看不到', async () => {
    const { test, cookie, deviceId, broker } = await setup(V2)
    const oldUi = await connectUi(test.gateway, cookie, test.gateway.url, V1)
    const newUi = await connectUi(test.gateway, cookie, test.gateway.url, V2)
    try {
      expect(broker.upgradeHeaders[FEATURE_HEADER]).toContain('engines.v2')

      oldUi.sendRequest('o', 'devices.subscribe', {})
      expect((await oldUi.nextResponse('o')).body.devices[0].engines).toEqual(MANAGED)
      newUi.sendRequest('n', 'devices.subscribe', {})
      expect((await newUi.nextResponse('n')).body.devices[0].engines).toEqual(WITH_AGY)

      broker.sendEvent('engines.status', { engines: WITH_AGY })
      expect((await oldUi.nextEvent('engines.status')).body.engines).toEqual(MANAGED)
      expect((await newUi.nextEvent('engines.status')).body.engines).toEqual(WITH_AGY)

      const v1Header = { [FEATURE_HEADER]: 'engines.v1' }
      const v2Header = { [FEATURE_HEADER]: 'engines.v1,engines.v2' }
      const oldList = (await (await api(test.gateway, '/api/devices', { cookie, headers: v1Header })).json()) as any
      expect(oldList.devices[0].engines).toEqual(MANAGED)
      const newList = (await (await api(test.gateway, '/api/devices', { cookie, headers: v2Header })).json()) as any
      expect(newList.devices[0].engines).toEqual(WITH_AGY)
      // engines.v2 单独声明（缺 engines.v1）不生效。
      const onlyV2 = (await (
        await api(test.gateway, '/api/devices', { cookie, headers: { [FEATURE_HEADER]: 'engines.v2' } })
      ).json()) as any
      expect(onlyV2.devices[0].engines).toBeUndefined()

      const oldEngines = (await (
        await api(test.gateway, `/api/devices/${deviceId}/engines`, { cookie, headers: v1Header })
      ).json()) as any
      expect(oldEngines.engines).toEqual(MANAGED)
      const newEngines = (await (
        await api(test.gateway, `/api/devices/${deviceId}/engines`, { cookie, headers: v2Header })
      ).json()) as any
      expect(newEngines.engines).toEqual(WITH_AGY)

      // 未知引擎返回 404；agy 已支持统一托管安装（独立用例覆盖）。
      const unknownEnsure = await api(test.gateway, `/api/devices/${deviceId}/engines/unknown/ensure`, {
        method: 'POST',
        cookie,
        body: {},
      })
      expect(unknownEnsure.status).toBe(404)
    } finally {
      broker.close()
      oldUi.close()
      newUi.close()
      await test.cleanup()
    }
  })

  it('未协商 engines.v2 的 broker 即便上报 agy 也被剥掉', async () => {
    const { test, cookie, broker } = await setup(V1)
    const newUi = await connectUi(test.gateway, cookie, test.gateway.url, V2)
    try {
      newUi.sendRequest('n', 'devices.subscribe', {})
      expect((await newUi.nextResponse('n')).body.devices[0].engines).toEqual(MANAGED)
    } finally {
      broker.close()
      newUi.close()
      await test.cleanup()
    }
  })
})

describe('engines.v2：对话投影与门控', () => {
  it('chat.list 过滤 agy；chat.subscribe 命中 agy 回 PROTOCOL_UNSUPPORTED 并向 broker 退订', async () => {
    const { test, cookie, deviceId, broker } = await setup(V2)
    const oldUi = await connectUi(test.gateway, cookie, test.gateway.url, V1)
    const newUi = await connectUi(test.gateway, cookie, test.gateway.url, V2)
    try {
      oldUi.sendRequest('l1', 'chat.list', { deviceId })
      const list1 = await broker.nextRequest('chat.list')
      broker.sendResponse(list1.id, { chats: [claudeSummary, agySummary] })
      expect((await oldUi.nextResponse('l1')).body.chats.map((c: any) => c.chatId)).toEqual([
        CLAUDE_CHAT,
      ])
      newUi.sendRequest('l2', 'chat.list', { deviceId })
      const list2 = await broker.nextRequest('chat.list')
      broker.sendResponse(list2.id, { chats: [claudeSummary, agySummary] })
      expect((await newUi.nextResponse('l2')).body.chats).toHaveLength(2)

      oldUi.sendRequest('s1', 'chat.subscribe', { deviceId, chatId: AGY_CHAT, fromSeq: 0 })
      await answerSubscribe(broker, agySummary)
      const rejected = await oldUi.nextResponse('s1')
      expect(rejected.ok).toBe(false)
      expect(rejected.error.code).toBe('PROTOCOL_UNSUPPORTED')
      const unsub = await broker.nextRequest('chat.unsubscribe')
      expect(unsub.body.chatId).toBe(AGY_CHAT)
      broker.sendResponse(unsub.id, {})

      // 被拒的窗口收不到该对话的实时帧。
      broker.sendEvent('chat.event', {
        chatId: AGY_CHAT,
        seq: 1,
        event: { type: 'text_delta', text: 'live' },
      })
      await expect(oldUi.nextEvent('chat.event', 150)).rejects.toThrow(/timed out/)

      newUi.sendRequest('s2', 'chat.subscribe', { deviceId, chatId: AGY_CHAT, fromSeq: 0 })
      await answerSubscribe(broker, agySummary)
      expect((await newUi.nextResponse('s2')).ok).toBe(true)
    } finally {
      broker.close()
      oldUi.close()
      newUi.close()
      await test.cleanup()
    }
  })

  it('resume.chats 中的 agy 对话列入 failedChats{PROTOCOL_UNSUPPORTED}', async () => {
    const { test, cookie, deviceId, broker } = await setup(V2)
    const oldUi = await connectUi(test.gateway, cookie, test.gateway.url, V1)
    try {
      oldUi.sendRequest('r', 'resume', {
        chats: [
          { deviceId, chatId: CLAUDE_CHAT, fromSeq: 0 },
          { deviceId, chatId: AGY_CHAT, fromSeq: 0 },
        ],
      })
      await answerSubscribe(broker, claudeSummary)
      await answerSubscribe(broker, agySummary)
      const unsub = await broker.nextRequest('chat.unsubscribe')
      broker.sendResponse(unsub.id, {})
      const resumed = await oldUi.nextResponse('r')
      expect(resumed.ok).toBe(true)
      expect(resumed.body.devices[0].engines).toEqual(MANAGED)
      expect(resumed.body.chats.map((c: any) => c.chatId)).toEqual([CLAUDE_CHAT])
      expect(resumed.body.failedChats).toEqual([
        {
          deviceId,
          chatId: AGY_CHAT,
          error: { code: 'PROTOCOL_UNSUPPORTED', message: expect.any(String) },
        },
      ])
    } finally {
      broker.close()
      oldUi.close()
      await test.cleanup()
    }
  })

  it('agy chat.create：Web 未协商回 PROTOCOL_UNSUPPORTED，broker 未协商回 UNSUPPORTED_BY_DEVICE', async () => {
    const { test, cookie, deviceId, broker } = await setup(V1)
    const oldUi = await connectUi(test.gateway, cookie, test.gateway.url, V1)
    const newUi = await connectUi(test.gateway, cookie, test.gateway.url, V2)
    try {
      const body = { deviceId, engine: 'agy', cwd: '/repo' }
      oldUi.sendRequest('c1', 'chat.create', body)
      expect((await oldUi.nextResponse('c1')).error.code).toBe('PROTOCOL_UNSUPPORTED')
      newUi.sendRequest('c2', 'chat.create', body)
      expect((await newUi.nextResponse('c2')).error.code).toBe('UNSUPPORTED_BY_DEVICE')
      await expect(broker.nextRequest('chat.create', 150)).rejects.toThrow(/timed out/)
    } finally {
      broker.close()
      oldUi.close()
      newUi.close()
      await test.cleanup()
    }
  })
})

describe('engines.v2：Agent 配置 systemEngines（A3）', () => {
  it('GET 投影、旧页面 PUT 保留并删掉消失设备键、apply 按 broker 协商投影', async () => {
    const { test, cookie, deviceId, broker } = await setup(V1)
    try {
      const v2Header = { [FEATURE_HEADER]: 'agentConfig.v2,engines.v1,engines.v2' }
      const v1Header = { [FEATURE_HEADER]: 'agentConfig.v2,engines.v1' }
      const config = {
        ...emptyAgentConfig(),
        systemEngines: {
          agy: { enabled: true, devices: { [deviceId]: { enabled: false }, gone: { enabled: true } } },
        },
      }
      const put = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        headers: v2Header,
        body: { rev: 0, config },
      })
      expect(put.status).toBe(200)
      // 未协商 engines.v2 的 broker 收到的有效配置不带 systemEngines。
      const apply = await broker.nextRequest('agentConfig.apply')
      expect('systemEngines' in apply.body.config).toBe(false)
      broker.sendResponse(apply.id, {})

      const fresh = (await (await api(test.gateway, '/api/agent-config', { cookie, headers: v2Header })).json()) as any
      // 新页面 PUT 也删掉已不存在的设备键。
      expect(fresh.config.systemEngines).toEqual({
        agy: { enabled: true, devices: { [deviceId]: { enabled: false } } },
      })
      const legacy = (await (await api(test.gateway, '/api/agent-config', { cookie, headers: v1Header })).json()) as any
      expect('systemEngines' in legacy.config).toBe(false)

      // 旧页面保存：磁盘上的 systemEngines 保留。
      const legacyPut = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        headers: v1Header,
        body: { rev: 1, config: { ...legacy.config, instructions: { text: '改过' } } },
      })
      expect(legacyPut.status).toBe(200)
      const apply2 = await broker.nextRequest('agentConfig.apply')
      broker.sendResponse(apply2.id, {})
      const after = (await (await api(test.gateway, '/api/agent-config', { cookie, headers: v2Header })).json()) as any
      expect(after.config.instructions).toEqual({ text: '改过' })
      expect(after.config.systemEngines).toEqual(fresh.config.systemEngines)
    } finally {
      broker.close()
      await test.cleanup()
    }
  })

  it('协商 engines.v2 的 broker 收到按设备解析的 systemEngines', async () => {
    const { test, cookie, deviceId, broker } = await setup(V2)
    try {
      const put = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2' },
        body: {
          rev: 0,
          config: {
            ...emptyAgentConfig(),
            systemEngines: { agy: { enabled: true, devices: { [deviceId]: { enabled: false } } } },
          },
        },
      })
      expect(put.status).toBe(200)
      const apply = await broker.nextRequest('agentConfig.apply')
      expect(apply.body.config.systemEngines).toEqual({ agy: { enabled: false } })
      broker.sendResponse(apply.id, {})
    } finally {
      broker.close()
      await test.cleanup()
    }
  })
})

describe('engines.v2：一键系统引擎更新（agy update）', () => {
  it('单设备 POST /api/devices/:id/engines/agy/update 下发 engines.updateSystem；非系统引擎 404；未协商回 501', async () => {
    const legacy = await setup(V1)
    try {
      const res = await api(legacy.test.gateway, `/api/devices/${legacy.deviceId}/engines/agy/update`, {
        method: 'POST',
        cookie: legacy.cookie,
        body: {},
      })
      expect(res.status).toBe(501)
    } finally {
      legacy.broker.close()
      await legacy.test.cleanup()
    }

    const { test, cookie, deviceId, broker } = await setup(V2)
    try {
      const badEngine = await api(test.gateway, `/api/devices/${deviceId}/engines/unknown/update`, {
        method: 'POST',
        cookie,
        body: {},
      })
      expect(badEngine.status).toBe(404)

      const claudeTask = api(test.gateway, `/api/devices/${deviceId}/engines/claude/update`, {
        method: 'POST',
        cookie,
        body: {},
      })
      const claudeReq = await broker.nextRequest('engines.updateSystem')
      expect(claudeReq.body).toEqual({ engine: 'claude' })
      broker.sendResponse(claudeReq.id, {})
      const claudeRes = await claudeTask
      expect(claudeRes.status).toBe(200)
      expect(await claudeRes.json()).toEqual({ engine: 'claude', accepted: true })

      const task = api(test.gateway, `/api/devices/${deviceId}/engines/agy/update`, {
        method: 'POST',
        cookie,
        body: {},
      })
      const req = await broker.nextRequest('engines.updateSystem')
      expect(req.body).toEqual({ engine: 'agy' })
      broker.sendResponse(req.id, {})

      const res = await task
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ engine: 'agy', accepted: true })
    } finally {
      broker.close()
      await test.cleanup()
    }
  })

  it('单设备 POST /api/devices/:id/engines/agy/ensure 下发 engines.ensure；未协商 engines.v2 回 501', async () => {
    const legacy = await setup(V1)
    try {
      const res = await api(legacy.test.gateway, `/api/devices/${legacy.deviceId}/engines/agy/ensure`, {
        method: 'POST',
        cookie: legacy.cookie,
        body: {},
      })
      expect(res.status).toBe(501)
    } finally {
      legacy.broker.close()
      await legacy.test.cleanup()
    }

    const { test, cookie, deviceId, broker } = await setup(V2)
    try {
      const task = api(test.gateway, `/api/devices/${deviceId}/engines/agy/ensure`, {
        method: 'POST',
        cookie,
        body: {},
      })
      const req = await broker.nextRequest('engines.ensure')
      expect(req.body).toEqual({ engine: 'agy', version: ENGINE_LOCK.agy['linux-x64'].version })
      broker.sendResponse(req.id, {})
      const res = await task
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        engine: 'agy',
        version: ENGINE_LOCK.agy['linux-x64'].version,
      })
    } finally {
      broker.close()
      await test.cleanup()
    }
  })

  it('批量 POST /api/agent-config/engines/system-update 向未安装或版本未对齐的在线设备派发 engines.ensure，已是目标版本的跳过', async () => {
    const test = await startGateway()
    const cookie = await loginCookie(test.gateway)
    const readyCreds = await enrollDevice(test.gateway, cookie)
    const missingCreds = await enrollDevice(test.gateway, cookie)
    // 设为 manual 避免 hello 自动下发干扰批量接口断言
    await api(test.gateway, `/api/devices/${readyCreds.deviceId}/engines/policy`, {
      method: 'PUT',
      cookie,
      body: { policy: 'manual' },
    })
    await api(test.gateway, `/api/devices/${missingCreds.deviceId}/engines/policy`, {
      method: 'PUT',
      cookie,
      body: { policy: 'manual' },
    })
    const readyBroker = await connectBroker(test.gateway, readyCreds, V2)
    const missingBroker = await connectBroker(test.gateway, missingCreds, V2)
    try {
      await brokerHello(readyBroker, {
        protocol: 2,
        caps: ['fs', 'chat'],
        engines: {
          ...MANAGED,
          agy: { status: 'ready', activeVersion: ENGINE_LOCK.agy['linux-x64'].version },
        },
      })
      await brokerHello(missingBroker, { protocol: 2, caps: ['fs', 'chat'], engines: MANAGED })
      await waitDeviceStatus(test.gateway, cookie, readyCreds.deviceId, 'online')
      await waitDeviceStatus(test.gateway, cookie, missingCreds.deviceId, 'online')

      const task = api(test.gateway, '/api/agent-config/engines/system-update', {
        method: 'POST',
        cookie,
        body: { engine: 'agy' },
      })
      const req = await missingBroker.nextRequest('engines.ensure')
      expect(req.body).toEqual({ engine: 'agy', version: ENGINE_LOCK.agy['linux-x64'].version })
      missingBroker.sendResponse(req.id, {})

      const res = await task
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        engine: string
        dispatched: string[]
        results: Array<{ deviceId: string; status: string; reason?: string }>
      }
      expect(json.engine).toBe('agy')
      expect(json.dispatched).toEqual([missingCreds.deviceId])
      expect(json.results.find(item => item.deviceId === missingCreds.deviceId)?.status).toBe(
        'accepted',
      )
      expect(json.results.find(item => item.deviceId === readyCreds.deviceId)).toMatchObject({
        status: 'skipped',
      })
      await expect(readyBroker.nextRequest('engines.ensure', 150)).rejects.toThrow(/timed out/)
    } finally {
      readyBroker.close()
      missingBroker.close()
      await test.cleanup()
    }
  })

  it('批量同步跳过配置中明确停用该 Agent 的设备', async () => {
    const test = await startGateway()
    const cookie = await loginCookie(test.gateway)
    const enabledCreds = await enrollDevice(test.gateway, cookie)
    const disabledCreds = await enrollDevice(test.gateway, cookie)
    await api(test.gateway, `/api/devices/${enabledCreds.deviceId}/engines/policy`, {
      method: 'PUT',
      cookie,
      body: { policy: 'manual' },
    })
    await api(test.gateway, `/api/devices/${disabledCreds.deviceId}/engines/policy`, {
      method: 'PUT',
      cookie,
      body: { policy: 'manual' },
    })

    const cfg = emptyAgentConfig()
    cfg.deviceOverrides[disabledCreds.deviceId] = {
      'engineAuth:claude': { mode: 'off' },
    }
    const putRes = await api(test.gateway, '/api/agent-config', {
      method: 'PUT',
      cookie,
      headers: { [FEATURE_HEADER]: V2.concat('agentConfig.v3').join(',') },
      body: { rev: cfg.rev, config: cfg },
    })
    expect(putRes.status).toBe(200)

    const enabledBroker = await connectBroker(test.gateway, enabledCreds, V2)
    const disabledBroker = await connectBroker(test.gateway, disabledCreds, V2)
    try {
      const missingClaude = {
        ...MANAGED,
        claude: { status: 'missing' as const },
      }
      await brokerHello(enabledBroker, { protocol: 2, caps: ['fs', 'chat'], engines: missingClaude })
      await brokerHello(disabledBroker, { protocol: 2, caps: ['fs', 'chat'], engines: missingClaude })
      await waitDeviceStatus(test.gateway, cookie, enabledCreds.deviceId, 'online')
      await waitDeviceStatus(test.gateway, cookie, disabledCreds.deviceId, 'online')

      const task = api(test.gateway, '/api/agent-config/engines/system-update', {
        method: 'POST',
        cookie,
        body: { engine: 'claude' },
      })
      const req = await enabledBroker.nextRequest('engines.ensure')
      expect(req.body).toEqual({
        engine: 'claude',
        version: ENGINE_LOCK.claude['linux-x64'].version,
      })
      enabledBroker.sendResponse(req.id, {})

      const res = await task
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        dispatched: string[]
        results: Array<{ deviceId: string; status: string; reason?: string }>
      }
      expect(json.dispatched).toEqual([enabledCreds.deviceId])
      expect(json.results.find(item => item.deviceId === disabledCreds.deviceId)).toMatchObject({
        status: 'skipped',
        reason: '该设备已停用此 Agent',
      })
      await expect(disabledBroker.nextRequest('engines.ensure', 150)).rejects.toThrow(/timed out/)
    } finally {
      enabledBroker.close()
      disabledBroker.close()
      await test.cleanup()
    }
  })
})
