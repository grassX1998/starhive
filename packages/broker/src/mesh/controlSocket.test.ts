import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  controlEndpointFilePath,
  createRandomControlPipePath,
  LocalControlServer,
  readControlEndpointFile,
  sendControlCommand,
  verifyControlToken,
} from './controlSocket.js'

function sendRawLine(socketPath: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buf = ''
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', chunk => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx === -1) return
      socket.destroy()
      resolve(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>)
    })
    socket.once('error', reject)
  })
}

describe('LocalControlServer Named Pipe token authentication', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('derives random unpredictable Windows Named Pipe names per listen', () => {
    const a = createRandomControlPipePath('/tmp/starhive-win-a')
    const b = createRandomControlPipePath('/tmp/starhive-win-a')
    expect(a).toMatch(/^\\\\\.\\pipe\\starhive-control-[0-9a-f]{12}-[0-9a-f]{16}$/)
    expect(b).toMatch(/^\\\\\.\\pipe\\starhive-control-[0-9a-f]{12}-[0-9a-f]{16}$/)
    expect(a).not.toBe(b)
  })

  it('writes 0600 control.endpoint.json, rejects missing/wrong token with UNAUTHORIZED, accepts valid token, and cleans up on close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-ctrl-auth-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const handler = vi.fn(async (action: string) => ({ action, ok: true }))
    const server = new LocalControlServer({
      root,
      handler,
      requireTokenAuth: true,
    })
    await server.listen()
    cleanups.push(() => server.close())

    const endpointFile = controlEndpointFilePath(root)
    expect(existsSync(endpointFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(endpointFile).mode & 0o777).toBe(0o600)
    }

    const descriptor = readControlEndpointFile(root)
    expect(descriptor).not.toBeNull()
    expect(descriptor!.endpoint).toBe(server.path)
    expect(descriptor!.token).toMatch(/^[0-9a-f]{64}$/)
    expect(verifyControlToken(descriptor!.token, descriptor!.token)).toBe(true)
    expect(verifyControlToken('wrong', descriptor!.token)).toBe(false)
    expect(verifyControlToken(undefined, descriptor!.token)).toBe(false)

    // Missing token -> UNAUTHORIZED without invoking handler
    const resNoAuth = await sendRawLine(server.path, { id: '1', action: 'web.status' })
    expect(resNoAuth).toEqual({ id: '1', ok: false, error: 'UNAUTHORIZED' })
    expect(handler).not.toHaveBeenCalled()

    // Wrong token -> UNAUTHORIZED without invoking handler
    const resBadAuth = await sendRawLine(server.path, {
      id: '2',
      action: 'web.status',
      auth: '0'.repeat(64),
    })
    expect(resBadAuth).toEqual({ id: '2', ok: false, error: 'UNAUTHORIZED' })
    expect(handler).not.toHaveBeenCalled()

    // Client helper automatically loads control.endpoint.json and sends valid token
    const result = await sendControlCommand<{ action: string; ok: boolean }>(root, 'web.status')
    expect(result).toEqual({ action: 'web.status', ok: true })
    expect(handler).toHaveBeenCalledTimes(1)

    const rawFile = JSON.parse(readFileSync(endpointFile, 'utf8')) as { endpoint: string; token: string }
    expect(rawFile.token).toBe(descriptor!.token)

    await server.close()
    expect(existsSync(endpointFile)).toBe(false)
  })

  it('destroys active idle client sockets during close() instead of hanging shutdown', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-ctrl-close-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const server = new LocalControlServer({
      root,
      handler: async () => ({ ok: true }),
    })
    await server.listen()
    cleanups.push(() => server.close())

    const idleClient = connect(server.path)
    await new Promise<void>((resolve, reject) => {
      idleClient.once('connect', resolve)
      idleClient.once('error', reject)
    })
    cleanups.push(() => {
      if (!idleClient.destroyed) idleClient.destroy()
    })

    const startedAt = Date.now()
    await server.close()
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })
})
