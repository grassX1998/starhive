import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { streamHostLlm } from './llmClient.js'

const servers: Array<http.Server | net.Server> = []

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
})

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as net.AddressInfo
  return { server, port: addr.port }
}

async function startMockSocks5Proxy(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = []
  const server = net.createServer(client => {
    let stage = 0
    client.on('data', chunk => {
      if (stage === 0) {
        // greeting: version=5, reply no-auth
        stage = 1
        client.write(Buffer.from([0x05, 0x00]))
        return
      }
      if (stage === 1) {
        stage = 2
        const atyp = chunk[3]
        let host = ''
        let portOffset = 0
        if (atyp === 0x01) {
          host = `${chunk[4]}.${chunk[5]}.${chunk[6]}.${chunk[7]}`
          portOffset = 8
        } else if (atyp === 0x03) {
          const len = chunk[4]!
          host = chunk.subarray(5, 5 + len).toString('utf8')
          portOffset = 5 + len
        }
        const port = chunk.readUInt16BE(portOffset)
        requests.push(`${host}:${port}`)
        const upstream = net.connect(port, host, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          const rest = chunk.subarray(portOffset + 2)
          if (rest.length > 0) upstream.write(rest)
          client.pipe(upstream)
          upstream.pipe(client)
        })
        upstream.on('error', () => client.destroy())
      }
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as net.AddressInfo
  return { port: addr.port, requests }
}

describe('Host Agent LLM 代理传输层（Batch 5 P1-12）', () => {
  it('proxyMode=proxy 时走 HTTP 代理流式返回 SSE，且 proxyMode=direct 时强制直连绕过环境代理', async () => {
    let directHits = 0
    const target = await startHttpServer((_req, res) => {
      directHits += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        'data: {"choices":[{"delta":{"content":"hello-via-transport"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )
    })

    let proxyAuthHeader = ''
    let proxyHits = 0
    const proxy = await startHttpServer((req, res) => {
      proxyHits += 1
      proxyAuthHeader = String(req.headers['proxy-authorization'] ?? '')
      const targetUrl = new URL(req.url ?? '')
      const upstream = http.request(
        {
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: { 'content-type': 'application/json' },
        },
        upRes => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
        },
      )
      req.pipe(upstream)
    })

    const viaProxyRoute: ResolvedHostLlmRoute = {
      providerId: 'p1',
      providerName: 'P1',
      model: 'gpt-4o',
      protocol: 'openai-chat',
      endpointUrl: `http://127.0.0.1:${target.port}/v1/chat/completions`,
      apiKey: 'sk-secret-key',
      proxyMode: 'proxy',
      proxyUrl: `http://alice:proxySecretPass@127.0.0.1:${proxy.port}`,
    }

    const res1 = await streamHostLlm(viaProxyRoute, {
      systemPrefix: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })
    expect(res1.text).toBe('hello-via-transport')
    expect(proxyHits).toBe(1)
    expect(proxyAuthHeader).toBe(`Basic ${Buffer.from('alice:proxySecretPass').toString('base64')}`)

    const directRoute: ResolvedHostLlmRoute = {
      ...viaProxyRoute,
      proxyMode: 'direct',
    }
    const res2 = await streamHostLlm(directRoute, {
      systemPrefix: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
    })
    expect(res2.text).toBe('hello-via-transport')
    expect(proxyHits).toBe(1)
    expect(directHits).toBe(2)
  })

  it('proxyMode=proxy 支持 SOCKS5 隧道、拒绝 3xx 重定向，且错误消息脱敏代理密码', async () => {
    const target = await startHttpServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://evil.invalid/' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"socks-ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      )
    })

    const socks = await startMockSocks5Proxy()
    const socksRoute: ResolvedHostLlmRoute = {
      providerId: 'p2',
      providerName: 'P2',
      model: 'claude-sonnet',
      protocol: 'anthropic-messages',
      endpointUrl: `http://127.0.0.1:${target.port}/v1/messages`,
      apiKey: 'sk-ant-secret',
      proxyMode: 'proxy',
      proxyUrl: `socks5://127.0.0.1:${socks.port}`,
    }

    const res = await streamHostLlm(socksRoute, {
      systemPrefix: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })
    expect(res.text).toBe('socks-ok')
    expect(socks.requests).toContain(`127.0.0.1:${target.port}`)

    // 3xx redirect must fail closed
    await expect(
      streamHostLlm(
        { ...socksRoute, endpointUrl: `http://127.0.0.1:${target.port}/redirect` },
        { systemPrefix: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      ),
    ).rejects.toThrow(/redirect/i)

    // Unsupported proxy protocol error must redact credentials
    await expect(
      streamHostLlm(
        {
          ...socksRoute,
          proxyUrl: 'ftp://secretUser:topSecretPass@proxy.example.com:21',
        },
        { systemPrefix: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      ),
    ).rejects.toSatisfy((err: Error) => !err.message.includes('topSecretPass') && !err.message.includes('secretUser'))
  })

  it('forceFreshConnection 打破 Keep-Alive 连接复用、透传 x-client-request-id 且严格白名单脱敏诊断响应头', async () => {
    const seenRequests: Array<{
      clientRequestId?: string
      connection?: string
      remotePort?: number
    }> = []
    const apiSecret = 'sk-test-mock-diag-secret-999'
    const longChannelVal = `chan-${'x'.repeat(200)}`

    const target = await startHttpServer((req, res) => {
      seenRequests.push({
        ...(typeof req.headers['x-client-request-id'] === 'string'
          ? { clientRequestId: req.headers['x-client-request-id'] }
          : {}),
        ...(typeof req.headers.connection === 'string'
          ? { connection: req.headers.connection.toLowerCase() }
          : {}),
        ...(req.socket.remotePort !== undefined ? { remotePort: req.socket.remotePort } : {}),
      })
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-request-id': `req-upstream-${apiSecret}`,
        'anthropic-request-id': 'ant-req-42',
        'x-upstream-channel': longChannelVal,
        'x-gateway-route': 'pool-b',
        'cf-ray': '8f123456-SJC',
        via: '1.1 magpie',
        // 敏感头及含敏感关键词的前缀头绝不可透出
        authorization: 'Bearer ultra-secret',
        'x-api-key': apiSecret,
        'set-cookie': 'sid=secret-cookie; HttpOnly',
        'proxy-authorization': 'Basic dXNlcjpwYXNz',
        'x-upstream-token': 'leak-token',
        'x-provider-api-key': 'leak-key',
      })
      res.end(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_9","model":"claude-real-model","usage":{"input_tokens":10}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      )
    })

    const route: ResolvedHostLlmRoute = {
      providerId: 'magpie',
      providerName: 'magpie',
      model: 'group/main',
      protocol: 'anthropic-messages',
      endpointUrl: `http://127.0.0.1:${target.port}/v1/messages`,
      apiKey: apiSecret,
      proxyMode: 'direct',
    }

    const res1 = await streamHostLlm(route, {
      systemPrefix: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      clientRequestId: 'sh_req_001',
    })
    const res2 = await streamHostLlm(route, {
      systemPrefix: 'sys',
      messages: [{ role: 'user', content: 'hi again' }],
      tools: [],
      clientRequestId: 'sh_req_002',
      forceFreshConnection: true,
    })

    expect(seenRequests).toHaveLength(2)
    expect(seenRequests[0]?.clientRequestId).toBe('sh_req_001')
    expect(seenRequests[1]?.clientRequestId).toBe('sh_req_002')
    expect(seenRequests[1]?.connection).toBe('close')
    expect(seenRequests[1]?.remotePort).not.toBe(seenRequests[0]?.remotePort)

    expect(res1.responseMeta?.clientRequestId).toBe('sh_req_001')
    expect(res1.responseMeta?.responseModel).toBe('claude-real-model')
    expect(res1.responseMeta?.responseId).toBe('msg_9')
    expect(res2.responseMeta?.clientRequestId).toBe('sh_req_002')

    const diagHeaders = res1.responseMeta?.diagnosticHeaders
    expect(diagHeaders).toBeDefined()
    expect(diagHeaders?.['x-request-id']).toBe('req-upstream-[redacted]')
    expect(diagHeaders?.['anthropic-request-id']).toBe('ant-req-42')
    expect(diagHeaders?.['x-gateway-route']).toBe('pool-b')
    expect(diagHeaders?.['cf-ray']).toBe('8f123456-SJC')
    expect(diagHeaders?.via).toBe('1.1 magpie')
    expect((diagHeaders?.['x-upstream-channel'] ?? '').length).toBeLessThanOrEqual(128)
    // 确认任何敏感头都未被采集
    for (const forbidden of [
      'authorization',
      'x-api-key',
      'set-cookie',
      'proxy-authorization',
      'x-upstream-token',
      'x-provider-api-key',
    ]) {
      expect(diagHeaders?.[forbidden]).toBeUndefined()
    }
    expect(JSON.stringify(diagHeaders)).not.toContain(apiSecret)
    expect(JSON.stringify(diagHeaders)).not.toContain('secret-cookie')
    expect(JSON.stringify(diagHeaders)).not.toContain('ultra-secret')
  })
})
