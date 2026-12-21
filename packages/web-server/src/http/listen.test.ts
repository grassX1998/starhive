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

  it('reconcileHosts tracks unavailable hosts in pending, clears stale retries, and keeps at least one listener', async () => {
    const listener = new MultiHostListener({
      retryBaseMs: 60_000,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      onRequest: (_req, res) => {
        res.end('ok')
      },
      onUpgrade: (_req, socket) => {
        socket.destroy()
      },
    })
    try {
      const init = await listener.listen(['127.0.0.1'], 0)
      expect(init.bound).toEqual(['127.0.0.1'])

      const r1 = await listener.reconcileHosts(['127.0.0.1', '203.0.113.77'])
      expect(r1.bound).toEqual(['127.0.0.1'])
      expect(r1.pending).toEqual(['203.0.113.77'])

      // Removing the unavailable host cancels its pending retry timer
      const r2 = await listener.reconcileHosts(['127.0.0.1'])
      expect(r2.bound).toEqual(['127.0.0.1'])
      expect(r2.pending).toEqual([])

      // Never removes the last active listener when desired host fails to bind
      const r3 = await listener.reconcileHosts(['203.0.113.77'])
      expect(r3.bound).toEqual(['127.0.0.1'])
      expect(r3.removed).toEqual([])
    } finally {
      await listener.close()
    }
  })
})
