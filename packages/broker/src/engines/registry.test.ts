import { ENGINE_LOCK } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { createEngineRegistry, hexSha512ToSri } from './registry.js'

const VALID_HEX_SHA512 = 'a'.repeat(128)
const VALID_SRI = hexSha512ToSri(VALID_HEX_SHA512)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('createEngineRegistry', () => {
  it('converts 128-char hex sha512 to SRI and rejects malformed digests', () => {
    expect(VALID_SRI.startsWith('sha512-')).toBe(true)
    expect(Buffer.from(VALID_SRI.slice('sha512-'.length), 'base64').byteLength).toBe(64)
    expect(() => hexSha512ToSri('not-hex')).toThrow()
  })

  it('checks latest versions from npm registry and Antigravity manifest', async () => {
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      if (url.includes('/manifests/')) {
        return jsonResponse({
          version: 'v1.6.2',
          url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/releases/1.6.2/a.tgz',
          sha512: VALID_HEX_SHA512,
        })
      }
      if (url.includes('claude')) {
        return jsonResponse({ 'dist-tags': { latest: '2.2.0' } })
      }
      if (url.includes('codex')) {
        return new Response('upstream error', { status: 502 })
      }
      return jsonResponse({ 'dist-tags': { latest: '1.9.0' } })
    }

    const registry = createEngineRegistry({
      fetchImpl,
      clock: () => Date.parse('2026-12-04T08:00:00.000Z'),
    })
    const res = await registry.checkLatestVersions()
    expect(res.checkedAt).toBe('2026-12-04T08:00:00.000Z')
    const byEngine = new Map(res.engines.map(item => [item.engine, item]))
    expect(byEngine.get('agy')?.latestVersion).toBe('1.6.2')
    expect(byEngine.get('claude')?.latestVersion).toBe('2.2.0')
    expect(byEngine.get('codex')?.error).toContain('HTTP 502')
    expect(byEngine.get('opencode')?.latestVersion).toBe('1.9.0')
  })

  it('resolves three-platform manifest lock entries for agy and falls back to builtin lock when requested', async () => {
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      return jsonResponse({
        version: '1.6.2',
        url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/releases/1.6.2/${encodeURIComponent(url.split('/').pop() ?? 'a')}.tgz`,
        sha512: VALID_HEX_SHA512,
      })
    }
    const registry = createEngineRegistry({ fetchImpl })

    const resolved = await registry.resolveEngineVersionTarget('agy', 'v1.6.2')
    expect(resolved.version).toBe('1.6.2')
    expect(resolved.entries['linux-x64']?.integrity).toBe(VALID_SRI)
    expect(resolved.entries['darwin-arm64']?.integrity).toBe(VALID_SRI)
    expect(resolved.entries['darwin-x64']?.integrity).toBe(VALID_SRI)
    expect(resolved.entries['win32-x64']?.integrity).toBe(VALID_SRI)
    expect(resolved.entries['win32-x64']?.bin).toBe('antigravity.exe')

    // Requesting builtin locked version succeeds via builtin fallback even when upstream moved on
    const builtinVer = ENGINE_LOCK.agy['linux-x64'].version
    const fallback = await registry.resolveEngineVersionTarget('agy', builtinVer)
    expect(fallback.entries['linux-x64']).toEqual(ENGINE_LOCK.agy['linux-x64'])
    expect(fallback.entries['win32-x64']).toEqual(ENGINE_LOCK.agy['win32-x64'])

    // Unknown older non-builtin version is rejected with clear message
    await expect(registry.resolveEngineVersionTarget('agy', '1.0.0')).rejects.toThrow('1.6.2')
  })
})
