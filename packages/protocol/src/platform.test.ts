import { describe, expect, it } from 'vitest'

import {
  isArtifactPlatform,
  isDevicePlatform,
  normalizePlatform,
  platformMatches,
} from './platform.js'

describe('platform', () => {
  it('由 os/arch 推出 Node 风格平台标识', () => {
    expect(normalizePlatform('linux', 'x64')).toBe('linux-x64')
    expect(normalizePlatform('darwin', 'arm64')).toBe('darwin-arm64')
    expect(normalizePlatform('darwin', 'x64')).toBe('darwin-x64')
    expect(normalizePlatform('win32', 'x64')).toBe('win32-x64')
    expect(normalizePlatform('Windows', 'AMD64')).toBe('win32-x64')
    expect(normalizePlatform('MacOS', 'AARCH64')).toBe('darwin-arm64')
    expect(normalizePlatform('linux', 'amd64')).toBe('linux-x64')
  })

  it('未知平台没有可用制品', () => {
    expect(normalizePlatform('linux', 'arm64')).toBeUndefined()
    expect(normalizePlatform('freebsd', 'x64')).toBeUndefined()
    expect(normalizePlatform('', 'x64')).toBeUndefined()
  })

  it('any 只作为制品平台，不是设备平台', () => {
    expect(isArtifactPlatform('any')).toBe(true)
    expect(isDevicePlatform('any')).toBe(false)
    expect(isDevicePlatform('linux-x64')).toBe(true)
    expect(isArtifactPlatform('linux-arm64')).toBe(false)
  })

  it('精确匹配；allowAny 仅供 launcher', () => {
    expect(platformMatches('linux-x64', 'linux-x64')).toBe(true)
    expect(platformMatches('darwin-arm64', 'linux-x64')).toBe(false)
    expect(platformMatches('any', 'linux-x64')).toBe(false)
    expect(platformMatches('any', 'linux-x64', { allowAny: true })).toBe(true)
    expect(platformMatches('linux-x64', undefined)).toBe(false)
  })
})
