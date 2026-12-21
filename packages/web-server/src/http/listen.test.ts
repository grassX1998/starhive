import type { Server as HttpServer } from 'node:http'

import { describe, expect, it, vi } from 'vitest'

import { MultiHostListener } from './listen.js'

describe('MultiHostListener runtime error handling', () => {
  it('logs runtime server errors after listening instead of crashing with unhandled error event', async () => {
    const warn = vi.fn()
    const listener = new MultiHostListener({
      logger: { info: vi.fn(), warn, error: vi.fn() },
      onRequest: (_req, res) => {
        res.end('ok')
      },
      onUpgrade: (_req, socket) => {
        socket.destroy()
      },
    })
    try {
      const res = await listener.listen(['127.0.0.1'], 0)
      expect(res.bound).toEqual(['127.0.0.1'])
      const servers = (listener as unknown as { servers: Map<string, HttpServer> }).servers
      const server = servers.get('127.0.0.1')
      expect(server).toBeDefined()
      expect(() => server!.emit('error', new Error('simulated runtime socket error'))).not.toThrow()
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('simulated runtime socket error'),
      )
    } finally {
      await listener.close()
    }
  })
})
