import { createHash } from 'node:crypto'

import { ENGINE_LOCK } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { createEngineRegistry, hexSha512ToSri } from './engineRegistry.js'

const SHA512 = `sha512-${createHash('sha512').update('fixture').digest('base64')}`
const AGY_HEX = createHash('sha512').update('agy-fixture').digest('hex')
const AGY_SRI = hexSha512ToSri(AGY_HEX)

describe('engineRegistry（四引擎官方源检查与锁表解析）', () => {
  it('检查 npm 与 Antigravity 官方 manifest 最新版并解析三平台 lock 条目', async () => {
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
      if (url.includes('/manifests/linux_amd64.json')) {
        return new Response(
          JSON.stringify({
            version: '1.6.0',
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-1/linux-x64/cli_linux_x64.tar.gz',
            sha512: AGY_HEX,
          }),
          { status: 200 },
        )
      }
      if (url.includes('/manifests/darwin_arm64.json')) {
        return new Response(
          JSON.stringify({
            version: '1.6.0',
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-1/darwin-arm/cli_mac_arm64.tar.gz',
            sha512: AGY_HEX,
          }),
          { status: 200 },
        )
      }
      if (url.includes('/manifests/darwin_amd64.json')) {
        return new Response(
          JSON.stringify({
            version: '1.6.0',
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-1/darwin-x64/cli_mac_x64.tar.gz',
            sha512: AGY_HEX,
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const registry = createEngineRegistry({
      fetchImpl: fetchMock,
      clock: () => Date.parse('2026-11-27T12:00:00.000Z'),
    })

    const checked = await registry.checkLatestVersions()
    expect(checked.checkedAt).toBe('2026-11-27T12:00:00.000Z')
    expect(checked.engines.find(e => e.engine === 'claude')?.latestVersion).toBe('2.1.400')
    expect(checked.engines.find(e => e.engine === 'codex')?.latestVersion).toBe('0.175.0')
    expect(checked.engines.find(e => e.engine === 'opencode')?.error).toContain('503')
    expect(checked.engines.find(e => e.engine === 'agy')?.latestVersion).toBe('1.6.0')

    const claudeTarget = await registry.resolveEngineVersionTarget('claude', '2.1.400')
    expect(claudeTarget.version).toBe('2.1.400')
    expect(claudeTarget.entries['linux-x64']?.bin).toBe('package/claude')
    expect(claudeTarget.entries['darwin-arm64']?.bin).toBe('package/claude')

    const codexTarget = await registry.resolveEngineVersionTarget('codex', '0.175.0')
    expect(codexTarget.entries['linux-x64']?.bin).toBe('package/vendor/x86_64-unknown-linux-musl/bin/codex')
    expect(codexTarget.entries['darwin-arm64']?.bin).toBe('package/vendor/aarch64-apple-darwin/bin/codex')

    const agyTarget = await registry.resolveEngineVersionTarget('agy', '1.6.0')
    expect(agyTarget.version).toBe('1.6.0')
    expect(agyTarget.entries['linux-x64']).toMatchObject({
      version: '1.6.0',
      bin: 'antigravity',
      integrity: AGY_SRI,
    })
    expect(agyTarget.entries['darwin-arm64']?.bin).toBe('antigravity')
    expect(agyTarget.entries['darwin-x64']?.bin).toBe('antigravity')

    // 指定内置锁定版本时允许平滑回落
    const agyBuiltin = await registry.resolveEngineVersionTarget(
      'agy',
      ENGINE_LOCK.agy['linux-x64'].version,
    )
    expect(agyBuiltin.entries['linux-x64']).toEqual(ENGINE_LOCK.agy['linux-x64'])

    // 指定不存在的历史版本给出明确提示
    await expect(registry.resolveEngineVersionTarget('agy', '1.0.0')).rejects.toThrow(/1\.6\.0/)
  })
})
