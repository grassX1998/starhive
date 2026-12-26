import { ENGINE_LOCK } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { createEngineRegistry, hexSha256ToSri, hexSha512ToSri, parseSha256Sums } from './registry.js'

const VALID_HEX_SHA512 = 'a'.repeat(128)
const VALID_SRI = hexSha512ToSri(VALID_HEX_SHA512)
const VALID_HEX_SHA256 = 'b'.repeat(64)
const VALID_SHA256_SRI = hexSha256ToSri(VALID_HEX_SHA256)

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

  it('tolerates lagging or failing single-platform manifests for agy', async () => {
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      if (url.endsWith('/windows_amd64.json')) {
        return new Response('delayed', { status: 503 })
      }
      if (url.endsWith('/darwin_amd64.json')) {
        return jsonResponse({
          version: '1.5.18',
          url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/releases/1.5.18/mac.tgz',
          sha512: VALID_HEX_SHA512,
        })
      }
      return jsonResponse({
        version: '1.6.5',
        url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/releases/1.6.5/${encodeURIComponent(url.split('/').pop() ?? 'a')}.tgz`,
        sha512: VALID_HEX_SHA512,
      })
    }
    const registry = createEngineRegistry({ fetchImpl })
    const resolved = await registry.resolveEngineVersionTarget('agy', '1.6.5')
    expect(resolved.version).toBe('1.6.5')
    expect(resolved.entries['linux-x64']?.version).toBe('1.6.5')
    expect(resolved.entries['darwin-arm64']?.version).toBe('1.6.5')
    expect(resolved.entries['darwin-x64']).toBeUndefined()
    expect(resolved.entries['win32-x64']).toBeUndefined()
  })

  it('resolves omo via channelUrl + fallback GitHub Releases API + SHA256SUMS', async () => {
    const sums = [
      `${VALID_HEX_SHA256}  omo-linux-x64`,
      `${VALID_HEX_SHA256} *./omo-darwin-arm64`,
      `${VALID_HEX_SHA256}  omo-darwin-x64`,
      `${VALID_HEX_SHA256}  omo-windows-x64.exe`,
    ].join('\n')
    const parsedSums = parseSha256Sums(sums)
    expect(parsedSums.get('omo-darwin-arm64')).toBe(VALID_SHA256_SRI)

    let channelFails = false
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      if (url === 'https://get.omo.dev/channels/latest') {
        if (channelFails) return new Response('rate limited', { status: 503 })
        return new Response('5.2.0\n', { status: 200 })
      }
      if (url.endsWith('/repos/code-yeongyu/oh-my-openagent/releases/latest')) {
        return jsonResponse({ tag_name: 'v5.2.1' })
      }
      if (url.endsWith('/releases/download/v5.2.0/SHA256SUMS')) {
        return new Response(sums, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }
    const registry = createEngineRegistry({ fetchImpl })

    const checkPrimary = await registry.checkLatestVersions()
    expect(checkPrimary.engines.find(e => e.engine === 'omo')?.latestVersion).toBe('5.2.0')

    channelFails = true
    const checkFallback = await registry.checkLatestVersions()
    expect(checkFallback.engines.find(e => e.engine === 'omo')?.latestVersion).toBe('5.2.1')

    const target = await registry.resolveEngineVersionTarget('omo', '5.2.0')
    expect(target.entries['linux-x64']?.integrity).toBe(VALID_SHA256_SRI)
    expect(target.entries['win32-x64']?.bin).toBe('omo.exe')
    expect(target.entries['darwin-arm64']?.tarballUrl).toContain('/releases/download/v5.2.0/omo-darwin-arm64')
  })

  it('resolves dsh npmPackage dist-tags (latest/next/alpha) and npm-package lock entries', async () => {
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      if (url.includes('@deepseek-ai%2Fdsh')) {
        return jsonResponse({
          'dist-tags': {
            latest: '0.3.0-rc.4',
            next: '0.3.0-rc.5',
            alpha: '0.4.0-alpha.1',
          },
          versions: {
            '0.4.0-alpha.1': {
              dist: {
                tarball: 'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.4.0-alpha.1.tgz',
                integrity: VALID_SRI,
                unpackedSize: 42_000_000,
              },
            },
          },
        })
      }
      return new Response('not found', { status: 404 })
    }
    const registry = createEngineRegistry({ fetchImpl })

    const checkLatest = await registry.checkLatestVersions()
    expect(checkLatest.engines.find(e => e.engine === 'dsh')?.latestVersion).toBe('0.3.0-rc.4')

    const checkAlpha = await registry.checkLatestVersions(undefined, { dsh: 'alpha' })
    expect(checkAlpha.engines.find(e => e.engine === 'dsh')?.latestVersion).toBe('0.4.0-alpha.1')

    const target = await registry.resolveEngineVersionTarget('dsh', '0.4.0-alpha.1')
    expect(target.entries['linux-x64']).toMatchObject({
      version: '0.4.0-alpha.1',
      bin: 'node_modules/.bin/dsh',
      installKind: 'npm-package',
      npmPackage: '@deepseek-ai/dsh',
    })
    expect(target.entries['win32-x64']?.bin).toBe('node_modules/.bin/dsh.cmd')
  })
})
