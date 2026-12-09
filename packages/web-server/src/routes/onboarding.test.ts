import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { describe, expect, it, vi } from 'vitest'

import type { ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'
import { handleOnboardingRoutes } from './onboarding.js'

function mockReq(body: unknown): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage
  emitter.headers = { 'content-type': 'application/json' }
  queueMicrotask(() => {
    emitter.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
    emitter.emit('end')
  })
  return emitter
}

function mockRes(): { res: ServerResponse; status: () => number; json: () => unknown } {
  let code = 200
  let payload = ''
  const res = {
    writeHead(s: number) {
      code = s
      return this
    },
    setHeader() {
      return this
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) payload += chunk.toString()
      return this
    },
  } as unknown as ServerResponse
  return {
    res,
    status: () => code,
    json: () => JSON.parse(payload),
  }
}

describe('handleOnboardingRoutes', () => {
  it('issues ephemeral SSH credential ticket without echoing secret and broadcasts botsChanged on incubate', async () => {
    const botsChanged = vi.fn()
    const uiHub = { botsChanged } as unknown as MeshUiHub
    const controller: Partial<ZeroHubWebController> = {
      issueOnboardingSshCredential: vi.fn().mockReturnValue({
        ticketId: 'ssh_cred_abc123',
        expiresAt: 2_000_000,
      }),
      incubateOnboardingBots: vi.fn().mockResolvedValue({
        createdBots: [
          {
            id: 'bot:scn_nas',
            kind: 'scenario',
            name: 'NAS 管家',
            description: '管理 NAS',
            personaPrompt: '',
            scope: { mode: 'scoped', deviceIds: ['nas'] },
            hostDeviceId: 'nas',
            attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        createdFlows: [],
      }),
      listBots: vi.fn().mockReturnValue({
        bots: [],
        tags: { version: 1, deviceTags: {}, projectTags: {} },
      }),
    }

    const res1 = mockRes()
    const handled1 = await handleOnboardingRoutes({
      req: mockReq({ authMode: 'password', password: 'secret-value-123' }),
      res: res1.res,
      pathname: '/api/onboarding/ssh-credential',
      method: 'POST',
      controller: controller as ZeroHubWebController,
      uiHub,
      assertCanWrite: () => undefined,
    })
    expect(handled1).toBe(true)
    expect(res1.status()).toBe(200)
    expect(res1.json()).toEqual({ ticketId: 'ssh_cred_abc123', expiresAt: 2_000_000 })
    expect(JSON.stringify(res1.json())).not.toContain('secret-value-123')

    const res2 = mockRes()
    const handled2 = await handleOnboardingRoutes({
      req: mockReq({
        items: [
          {
            bot: {
              kind: 'scenario',
              name: 'NAS 管家',
              scope: { mode: 'scoped', deviceIds: ['nas'] },
              hostDeviceId: 'nas',
            },
          },
        ],
      }),
      res: res2.res,
      pathname: '/api/onboarding/incubate',
      method: 'POST',
      controller: controller as ZeroHubWebController,
      uiHub,
      assertCanWrite: () => undefined,
    })
    expect(handled2).toBe(true)
    expect(res2.status()).toBe(200)
    expect(botsChanged).toHaveBeenCalledTimes(1)
  })
})
