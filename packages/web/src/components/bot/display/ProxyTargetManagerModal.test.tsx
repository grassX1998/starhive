// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import type { DeviceSummary, WebProxyConfigTarget } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProxyTargetManagerModal } from './ProxyTargetManagerModal'

const DEVICES: DeviceSummary[] = [
  {
    deviceId: 'dev-alpha',
    hostname: 'alpha-box',
    os: 'linux',
    arch: 'x64',
    version: '0.200.0',
    home: '/home/dev',
    status: 'online',
    lastSeenAt: '2026-12-31T08:00:00Z',
    tailnet: { ip: '100.64.0.10', name: 'alpha.ts.net' },
  },
]

describe('ProxyTargetManagerModal', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    delete window.__STARHIVE_DESKTOP__
    cleanup()
    vi.unstubAllGlobals()
  })

  it('shows local override as read-only, creates device-bound target with save+probe, switches to private URL mode, and deletes with confirmation', async () => {
    let store: WebProxyConfigTarget[] = [
      {
        id: 'local-dsh',
        label: 'Local Override DSH',
        kind: 'dsh',
        targetUrl: 'http://127.0.0.1:7654',
        healthPath: '/',
        order: 0,
        embedMode: 'iframe',
        allowUpstreamAuthorization: false,
        source: 'local',
        resolved: true,
        resolvedTargetUrl: 'http://127.0.0.1:7654',
      },
    ]

    const putPayloads: Array<{ id: string; body: Record<string, unknown> }> = []
    const deletedIds: string[] = []

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url === '/api/proxy/config/targets' && method === 'GET') {
        return new Response(JSON.stringify({ targets: store }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('/api/proxy/config/targets/') && method === 'PUT') {
        const id = decodeURIComponent(url.slice('/api/proxy/config/targets/'.length))
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        putPayloads.push({ id, body })
        const next: WebProxyConfigTarget = {
          id,
          label: String(body.label),
          kind: (body.kind as 'dsh' | 'generic') ?? 'generic',
          ...(typeof body.targetUrl === 'string' ? { targetUrl: body.targetUrl } : {}),
          ...(body.deviceEndpoint !== undefined
            ? { deviceEndpoint: body.deviceEndpoint as NonNullable<WebProxyConfigTarget['deviceEndpoint']> }
            : {}),
          ...(typeof body.group === 'string' ? { group: body.group } : {}),
          ...(typeof body.icon === 'string' ? { icon: body.icon } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...(typeof body.directUrl === 'string' ? { directUrl: body.directUrl } : {}),
          ...(body.queryAuth !== undefined
            ? { queryAuth: body.queryAuth as NonNullable<WebProxyConfigTarget['queryAuth']> }
            : {}),
          healthPath: typeof body.healthPath === 'string' ? body.healthPath : '/',
          order: typeof body.order === 'number' ? body.order : 0,
          embedMode: body.embedMode === 'external-only' ? 'external-only' : 'iframe',
          allowUpstreamAuthorization: Boolean(body.allowUpstreamAuthorization),
          source: 'cluster',
          resolved: true,
          resolvedTargetUrl:
            typeof body.targetUrl === 'string' ? body.targetUrl : 'http://100.64.0.10:9090/ui',
        }
        store = [...store.filter(t => t.id !== id), next]
        return new Response(JSON.stringify({ target: next }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('/api/proxy/config/targets/') && method === 'DELETE') {
        const id = decodeURIComponent(url.slice('/api/proxy/config/targets/'.length))
        deletedIds.push(id)
        store = store.filter(t => t.id !== id)
        return new Response(JSON.stringify({ ok: true, id }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('/api/proxy/targets/') && url.endsWith('/health') && method === 'GET') {
        const id = decodeURIComponent(url.slice('/api/proxy/targets/'.length, -'/health'.length))
        return new Response(
          JSON.stringify({
            id,
            online: true,
            statusCode: id === 'magpie-svc' ? 401 : 200,
            authRequired: id === 'magpie-svc',
            latencyMs: 14,
            checkedAt: '2026-12-31T08:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    const onTargetsChanged = vi.fn()
    render(
      <ProxyTargetManagerModal
        open
        devices={DEVICES}
        onClose={vi.fn()}
        onTargetsChanged={onTargetsChanged}
      />,
    )

    // Web 同源提示与本机覆写只读标示
    expect(await screen.findByTestId('proxy-manager-same-origin-notice')).toHaveTextContent('Web 端内嵌页与主站同源')
    expect(await screen.findByTestId('proxy-manager-local-badge-local-dsh')).toHaveTextContent('本机覆写')
    expect(screen.getByTestId('proxy-manager-local-readonly-notice')).toBeInTheDocument()
    expect(screen.getByTestId('proxy-form-label')).toBeDisabled()
    expect(screen.queryByTestId('proxy-form-save-btn')).toBeNull()
    expect(screen.queryByTestId('proxy-form-delete-btn')).toBeNull()

    // 新增集群服务：集群设备动态绑定 + queryAuth(?k=) + allowUpstreamAuthorization + 保存并测活
    fireEvent.click(screen.getByTestId('proxy-manager-add-btn'))
    fireEvent.change(screen.getByTestId('proxy-form-id'), { target: { value: 'magpie-svc' } })
    fireEvent.change(screen.getByTestId('proxy-form-label'), { target: { value: 'Magpie 监控' } })
    fireEvent.change(screen.getByTestId('proxy-form-group'), { target: { value: '监控' } })
    fireEvent.change(screen.getByTestId('proxy-form-device-id'), { target: { value: 'dev-alpha' } })
    fireEvent.change(screen.getByTestId('proxy-form-device-port'), { target: { value: '9090' } })
    fireEvent.change(screen.getByTestId('proxy-form-device-basepath'), { target: { value: '/ui' } })
    fireEvent.click(screen.getByTestId('proxy-form-allow-auth-header'))
    fireEvent.click(screen.getByTestId('proxy-form-query-auth-enabled'))
    fireEvent.change(screen.getByTestId('proxy-form-query-auth-param'), { target: { value: 'k' } })
    fireEvent.change(screen.getByTestId('proxy-form-query-auth-label'), { target: { value: '访问密钥' } })

    fireEvent.click(screen.getByTestId('proxy-form-save-probe-btn'))

    await waitFor(() => {
      expect(putPayloads).toHaveLength(1)
      expect(screen.getByTestId('proxy-form-probe-result')).toHaveTextContent('在线但需授权（HTTP 401 · 14ms）')
    })
    expect(putPayloads[0]?.body).toMatchObject({
      id: 'magpie-svc',
      label: 'Magpie 监控',
      group: '监控',
      allowUpstreamAuthorization: true,
      deviceEndpoint: {
        deviceId: 'dev-alpha',
        protocol: 'http',
        port: 9090,
        basePath: '/ui',
        preferLoopback: true,
      },
      queryAuth: { param: 'k', label: '访问密钥' },
    })
    expect(onTargetsChanged).toHaveBeenCalledWith('magpie-svc')

    // 切换为私网 URL 模式：拦截公网 URL（SSRF 防护），合法私网 URL + external-only 保存成功
    fireEvent.click(screen.getByTestId('proxy-form-address-mode-url'))
    fireEvent.change(screen.getByTestId('proxy-form-target-url'), { target: { value: 'https://example.com' } })
    fireEvent.click(screen.getByTestId('proxy-form-save-btn'))
    expect(await screen.findByTestId('proxy-form-error')).toHaveTextContent('私网 URL 仅允许')

    fireEvent.change(screen.getByTestId('proxy-form-target-url'), { target: { value: 'http://100.64.0.10:8888' } })
    fireEvent.change(screen.getByTestId('proxy-form-embed-mode'), { target: { value: 'external-only' } })
    fireEvent.change(screen.getByTestId('proxy-form-direct-url'), { target: { value: 'http://100.64.0.10:8888/' } })
    fireEvent.click(screen.getByTestId('proxy-form-save-btn'))

    await waitFor(() => expect(putPayloads).toHaveLength(2))
    expect(putPayloads[1]?.body).toMatchObject({
      targetUrl: 'http://100.64.0.10:8888',
      embedMode: 'external-only',
      directUrl: 'http://100.64.0.10:8888/',
    })

    // 删除确认流
    fireEvent.click(screen.getByTestId('proxy-form-delete-btn'))
    expect(await screen.findByTestId('proxy-form-delete-confirm')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('proxy-form-delete-confirm-btn'))
    await waitFor(() => {
      expect(deletedIds).toEqual(['magpie-svc'])
    })
  })
})
