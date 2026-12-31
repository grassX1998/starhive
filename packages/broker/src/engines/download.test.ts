import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { downloadEngineTarball } from './download.js'

const closers: Array<() => Promise<void>> = []
const tempDirs: string[] = []

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!().catch(() => undefined)
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
})

async function startMockSocks5Proxy(): Promise<{ port: number; targets: string[] }> {
  const targets: string[] = []
  const sockets = new Set<Socket>()
  const server = net.createServer(client => {
    sockets.add(client)
    let stage: 'greeting' | 'req' | 'tunnel' = 'greeting'
    let buf: Buffer = Buffer.alloc(0)
    let upstream: Socket | null = null
    const onData = (chunk: Buffer): void => {
      if (stage === 'tunnel') return
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])
      while (true) {
        if (stage === 'greeting') {
          if (buf.byteLength < 2) return
          const n = buf[1] ?? 0
          if (buf.byteLength < 2 + n) return
          buf = buf.subarray(2 + n)
          stage = 'req'
          client.write(Buffer.from([0x05, 0x00]))
          continue
        }
        if (stage === 'req') {
          if (buf.byteLength < 5) return
          const atyp = buf[3]!
          let host = ''
          let portOffset = 0
          if (atyp === 0x01) {
            if (buf.byteLength < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            portOffset = 8
          } else if (atyp === 0x03) {
            const len = buf[4]!
            if (buf.byteLength < 5 + len + 2) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            portOffset = 5 + len
          } else {
            client.end(Buffer.from([0x05, 0x08, 0, 1, 0, 0, 0, 0, 0, 0]))
            return
          }
          const port = buf.readUInt16BE(portOffset)
          const rest = buf.subarray(portOffset + 2)
          buf = Buffer.alloc(0)
          stage = 'tunnel'
          targets.push(`${host}:${port}`)
          client.off('data', onData)
          upstream = net.connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (rest.byteLength > 0) upstream?.write(rest)
            client.pipe(upstream!)
            upstream!.pipe(client)
          })
          upstream.on('error', () => client.destroy())
          return
        }
      }
    }
    client.on('data', onData)
    client.on('close', () => {
      sockets.delete(client)
      upstream?.destroy()
    })
    client.on('error', () => upstream?.destroy())
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  closers.push(() => new Promise<void>(r => {
    for (const s of sockets) s.destroy()
    server.close(() => r())
  }))
  return { port, targets }
}

describe('engines/download SOCKS5(h) proxy & AbortSignal', () => {
  it('downloads and verifies integrity via SOCKS5(h) proxy, and aborts cleanly via AbortSignal', async () => {
    const payload = Buffer.from('engine-binary-payload-via-socks5h-1234567890', 'utf8')
    const digest = createHash('sha256').update(payload).digest()

    const srv = http.createServer((req, res) => {
      if (req.url === '/slow.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100000' })
        res.write('partial-bytes')
        return
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.byteLength),
      })
      res.end(payload)
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const srvPort = (srv.address() as AddressInfo).port
    closers.push(() => new Promise<void>(r => { srv.closeAllConnections?.(); srv.close(() => r()) }))

    const socks = await startMockSocks5Proxy()
    const dir = await mkdtemp(join(tmpdir(), 'starhive-engine-dl-'))
    tempDirs.push(dir)
    const destPath = join(dir, 'agy.bin')

    await downloadEngineTarball({
      engine: 'agy',
      entry: {
        version: '1.0.0',
        tarballUrl: `http://localhost:${srvPort}/agy.bin`,
        integrity: `sha256-${digest.toString('base64')}`,
        bin: 'agy',
        unpackedSize: payload.byteLength,
      },
      destPath,
      expectedIntegrity: { algorithm: 'sha256', digest },
      downloadTimeoutMs: 5_000,
      maxDownloadFactor: 4,
      allowTestUrls: true,
      proxyEnv: { ALL_PROXY: `socks5h://127.0.0.1:${socks.port}` },
      onProgress: () => undefined,
      createError: (_code, msg) => new Error(msg),
    })

    expect(await readFile(destPath)).toEqual(payload)
    expect(socks.targets).toContain(`localhost:${srvPort}`)

    // AbortSignal 立即中止在途下载并清理不完整目标文件
    const abortDest = join(dir, 'aborted.tgz')
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('engine-download-aborted')), 50)

    const started = Date.now()
    await expect(
      downloadEngineTarball({
        engine: 'codex',
        entry: {
          version: '1.0.0',
          tarballUrl: `http://localhost:${srvPort}/slow.tgz`,
          integrity: `sha256-${digest.toString('base64')}`,
          bin: 'codex',
          unpackedSize: 100_000,
        },
        destPath: abortDest,
        expectedIntegrity: { algorithm: 'sha256', digest },
        downloadTimeoutMs: 5_000,
        maxDownloadFactor: 4,
        allowTestUrls: true,
        proxyEnv: { ALL_PROXY: `socks5h://127.0.0.1:${socks.port}` },
        onProgress: () => undefined,
        createError: (_code, msg) => new Error(msg),
        signal: ac.signal,
      }),
    ).rejects.toThrow(/engine-download-aborted/)
    expect(Date.now() - started).toBeLessThan(1_000)
    await expect(stat(abortDest)).rejects.toThrow()
  })
})
