import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { HeadscaleClient, HeadscaleError } from './headscale.js'
import type { Logger } from './types.js'

interface Recorded {
  method: string
  path: string
  body: unknown
  authorization: string | undefined
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function startHeadscale(): Promise<{
  apiUrl: string
  apiKeyFile: string
  recorded: Recorded[]
}> {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-headscale-'))
  const apiKeyFile = join(dir, 'api-key')
  writeFileSync(apiKeyFile, 'super-secret-api-key\n', { mode: 0o600 })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

  const recorded: Recorded[] = []
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', chunk => (text += chunk.toString('utf8')))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const body = text === '' ? undefined : (JSON.parse(text) as unknown)
      const authHeader = req.headers.authorization
      recorded.push({
        method: req.method ?? '',
        path: `${url.pathname}${url.search}`,
        body,
        authorization: authHeader,
      })
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && url.pathname === '/api/v1/user') {
        res.end(JSON.stringify({ users: [{ id: '7', name: 'starhive' }] }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/preauthkey') {
        res.end(
          JSON.stringify({
            preAuthKey: {
              id: '42',
              key: 'tskey-auth-abc123',
              reusable: false,
              ephemeral: false,
              used: false,
              expiration: '2026-01-01T00:00:00Z',
              aclTags: ['tag:starhive-device'],
            },
          }),
        )
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/preauthkey/expire') {
        res.end('{}')
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/node') {
        res.end(
          JSON.stringify({
            nodes: [
              {
                id: '99',
                name: 'device-one',
                givenName: 'device-one',
                ipAddresses: ['100.64.0.5'],
                online: true,
                tags: ['tag:starhive-device', 'tag:role-gpu'],
                availableRoutes: ['192.168.50.0/24'],
                approvedRoutes: [],
                preAuthKey: { id: '42', key: 'tskey-auth-abc123' },
              },
            ],
          }),
        )
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/node/99/tags') {
        res.end('{}')
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/node/99/approve_routes') {
        res.end('{}')
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/policy') {
        res.end(JSON.stringify({ policy: '{"acls":[]}', updatedAt: '2026-11-27T05:00:00Z' }))
        return
      }
      if (req.method === 'PUT' && url.pathname === '/api/v1/policy') {
        const p = (body as { policy?: string } | undefined)?.policy ?? '{}'
        res.end(JSON.stringify({ policy: p, updatedAt: '2026-11-27T05:05:00Z' }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/policy/check') {
        const p = (body as { policy?: string } | undefined)?.policy ?? ''
        if (p.includes('tag:unknown')) {
          res.statusCode = 400
          res.end(JSON.stringify({ code: 3, message: 'parsing policy: src=tag not found: "tag:unknown"' }))
          return
        }
        res.end('{}')
        return
      }
      if (req.method === 'DELETE' && url.pathname === '/api/v1/node/99') {
        res.end('{}')
        return
      }
      res.statusCode = 500
      res.end(JSON.stringify({ message: 'unexpected' }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('headscale did not bind')
  return { apiUrl: `http://127.0.0.1:${address.port}`, apiKeyFile, recorded }
}

describe('headscale REST client', () => {
  it('resolves the user id, creates/expires keys and finds/deletes nodes', async () => {
    const { apiUrl, apiKeyFile, recorded } = await startHeadscale()
    const client = new HeadscaleClient({ apiUrl, apiKeyFile, user: 'starhive' })

    const key = await client.createPreAuthKey({
      expiration: '2026-01-01T00:00:00.000Z',
      aclTags: ['tag:starhive-device'],
    })
    expect(key).toMatchObject({ id: '42', key: 'tskey-auth-abc123' })

    const create = recorded.find(entry => entry.method === 'POST' && entry.path === '/api/v1/preauthkey')
    expect(create?.authorization).toBe('Bearer super-secret-api-key')
    expect(create?.body).toEqual({
      user: '7',
      reusable: false,
      ephemeral: false,
      expiration: '2026-01-01T00:00:00.000Z',
      aclTags: ['tag:starhive-device'],
    })

    await client.expirePreAuthKey('42')
    expect(recorded.at(-1)?.body).toEqual({ id: '42' })

    const node = await client.findNodeByPreAuthKey({ id: '42' })
    expect(node).toMatchObject({ id: '99', name: 'device-one', preAuthKeyId: '42' })

    await client.deleteNode('99')
    expect(recorded.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/v1/node/99' })

    // user 解析只发生一次。
    expect(recorded.filter(entry => entry.path.startsWith('/api/v1/user'))).toHaveLength(1)
  })

  it('does not put the API key into errors and supports numeric user ids', async () => {
    const { apiUrl, apiKeyFile, recorded } = await startHeadscale()
    const logs: string[] = []
    const logger: Logger = {
      info: message => logs.push(message),
      warn: message => logs.push(message),
      error: message => logs.push(message),
    }
    const client = new HeadscaleClient({
      apiUrl,
      apiKeyFile,
      user: '7',
      logger,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await fetch(input, init)
        if (String(input).endsWith('/api/v1/node')) {
          return new Response('{"error":"nope"}', { status: 401 })
        }
        return response
      }) as typeof fetch,
    })

    await expect(client.listNodes()).rejects.toBeInstanceOf(HeadscaleError)
    await expect(client.listNodes()).rejects.toThrow(/HTTP 401/)
    expect(logs.join('\n')).not.toContain('super-secret-api-key')
    expect(recorded.some(entry => entry.path.startsWith('/api/v1/user'))).toBe(false)
  })

  it('supports policy get/set/check and node tags/routes updates', async () => {
    const { apiUrl, apiKeyFile, recorded } = await startHeadscale()
    const client = new HeadscaleClient({ apiUrl, apiKeyFile, user: 'starhive' })

    const nodes = await client.listNodes()
    expect(nodes[0]).toMatchObject({
      id: '99',
      givenName: 'device-one',
      tags: ['tag:starhive-device', 'tag:role-gpu'],
      availableRoutes: ['192.168.50.0/24'],
      approvedRoutes: [],
    })

    const policy = await client.getPolicy()
    expect(policy).toEqual({ policy: '{"acls":[]}', updatedAt: '2026-11-27T05:00:00Z' })

    expect(await client.checkPolicy('{"acls":[]}')).toEqual({ ok: true })
    expect(await client.checkPolicy('{"acls":[{"src":["tag:unknown"]}]}')).toEqual({
      ok: false,
      message: 'parsing policy: src=tag not found: "tag:unknown"',
    })

    const saved = await client.setPolicy('{"acls":[]}')
    expect(saved.updatedAt).toBe('2026-11-27T05:05:00Z')

    await client.setNodeTags('99', ['tag:starhive-device', 'tag:role-dev'])
    expect(recorded.at(-1)).toMatchObject({
      method: 'POST',
      path: '/api/v1/node/99/tags',
      body: { tags: ['tag:starhive-device', 'tag:role-dev'] },
    })

    await client.approveNodeRoutes('99', ['192.168.50.0/24'])
    expect(recorded.at(-1)).toMatchObject({
      method: 'POST',
      path: '/api/v1/node/99/approve_routes',
      body: { routes: ['192.168.50.0/24'] },
    })
  })
})
