import { describe, expect, it } from 'vitest'

import { brokerUpdateBodySchema } from './brokerBodies.js'
import { brokerDirectUpdateBodySchema } from './mesh.js'
import {
  autoUpdateSetRequestSchema,
  githubReleasesResponseSchema,
  githubRepoSchema,
  releaseSourceConfigSchema,
  releaseSourceUpdateRequestSchema,
} from './releases.js'
import { createUpdateRequestSchema } from './rest/core.js'
import { compareSemverStrict, isStrictlyNewerSemver, parseSemverStrict } from './semver.js'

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

  it('parses and compares strict SemVer 2.0.0 with prerelease precedence and fail-closed invalid handling', () => {
    expect(parseSemverStrict('v1.2.3-beta.11+build.01')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ['beta', 11],
      build: ['build', '01'],
    })

    // SemVer 2.0.0 §11 预发布优先级链
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.2.0',
      '1.10.0',
    ]
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(compareSemverStrict(ordered[i]!, ordered[i + 1]!)).toBe(-1)
      expect(compareSemverStrict(ordered[i + 1]!, ordered[i]!)).toBe(1)
      expect(isStrictlyNewerSemver(ordered[i + 1]!, ordered[i]!)).toBe(true)
      expect(isStrictlyNewerSemver(ordered[i]!, ordered[i + 1]!)).toBe(false)
    }

    // Build metadata 忽略且前导 v 等价
    expect(compareSemverStrict('v1.0.0+20130313', '1.0.0+exp.sha.5114f85')).toBe(0)
    expect(isStrictlyNewerSemver('1.0.0+build.2', '1.0.0+build.1')).toBe(false)

    // 非法 SemVer 严格 fail-closed（绝不走字典序兜底）
    for (const invalid of ['', 'v1', 'v2', '1.2', '01.2.3', '1.0.0-01', '1.0.0-', '1.0.0+', 'zzzz']) {
      expect(parseSemverStrict(invalid)).toBeNull()
      expect(compareSemverStrict(invalid, '1.0.0')).toBeNull()
      expect(compareSemverStrict('1.0.0', invalid)).toBeNull()
      expect(isStrictlyNewerSemver(invalid, '1.0.0')).toBe(false)
      expect(isStrictlyNewerSemver('1.0.0', invalid)).toBe(false)
    }
  })

  it('accepts optional allowDowngrade / expectedFromVersion while keeping strict schema validation', () => {
    expect(
      brokerDirectUpdateBodySchema.safeParse({
        updateId: 'u1',
        version: '1.0.0',
        tgzUrl: 'https://example.com/a.tgz',
        manifestUrl: 'https://example.com/a.json',
        sigUrl: 'https://example.com/a.sig',
        allowDowngrade: true,
        expectedFromVersion: '1.1.0',
      }).success,
    ).toBe(true)
    expect(
      brokerDirectUpdateBodySchema.safeParse({
        updateId: 'u1',
        version: '1.0.0',
        tgzUrl: 'https://example.com/a.tgz',
        manifestUrl: 'https://example.com/a.json',
        sigUrl: 'https://example.com/a.sig',
        unknownField: true,
      }).success,
    ).toBe(false)
    expect(
      brokerUpdateBodySchema.safeParse({ updateId: 'u1', version: '1.0.0', allowDowngrade: true }).success,
    ).toBe(true)
    expect(
      createUpdateRequestSchema.safeParse({ target: 'dev-1', version: '1.0.0', allowDowngrade: true }).success,
    ).toBe(true)
  })
})
