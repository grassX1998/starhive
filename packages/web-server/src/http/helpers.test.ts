import type { IncomingMessage } from 'node:http'
import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { WebHttpError, readJsonBody } from './helpers.js'

function makeFakeReq(headers: Record<string, string> = {}): IncomingMessage & PassThrough {
  const stream = new PassThrough() as unknown as IncomingMessage & PassThrough
  stream.headers = headers
  return stream
}

describe('readJsonBody (P2-4)', () => {
  it('parses valid JSON and returns undefined for empty body', async () => {
    const req1 = makeFakeReq()
    const p1 = readJsonBody(req1, 1024)
    req1.end(JSON.stringify({ ok: true }))
    await expect(p1).resolves.toEqual({ ok: true })

    const req2 = makeFakeReq()
    const p2 = readJsonBody(req2, 1024)
    req2.end()
    await expect(p2).resolves.toBeUndefined()
  })

  it('rejects immediately with 413 when Content-Length exceeds maxBytes without reading body', async () => {
    const req = makeFakeReq({ 'content-length': '2048' })
    await expect(readJsonBody(req, 128)).rejects.toMatchObject({
      status: 413,
      code: 'BAD_REQUEST',
    } satisfies Partial<WebHttpError>)
    expect(req.isPaused()).toBe(true)
  })

  it('rejects immediately with 413 when streamed chunks exceed maxBytes and pauses stream', async () => {
    const req = makeFakeReq()
    const promise = readJsonBody(req, 16)
    req.write('{"payload":"this exceeds sixteen bytes right away"}')
    // Must reject immediately without waiting for req.end()
    await expect(promise).rejects.toMatchObject({
      status: 413,
      code: 'BAD_REQUEST',
    } satisfies Partial<WebHttpError>)
    expect(req.isPaused()).toBe(true)
  })

  it('rejects cleanly when request closes or aborts before end (no hanging promise)', async () => {
    const reqClose = makeFakeReq()
    const pClose = readJsonBody(reqClose, 1024)
    reqClose.write('{"partial":')
    reqClose.destroy()
    await expect(pClose).rejects.toMatchObject({
      status: 400,
      code: 'BAD_REQUEST',
    } satisfies Partial<WebHttpError>)

    const reqAbort = makeFakeReq()
    const pAbort = readJsonBody(reqAbort, 1024)
    reqAbort.emit('aborted')
    await expect(pAbort).rejects.toMatchObject({
      status: 400,
      code: 'BAD_REQUEST',
    } satisfies Partial<WebHttpError>)
  })
})
