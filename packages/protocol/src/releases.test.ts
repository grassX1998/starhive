import { describe, expect, it } from 'vitest'

import {
  autoUpdateSetRequestSchema,
  githubReleasesResponseSchema,
  githubRepoSchema,
  releaseSourceConfigSchema,
  releaseSourceUpdateRequestSchema,
} from './releases.js'

describe('releases protocol schemas', () => {
  it('validates owner/repo and rejects invalid formats', () => {
    expect(githubRepoSchema.safeParse('grassX1998/starhive').success).toBe(true)
    expect(githubRepoSchema.safeParse('bad-repo').success).toBe(false)
    expect(githubRepoSchema.safeParse('a/b/c').success).toBe(false)
  })

  it('validates release source config and update request', () => {
    const config = releaseSourceConfigSchema.parse({
      enabled: true,
      repo: 'grassX1998/starhive',
      apiBaseUrl: 'https://api.github.com',
      pollIntervalMs: 900_000,
      includePrerelease: false,
      proxyUrl: 'http://100.64.0.2:10808',
      hasToken: false,
    })
    expect(config.repo).toBe('grassX1998/starhive')

    expect(
      releaseSourceUpdateRequestSchema.safeParse({
        proxyUrl: '',
        token: '',
        pollIntervalMs: 60_000,
      }).success,
    ).toBe(true)

    expect(
      releaseSourceUpdateRequestSchema.safeParse({
        proxyUrl: 'socks5://127.0.0.1:7891',
        apiBaseUrl: 'https://mirror.example.com/github',
      }).success,
    ).toBe(true)

    expect(
      releaseSourceUpdateRequestSchema.safeParse({
        proxyUrl: 'socks5h://user:pass@127.0.0.1:1080',
      }).success,
    ).toBe(true)

    expect(
      releaseSourceUpdateRequestSchema.safeParse({
        proxyUrl: 'ftp://127.0.0.1:21',
      }).success,
    ).toBe(false)

    expect(
      releaseSourceUpdateRequestSchema.safeParse({
        pollIntervalMs: 1000,
      }).success,
    ).toBe(false)
  })

  it('validates github releases response and auto-update set request', () => {
    const response = githubReleasesResponseSchema.parse({
      source: {
        enabled: true,
        repo: 'grassX1998/starhive',
        apiBaseUrl: 'https://api.github.com',
        pollIntervalMs: 900_000,
        includePrerelease: false,
        hasToken: true,
      },
      syncing: false,
      lastSyncedAt: '2026-11-25T07:00:00.000Z',
      releases: [
        {
          tagName: 'v0.2.0',
          version: '0.2.0',
          name: 'v0.2.0',
          body: '### 新特性\n- 支持 GitHub Release 自动推送',
          htmlUrl: 'https://github.com/grassX1998/starhive/releases/tag/v0.2.0',
          publishedAt: '2026-11-25T06:50:00.000Z',
          prerelease: false,
          assets: [
            {
              kind: 'gateway',
              platform: 'linux-x64',
              version: '0.2.0',
              sizeBytes: 1024,
              downloaded: true,
            },
          ],
        },
      ],
      autoUpdate: {
        gateway: true,
        devices: { 'dev-1': true, 'dev-2': false },
      },
    })
    expect(response.releases).toHaveLength(1)
    expect(autoUpdateSetRequestSchema.parse({ target: 'dev-1', enabled: true })).toEqual({
      target: 'dev-1',
      enabled: true,
    })
  })
})
