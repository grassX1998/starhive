import type { Project } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { ApiClient } from './client'

const PROJECT: Project = {
  deviceId: 'd-1',
  path: '/srv/app',
  addedAt: '2026-04-17T00:00:00.000Z',
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('ApiClient 项目 REST 接口', () => {
  it('listProjects 走 GET /api/projects 并返回 supported', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const api = new ApiClient({
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return jsonResponse(200, { projects: [PROJECT] })
      },
    })

    await expect(api.listProjects()).resolves.toEqual({
      supported: true,
      projects: [PROJECT],
    })
    expect(calls[0]).toMatchObject({
      url: '/api/projects',
      init: { method: 'GET', credentials: 'include' },
    })
  })

  it('旧 hub 的 404 映射为 supported:false，而不是空列表', async () => {
    const api = new ApiClient({
      fetchImpl: async () => jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'nope' } }),
    })

    await expect(api.listProjects()).resolves.toEqual({ supported: false })
  })

  it('addProject / removeProject 使用 POST/DELETE 与项目请求体', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const api = new ApiClient({
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        if (init?.method === 'DELETE') return jsonResponse(200, { ok: true })
        return jsonResponse(200, { project: PROJECT })
      },
    })

    await expect(api.addProject('d-1', '/srv/app')).resolves.toEqual(PROJECT)
    await api.removeProject('d-1', '/srv/app')

    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ url: '/api/projects', init: { method: 'POST' } })
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      deviceId: 'd-1',
      path: '/srv/app',
    })
    expect(calls[1]).toMatchObject({ url: '/api/projects', init: { method: 'DELETE' } })
  })

  it('addProject 的 404（设备不存在）按错误抛出，不当作不支持', async () => {
    const api = new ApiClient({
      fetchImpl: async () => jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'unknown' } }),
    })

    await expect(api.addProject('d-1', '/srv/app')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('401 触发 onUnauthorized 回调', async () => {
    const onUnauthorized = vi.fn()
    const api = new ApiClient({
      onUnauthorized,
      fetchImpl: async () =>
        jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'login required' } }),
    })

    await expect(api.listProjects()).rejects.toMatchObject({ status: 401 })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })
})
