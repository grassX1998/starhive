import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { createEngineRegistry } from './engineRegistry.js'

const SHA512 = `sha512-${createHash('sha512').update('fixture').digest('base64')}`

describe('engineRegistry', () => {
  it('检查 npm 最新版并解析三平台 lock 条目', async () => {
    const fetchMock = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('@anthropic-ai%2Fclaude-code-')) {
        const suffix = url.split('claude-code-')[1]!
        return new Response(
          JSON.stringify({
            'dist-tags': { latest: '2.1.400' },
            versions: {
              '2.1.400': {
                dist: {
                  tarball: `https://registry.npmjs.org/@anthropic-ai/claude-code-${suffix}/-/claude-code-${suffix}-2.1.400.tgz`,
                  integrity: SHA512,
                  unpackedSize: 123456,
                },
              },
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes('@opencode%2Fcli-')) {
        return new Response('upstream error', { status: 503 })
      }
      if (url.includes('@openai%2Fcodex')) {
        return new Response(
          JSON.stringify({
            'dist-tags': { latest: '0.175.0' },
            versions: {
              '0.175.0-linux-x64': {
                dist: {
                  tarball: 'https://registry.npmjs.org/@openai/codex/-/codex-0.175.0-linux-x64.tgz',
                  integrity: SHA512,
                  unpackedSize: 222222,
                },
              },
              '0.175.0-darwin-arm64': {
                dist: {
                  tarball: 'https://registry.npmjs.org/@openai/codex/-/codex-0.175.0-darwin-arm64.tgz',
                  integrity: SHA512,
                  unpackedSize: 222223,
                },
              },
              '0.175.0-darwin-x64': {
                dist: {
                  tarball: 'https://registry.npmjs.org/@openai/codex/-/codex-0.175.0-darwin-x64.tgz',
                  integrity: SHA512,
                  unpackedSize: 222224,
                },
              },
            },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const registry = createEngineRegistry({
      fetchImpl: fetchMock,
      clock: () => Date.parse('2026-11-23T12:00:00.000Z'),
    })

    const checked = await registry.checkLatestVersions()
    expect(checked.checkedAt).toBe('2026-11-23T12:00:00.000Z')
    expect(checked.engines.find(e => e.engine === 'claude')?.latestVersion).toBe('2.1.400')
    expect(checked.engines.find(e => e.engine === 'codex')?.latestVersion).toBe('0.175.0')
    expect(checked.engines.find(e => e.engine === 'opencode')?.error).toContain('503')

    const claudeTarget = await registry.resolveEngineVersionTarget('claude', '2.1.400')
    expect(claudeTarget.version).toBe('2.1.400')
    expect(claudeTarget.entries['linux-x64']?.bin).toBe('package/claude')
    expect(claudeTarget.entries['darwin-arm64']?.bin).toBe('package/claude')

    const codexTarget = await registry.resolveEngineVersionTarget('codex', '0.175.0')
    expect(codexTarget.entries['linux-x64']?.bin).toBe('package/vendor/x86_64-unknown-linux-musl/bin/codex')
    expect(codexTarget.entries['darwin-arm64']?.bin).toBe('package/vendor/aarch64-apple-darwin/bin/codex')
  })
})
