import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  api,
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  loginCookie,
  startGateway,
  WsClient,
} from './test-utils.js'

async function openTerminal(
  ui: WsClient,
  broker: WsClient,
  deviceId: string,
  session = 's1',
): Promise<number> {
  ui.sendRequest('open-1', 'term.open', { deviceId, session, cols: 80, rows: 24 })
  const request = await broker.nextRequest('term.open')
  broker.sendResponse(request.id, {})
  const response = await ui.nextResponse('open-1')
  expect(response.ok).toBe(true)
  return response.body.channel as number
}

async function startExec(
  gateway: Parameters<typeof api>[0],
  cookie: string,
  deviceId: string,
  cmd = 'echo hi',
) {
  const requestPromise = api(gateway, `/api/devices/${deviceId}/exec`, {
    method: 'POST',
    cookie,
    body: { cmd },
  })
  return requestPromise
}

describe('exec forwarding', () => {
  it('runs REST exec through the broker and forwards output/exit to subscribed UI', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        ui.sendRequest('sub-1', 'devices.subscribe', { deviceIds: [credentials.deviceId] })
        await ui.nextResponse('sub-1')

        const execPromise = startExec(test.gateway, cookie, credentials.deviceId)
        const execStart = await broker.nextRequest('exec.start')
        expect(execStart.body.cmd).toBe('echo hi')
        const execId = execStart.body.execId as string
        broker.sendResponse(execStart.id, { execId })

        const execResponse = await execPromise
        expect(execResponse.status).toBe(200)
        expect(((await execResponse.json()) as { execId: string }).execId).toBe(execId)

        broker.sendEvent('exec.output', { execId, stream: 'stdout', data: 'hi\n' })
        const output = await ui.nextEvent('exec.output')
        expect(output.body).toMatchObject({
          deviceId: credentials.deviceId,
          execId,
          stream: 'stdout',
          data: 'hi\n',
        })

        broker.sendEvent('exec.exit', { execId, code: 0, signal: null, reason: 'exited' })
        const exit = await ui.nextEvent('exec.exit')
        expect(exit.body).toMatchObject({
          deviceId: credentials.deviceId,
          execId,
          code: 0,
          signal: null,
          reason: 'exited',
        })
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('terminal channels', () => {
  it('allocates a channel and forwards terminal binary frames both ways', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        const channel = await openTerminal(ui, broker, credentials.deviceId)

        ui.sendTerminal(channel, 'echo hi\n')
        const toBroker = await broker.nextBinary(message => message.channel === channel)
        expect(Buffer.from(toBroker.payload).toString('utf8')).toBe('echo hi\n')

        broker.sendTerminal(channel, 'hi\n')
        const toUi = await ui.nextBinary(message => message.channel === channel)
        expect(Buffer.from(toUi.payload).toString('utf8')).toBe('hi\n')

        broker.sendEvent('term.closed', { channel, reason: 'session_gone' })
        const closed = await ui.nextEvent('term.closed')
        expect(closed.body).toEqual({ channel, reason: 'session_gone' })
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('drops frames forged by another UI connection and closes the channel', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui1 = await connectUi(test.gateway, cookie)
      const ui2 = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        const channel = await openTerminal(ui1, broker, credentials.deviceId)

        ui2.sendTerminal(channel, 'forged')
        await expect(broker.nextBinary(() => true, 150)).rejects.toThrow(/timed out/)

        const closeRequest = await broker.nextRequest('term.close')
        expect(closeRequest.body).toEqual({ channel })

        const closed = await ui1.nextEvent('term.closed')
        expect(closed.body).toEqual({ channel, reason: 'error' })
      } finally {
        broker.close()
        ui1.close()
        ui2.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('sends term.close to the broker when the browser disconnects', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        const channel = await openTerminal(ui, broker, credentials.deviceId)
        ui.close()

        const closeRequest = await broker.nextRequest('term.close')
        expect(closeRequest.body).toEqual({ channel })
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('resume', () => {
  it('reports failedTerminals when the device is offline', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      try {
        ui.sendRequest('resume-offline', 'resume', {
          terminals: [
            { deviceId: credentials.deviceId, session: 's1', cols: 80, rows: 24 },
          ],
        })
        const response = await ui.nextResponse('resume-offline')
        expect(response.ok).toBe(true)
        expect(response.body.terminals).toEqual([])
        expect(response.body.failedTerminals).toEqual([
          {
            deviceId: credentials.deviceId,
            session: 's1',
            error: { code: 'BROKER_DISCONNECTED', message: expect.any(String) },
          },
        ])
      } finally {
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('reports failedTerminals for a missing session and keeps the successful ones', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        ui.sendRequest('resume-mixed', 'resume', {
          terminals: [
            { deviceId: credentials.deviceId, session: 's1', cols: 80, rows: 24 },
            { deviceId: credentials.deviceId, session: 'gone', cols: 80, rows: 24 },
          ],
        })

        const first = await broker.nextRequest('term.open')
        broker.sendResponse(first.id, {})
        const second = await broker.nextRequest('term.open')
        broker.sendErrorResponse(second.id, 'NOT_FOUND', 'tmux session gone: gone')

        const response = await ui.nextResponse('resume-mixed')
        expect(response.ok).toBe(true)
        expect(response.body.terminals).toEqual([
          { deviceId: credentials.deviceId, session: 's1', channel: expect.any(Number) },
        ])
        expect(response.body.failedTerminals).toEqual([
          {
            deviceId: credentials.deviceId,
            session: 'gone',
            error: { code: 'NOT_FOUND', message: 'tmux session gone: gone' },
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
})

describe('backpressure', () => {
  it('closes a terminal channel with slow_consumer when the browser stops reading', async () => {
    const test = await startGateway({ config: { maxWsBufferedBytes: 64 } })
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        const channel = await openTerminal(ui, broker, credentials.deviceId)
        ui.pause()

        // perMessageDeflate 开启时重复单字节会被极高倍率压缩，用随机不可压缩载荷制造真实的链路背压。
        const chunk = new Uint8Array(randomBytes(64 * 1024))
        for (let index = 0; index < 300; index++) broker.sendTerminal(channel, chunk)

        const closeRequest = await broker.nextRequest('term.close', 3000)
        expect(closeRequest.body).toEqual({ channel })

        ui.resume()
        const closed = await ui.nextEvent('term.closed', 3000)
        expect(closed.body).toEqual({ channel, reason: 'slow_consumer' })
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('marks exec output truncated when the browser stops reading', async () => {
    const test = await startGateway({ config: { maxWsBufferedBytes: 64 } })
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)

        const execPromise = startExec(test.gateway, cookie, credentials.deviceId)
        const execStart = await broker.nextRequest('exec.start')
        const execId = execStart.body.execId as string
        broker.sendResponse(execStart.id, { execId })
        expect((await execPromise).status).toBe(200)

        ui.pause()
        const big = randomBytes(48 * 1024).toString('base64')
        for (let index = 0; index < 300; index++) {
          broker.sendEvent('exec.output', { execId, stream: 'stdout', data: big })
        }

        // 让 gateway 在浏览器暂停读取期间处理完这批输出并触发截断标记。
        await new Promise(resolve => setTimeout(resolve, 300))
        ui.resume()
        const truncated = await ui.nextText(
          message =>
            message?.t === 'evt' &&
            message?.op === 'exec.output' &&
            message?.body?.truncated === true,
          3000,
        )
        expect(truncated.body.data).toBe('')
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
