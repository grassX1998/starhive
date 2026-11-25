import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'

import { BROKER_FEATURES, FEATURE_HEADER, formatFeatureHeader } from '@starhive/protocol'
import { WebSocket } from 'ws'
import { describe, expect, it } from 'vitest'

import { createGateway } from './index.js'
import {
  ADMIN_TOKEN,
  api,
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  loginCookie,
  startGateway,
} from './test-utils.js'
import { initTls } from './tls.js'
import { silentLogger } from './types.js'

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('gateway transport security, compression & keepalive', () => {
  it('serves static assets with Brotli/Gzip, sidecar priority, ETag 304 and skips binary formats', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-static-'))
    mkdirSync(join(webDir, 'assets'), { recursive: true })
    const bigJs = `export const payload = ${JSON.stringify('starhive-compressed-chunk-'.repeat(120))};\n`
    const precompressedText = '/* sidecar marker */\n' + bigJs
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><div id="root"></div>'.repeat(80))
    writeFileSync(join(webDir, 'assets', 'app-123.js'), bigJs)
    writeFileSync(join(webDir, 'assets', 'pre-123.js'), bigJs)
    writeFileSync(join(webDir, 'assets', 'pre-123.js.br'), brotliCompressSync(Buffer.from(precompressedText)))
    writeFileSync(join(webDir, 'assets', 'pre-123.js.gz'), gzipSync(Buffer.from(precompressedText)))
    writeFileSync(join(webDir, 'assets', 'font.woff2'), Buffer.alloc(4096, 0x77))

    const test = await startGateway({ webDir })
    try {
      // 1) 动态 Brotli 压缩 + 不可变缓存 + ETag + 304
      const jsBr = await rawGet(`${test.gateway.url}/assets/app-123.js`, {
        'accept-encoding': 'gzip, br',
      })
      expect(jsBr.status).toBe(200)
      expect(jsBr.headers['content-encoding']).toBe('br')
      expect(jsBr.headers['cache-control']).toBe('public, max-age=31536000, immutable')
      expect(jsBr.headers['vary']).toBe('Accept-Encoding')
      expect(jsBr.headers['x-content-type-options']).toBe('nosniff')
      expect(typeof jsBr.headers['etag']).toBe('string')
      expect(brotliDecompressSync(jsBr.body).toString('utf8')).toBe(bigJs)

      const js304 = await rawGet(`${test.gateway.url}/assets/app-123.js`, {
        'accept-encoding': 'br',
        'if-none-match': String(jsBr.headers['etag']),
      })
      expect(js304.status).toBe(304)
      expect(js304.body.byteLength).toBe(0)

      // 2) 动态 Gzip fallback
      const jsGz = await rawGet(`${test.gateway.url}/assets/app-123.js`, {
        'accept-encoding': 'gzip;q=0.9, br;q=0.2',
      })
      expect(jsGz.status).toBe(200)
      expect(jsGz.headers['content-encoding']).toBe('gzip')
      expect(gunzipSync(jsGz.body).toString('utf8')).toBe(bigJs)

      // 3) 优先读取构建期生成的 .br/.gz sidecar 文件（零运行时压缩消耗）
      const sidecarBr = await rawGet(`${test.gateway.url}/assets/pre-123.js`, {
        'accept-encoding': 'br',
      })
      expect(sidecarBr.status).toBe(200)
      expect(sidecarBr.headers['content-encoding']).toBe('br')
      expect(brotliDecompressSync(sidecarBr.body).toString('utf8')).toBe(precompressedText)

      const sidecarGz = await rawGet(`${test.gateway.url}/assets/pre-123.js`, {
        'accept-encoding': 'gzip',
      })
      expect(sidecarGz.status).toBe(200)
      expect(sidecarGz.headers['content-encoding']).toBe('gzip')
      expect(gunzipSync(sidecarGz.body).toString('utf8')).toBe(precompressedText)

      // 4) 已压缩格式 .woff2 跳过二次压缩
      const font = await rawGet(`${test.gateway.url}/assets/font.woff2`, {
        'accept-encoding': 'br, gzip',
      })
      expect(font.status).toBe(200)
      expect(font.headers['content-type']).toBe('font/woff2')
      expect(font.headers['content-encoding']).toBeUndefined()

      // 5) SPA fallback 返回 text/html 而非 octet-stream
      const spa = await rawGet(`${test.gateway.url}/workspace/demo`, {
        'accept-encoding': 'br',
      })
      expect(spa.status).toBe(200)
      expect(spa.headers['content-type']).toBe('text/html; charset=utf-8')
      expect(spa.headers['content-encoding']).toBe('br')
    } finally {
      await test.cleanup()
      rmSync(webDir, { recursive: true, force: true })
    }
  })

  it('produces distinct content-based ETags for same-size epoch-mtime index.html across releases', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-etag-'))
    const indexPath = join(webDir, 'index.html')
    const v1 = '<!doctype html><script type="module" src="/assets/index-AAAAAAAA.js"></script>'
    const v2 = '<!doctype html><script type="module" src="/assets/index-BBBBBBBB.js"></script>'
    expect(Buffer.byteLength(v1)).toBe(Buffer.byteLength(v2))
    writeFileSync(indexPath, v1)
    utimesSync(indexPath, 0, 0)

    const test = await startGateway({ webDir })
    try {
      const first = await rawGet(`${test.gateway.url}/`)
      expect(first.status).toBe(200)
      const etag1 = String(first.headers['etag'] ?? '')
      expect(etag1.length).toBeGreaterThan(2)

      // 相同内容返回 304
      const notModified = await rawGet(`${test.gateway.url}/`, { 'if-none-match': etag1 })
      expect(notModified.status).toBe(304)

      // 模拟发布包替换：内容变化但字节长度相同、mtime 仍归零为 epoch 0
      writeFileSync(indexPath, v2)
      utimesSync(indexPath, 0, 0)

      const second = await rawGet(`${test.gateway.url}/`, { 'if-none-match': etag1 })
      expect(second.status).toBe(200)
      expect(second.headers['etag']).not.toBe(etag1)
      expect(second.body.toString('utf8')).toBe(v2)
    } finally {
      await test.cleanup()
      rmSync(webDir, { recursive: true, force: true })
    }
  })

  it('compresses large REST JSON responses while keeping /api/login uncompressed (BREACH guard)', async () => {
    const test = await startGateway()
    try {
      const loginRaw = await new Promise<{ headers: Record<string, string | string[] | undefined>; status: number }>(
        (resolve, reject) => {
          const parsed = new URL(`${test.gateway.url}/api/login`)
          const body = JSON.stringify({ token: ADMIN_TOKEN })
          const req = httpRequest(
            {
              hostname: parsed.hostname,
              port: parsed.port,
              path: parsed.pathname,
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
                origin: test.gateway.url,
                'accept-encoding': 'br, gzip',
              },
            },
            res => {
              res.resume()
              res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }))
            },
          )
          req.on('error', reject)
          req.write(body)
          req.end()
        },
      )
      expect(loginRaw.status).toBe(200)
      expect(loginRaw.headers['content-encoding']).toBeUndefined()

      const cookie = await loginCookie(test.gateway)
      // 创建较大 payload 响应，测试 /api/devices JSON 超过 1 KiB 时的 Brotli 压缩。
      const cred = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, cred, [...BROKER_FEATURES])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs', 'git', 'chat'] })
        // 通过多个 join 后的设备或 projects 让 /api/devices JSON > 1 KiB
        for (let i = 0; i < 6; i += 1) {
          await enrollDevice(test.gateway, cookie, {
            hostname: `host-${i}-${'x'.repeat(80)}`,
          })
        }
        const devsRes = await rawGet(`${test.gateway.url}/api/devices`, {
          cookie,
          'accept-encoding': 'br, gzip',
          [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES),
        })
        expect(devsRes.status).toBe(200)
        expect(devsRes.headers['content-encoding']).toBe('br')
        const decoded = JSON.parse(brotliDecompressSync(devsRes.body).toString('utf8')) as {
          devices: unknown[]
        }
        expect(decoded.devices.length).toBeGreaterThanOrEqual(7)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('negotiates WS perMessageDeflate on /ws/ui and /ws/broker and transfers compressed frames', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)

      const brokerWs = await new Promise<WebSocket & { _negotiatedExt?: string }>((resolve, reject) => {
        const ws = new WebSocket(`${test.gateway.url.replace(/^http/, 'ws')}/ws/broker`, {
          perMessageDeflate: true,
          headers: {
            Authorization: `Bearer ${credentials.deviceId}.${credentials.deviceSecret}`,
            [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES),
          },
        }) as WebSocket & { _negotiatedExt?: string }
        ws.on('upgrade', res => {
          ws._negotiatedExt = String(res.headers['sec-websocket-extensions'] ?? '')
        })
        ws.once('open', () => resolve(ws))
        ws.once('error', reject)
      })

      const uiWs = await new Promise<WebSocket & { _negotiatedExt?: string }>((resolve, reject) => {
        const features = encodeURIComponent(formatFeatureHeader(BROKER_FEATURES))
        const ws = new WebSocket(`${test.gateway.url.replace(/^http/, 'ws')}/ws/ui?features=${features}`, {
          perMessageDeflate: true,
          headers: { cookie, origin: test.gateway.url },
        }) as WebSocket & { _negotiatedExt?: string }
        ws.on('upgrade', res => {
          ws._negotiatedExt = String(res.headers['sec-websocket-extensions'] ?? '')
        })
        ws.once('open', () => resolve(ws))
        ws.once('error', reject)
      })

      try {
        expect(brokerWs._negotiatedExt).toContain('permessage-deflate')
        expect(uiWs._negotiatedExt).toContain('permessage-deflate')

        // 通过压缩隧道完成一次真实 RPC 往返
        uiWs.send(JSON.stringify({ t: 'req', id: 'sub-deflate', op: 'devices.subscribe', body: {} }))
        const resFrame = await new Promise<any>(resolve => {
          uiWs.on('message', data => {
            const msg = JSON.parse(data.toString())
            if (msg.id === 'sub-deflate') resolve(msg)
          })
        })
        expect(resFrame.ok).toBe(true)
      } finally {
        brokerWs.close()
        uiWs.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('enforces TLS >= TLSv1.2 when TLS is enabled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-gw-tls-min-'))
    const caDir = mkdtempSync(join(tmpdir(), 'starhive-gw-ca-min-'))
    initTls({ root, caDir, sans: ['127.0.0.1'] })
    const gateway = await createGateway({
      root,
      host: '127.0.0.1',
      port: 0,
      adminToken: ADMIN_TOKEN,
      logger: silentLogger,
      tlsCheckIntervalMs: 0,
    })
    try {
      const parsed = new URL(gateway.url)
      const port = Number(parsed.port)
      const version = await new Promise<string | null>((resolve, reject) => {
        const sock = tlsConnect(
          { host: '127.0.0.1', port, rejectUnauthorized: false },
          () => {
            const v = sock.getProtocol()
            sock.end()
            resolve(v)
          },
        )
        sock.on('error', reject)
      })
      expect(['TLSv1.2', 'TLSv1.3']).toContain(version)

      await expect(
        new Promise<void>((resolve, reject) => {
          const sock = tlsConnect(
            {
              host: '127.0.0.1',
              port,
              rejectUnauthorized: false,
              minVersion: 'TLSv1',
              maxVersion: 'TLSv1.1',
            },
            () => {
              sock.end()
              resolve()
            },
          )
          sock.on('error', reject)
        }),
      ).rejects.toThrow()
    } finally {
      await gateway.close()
      rmSync(root, { recursive: true, force: true })
      rmSync(caDir, { recursive: true, force: true })
    }
  })

  it('terminates unresponsive /ws/ui clients via server ping/pong keepalive', async () => {
    const test = await startGateway({ timeouts: { uiPingIntervalMs: 40 } })
    try {
      const cookie = await loginCookie(test.gateway)
      // 测试端抑制自动 pong，验证服务端在 2 个心跳周期内主动清理死连接。
      const ui = await connectUi(test.gateway, cookie)
      const originalPong = ui.ws.pong.bind(ui.ws)
      ui.ws.pong = (() => undefined) as typeof ui.ws.pong
      try {
        const closeCode = await ui.waitClose(1500)
        expect(closeCode).toBe(1006)
      } finally {
        ui.ws.pong = originalPong
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
