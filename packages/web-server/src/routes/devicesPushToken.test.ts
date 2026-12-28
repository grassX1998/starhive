import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'

import type { AuthPrincipal } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import type { PeerRouter, ZeroHubWebController } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'
import { handleDeviceRoutes } from './devices.js'

function createMockReqRes(method: string, path: string, body?: unknown) {
  const raw = body !== undefined ? JSON.stringify(body) : ''
  const req = Readable.from(raw.length > 0 ? [Buffer.from(raw, 'utf8')] : []) as IncomingMessage
  req.method = method
  req.url = path
  req.headers = { 'content-type': 'application/json' }
  let responseBody = ''
  const headers = new Map<string, string>()
  const mockRes = {
    statusCode: 200,
    headersSent: false,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value))
      return mockRes
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase())
    },
    writeHead(status: number, hdrs?: Record<string, string>) {
      mockRes.statusCode = status
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), String(v))
      }
      return mockRes
    },
    end(chunk?: unknown) {
      if (chunk !== undefined && typeof chunk !== 'function') {
        responseBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      }
      mockRes.headersSent = true
      return mockRes
    },
  }
  const res = mockRes as unknown as ServerResponse
  return { req, res, getBody: () => responseBody }
}

const dummyRouter = {
  listSummaries: () => [],
} as unknown as PeerRouter

describe('/api/devices/self/push-token & MeshUiHub active device tracking', () => {
  it('allows device principal to register and delete push token without echoing token', async () => {
    const setDevicePushToken = vi.fn(async () => ({
      ok: true as const,
      kind: 'fcm' as const,
      updatedAt: '2026-12-28T10:00:00.000Z',
    }))
    const deleteDevicePushToken = vi.fn(async () => ({ ok: true as const }))
    const controller = {
      setDevicePushToken,
      deleteDevicePushToken,
    } as unknown as ZeroHubWebController
    const uiHub = new MeshUiHub({
      router: dummyRouter,
      pingIntervalMs: 0,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    const devicePrincipal: AuthPrincipal = {
      kind: 'device',
      id: 'dev_android_01',
      role: 'member',
      authMethod: 'device-challenge',
    }

    const post = createMockReqRes('POST', '/api/devices/self/push-token', {
      kind: 'fcm',
      token: 'secret_fcm_tok_abc123',
    })
    const handledPost = await handleDeviceRoutes({
      req: post.req,
      res: post.res,
      url: new URL('https://127.0.0.1/api/devices/self/push-token'),
      pathname: '/api/devices/self/push-token',
      method: 'POST',
      principal: devicePrincipal,
      router: dummyRouter,
      uiHub,
      workspaceInfo: {
        workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        deviceId: 'dev_host',
        role: 'root',
        canWrite: true,
      },
      controller,
    })
    expect(handledPost).toBe(true)
    expect(post.res.statusCode).toBe(200)
    expect(setDevicePushToken).toHaveBeenCalledWith('dev_android_01', {
      kind: 'fcm',
      token: 'secret_fcm_tok_abc123',
    })
    expect(post.getBody()).not.toContain('secret_fcm_tok_abc123')

    const del = createMockReqRes('DELETE', '/api/devices/self/push-token')
    const handledDel = await handleDeviceRoutes({
      req: del.req,
      res: del.res,
      url: new URL('https://127.0.0.1/api/devices/self/push-token'),
      pathname: '/api/devices/self/push-token',
      method: 'DELETE',
      principal: devicePrincipal,
      router: dummyRouter,
      uiHub,
      controller,
    })
    expect(handledDel).toBe(true)
    expect(del.res.statusCode).toBe(200)
    expect(deleteDevicePushToken).toHaveBeenCalledWith('dev_android_01')
    uiHub.close()
  })

  it('rejects non-device principals with 403 UNAUTHORIZED', async () => {
    const uiHub = new MeshUiHub({
      router: dummyRouter,
      pingIntervalMs: 0,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    const adminPrincipal: AuthPrincipal = {
      kind: 'local-admin',
      id: 'admin',
      role: 'admin',
      authMethod: 'token',
    }
    const post = createMockReqRes('POST', '/api/devices/self/push-token', {
      kind: 'fcm',
      token: 'tok',
    })
    await expect(
      handleDeviceRoutes({
        req: post.req,
        res: post.res,
        url: new URL('https://127.0.0.1/api/devices/self/push-token'),
        pathname: '/api/devices/self/push-token',
        method: 'POST',
        principal: adminPrincipal,
        router: dummyRouter,
        uiHub,
      }),
    ).rejects.toThrow(/仅已入域设备身份/)
    uiHub.close()
  })

  it('tracks active device UI WebSocket connections accurately', () => {
    const uiHub = new MeshUiHub({
      router: dummyRouter,
      pingIntervalMs: 0,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const fakeWs = {
      readyState: 1,
      bufferedAmount: 0,
      on: (evt: string, fn: (...args: unknown[]) => void) => listeners.set(evt, fn),
      send: () => {},
      close: () => {
        fakeWs.readyState = 3
        listeners.get('close')?.()
      },
      terminate: () => {},
      ping: () => {},
    }
    uiHub.attach(fakeWs as never, ['bot.v1'], {
      principal: {
        kind: 'device',
        id: 'dev_mobile_9',
        role: 'member',
        authMethod: 'device-challenge',
      },
    })
    expect(uiHub.hasActiveDeviceConnection('dev_mobile_9')).toBe(true)
    expect(uiHub.hasActiveDeviceConnection('dev_other')).toBe(false)
    expect(uiHub.listActiveUiDeviceIds().has('dev_mobile_9')).toBe(true)

    fakeWs.close()
    expect(uiHub.hasActiveDeviceConnection('dev_mobile_9')).toBe(false)
    uiHub.close()
  })
})
