import { describe, expect, it } from 'vitest'

import {
  apiErrorResponseSchema,
  artifactInfoSchema,
  artifactListResponseSchema,
  artifactUploadRequestSchema,
  artifactUploadResponseSchema,
  artifactManifestSchema,
  configResponseSchema,
  configUpdateRequestSchema,
  createJoinTokenRequestSchema,
  createJoinTokenResponseSchema,
  createProjectResponseSchema,
  createSessionResponseSchema,
  createUpdateRequestSchema,
  deleteProjectResponseSchema,
  enrollRequestSchema,
  enrollResponseSchema,
  execRequestSchema,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  logoutResponseSchema,
  projectListResponseSchema,
  projectRequestSchema,
  updateListResponseSchema,
  updatesQuerySchema,
} from './index.js'

const createdAt = '2026-11-15T03:00:00.000Z'
const expiresAt = '2026-11-15T04:00:00.000Z'

const session = {
  name: 'main',
  kind: 'shell',
  cwd: '/home/dev',
  createdAt,
  pid: 4242,
  attachedClients: 0,
}

const update = {
  updateId: 'u1',
  target: 'dev-1',
  from: '0.1.0-abc12345',
  to: '0.2.0-def67890',
  status: 'running',
  createdAt,
}

const manifest = {
  name: '@starhive/broker',
  version: '0.2.0-def67890',
  protocol: { min: 1, max: 1 },
  sha256: 'a'.repeat(64),
  node: '>=22.22.0',
  platform: 'linux-x64',
}

describe('REST DTO', () => {
  it('login 正反例', () => {
    expect(loginRequestSchema.safeParse({ token: 'admin-token' }).success).toBe(true)
    expect(loginRequestSchema.safeParse({ token: '' }).success).toBe(false)
    expect(loginResponseSchema.safeParse({ expiresAt }).success).toBe(true)
    expect(loginResponseSchema.safeParse({ expiresAt: 'tomorrow' }).success).toBe(false)
  })

  it('join token 创建', () => {
    expect(createJoinTokenRequestSchema.safeParse({}).success).toBe(true)
    expect(createJoinTokenRequestSchema.safeParse({ ttlMs: 3600_000 }).success).toBe(true)
    expect(createJoinTokenRequestSchema.safeParse({ ttlMs: 0 }).success).toBe(false)
    expect(
      createJoinTokenResponseSchema.safeParse({ token: 'plain-once', expiresAt }).success,
    ).toBe(true)
  })

  it('enroll 请求/响应', () => {
    expect(
      enrollRequestSchema.safeParse({
        token: 'plain-once',
        hostname: 'devbox',
        os: 'linux',
        arch: 'x64',
        version: '0.1.0-abc12345',
        protocol: 1,
      }).success,
    ).toBe(true)
    expect(
      enrollRequestSchema.safeParse({
        token: 'plain-once',
        hostname: 'devbox',
        os: 'linux',
        arch: 'x64',
        version: '0.1.0-abc12345',
        protocol: '1',
      }).success,
    ).toBe(false)
    expect(
      enrollResponseSchema.safeParse({ deviceId: 'dev-1', deviceSecret: 'secret' }).success,
    ).toBe(true)
  })

  it('exec 发起', () => {
    expect(execRequestSchema.safeParse({ cmd: 'ls -la', timeoutMs: 5000 }).success).toBe(true)
    expect(execRequestSchema.safeParse({ cmd: '' }).success).toBe(false)
    expect(execRequestSchema.safeParse({ cmd: 'ls', __extra: true }).success).toBe(false)
  })

  it('session CRUD DTO', () => {
    expect(listSessionsResponseSchema.safeParse({ sessions: [session] }).success).toBe(true)
    expect(createSessionResponseSchema.safeParse({ session }).success).toBe(true)
    expect(killSessionResponseSchema.safeParse({ ok: true }).success).toBe(true)
    expect(killSessionResponseSchema.safeParse({ ok: false }).success).toBe(false)
  })

  it('updates 查询', () => {
    expect(updatesQuerySchema.safeParse({ target: 'gateway', status: 'running', limit: 20 }).success).toBe(
      true,
    )
    expect(updatesQuerySchema.safeParse({ status: 'nope' }).success).toBe(false)
    expect(updatesQuerySchema.safeParse({ limit: 0 }).success).toBe(false)
    expect(updateListResponseSchema.safeParse({ updates: [update] }).success).toBe(true)
  })

  it('config GET/PUT、logout、通用错误与 exec.kill DTO', () => {
    expect(configResponseSchema.safeParse({ rev: 3, params: { heartbeatIntervalMs: 5000 } }).success).toBe(
      true,
    )
    expect(configUpdateRequestSchema.safeParse({ params: { onlineTimeoutMs: 15000 } }).success).toBe(true)
    expect(configUpdateRequestSchema.safeParse({ rev: 3, params: {} }).success).toBe(false)
    expect(logoutResponseSchema.safeParse({ ok: true }).success).toBe(true)
    expect(apiErrorResponseSchema.safeParse({ error: { code: 'CONFLICT', message: 'busy' } }).success).toBe(
      true,
    )
    expect(
      apiErrorResponseSchema.safeParse({ error: { code: 'SERVICE_UNAVAILABLE', message: 'updating' } })
        .success,
    ).toBe(true)
    expect(killExecResponseSchema.safeParse({ ok: true }).success).toBe(true)
    expect(createUpdateRequestSchema.safeParse({ target: 'gateway', version: '1.0.0-abc' }).success).toBe(
      true,
    )
    expect(createUpdateRequestSchema.safeParse({ target: '', version: '1.0.0-abc' }).success).toBe(false)
  })

  it('制品上传/列表 DTO', () => {
    const artifact = {
      name: '@starhive/broker',
      kind: 'broker' as const,
      version: '0.2.0-def67890',
      protocol: { min: 1, max: 1 },
      sha256: 'b'.repeat(64),
      signerFingerprint: '0123456789abcdef',
      uploadedAt: createdAt,
      sizeBytes: 1024,
      platform: 'linux-x64',
    }
    expect(artifactInfoSchema.safeParse(artifact).success).toBe(true)
    expect(artifactInfoSchema.safeParse({ ...artifact, kind: 'runtime' }).success).toBe(true)
    expect(artifactInfoSchema.safeParse({ ...artifact, kind: 'launcher' }).success).toBe(true)
    expect(artifactInfoSchema.safeParse({ ...artifact, kind: 'other' }).success).toBe(false)
    expect(
      artifactUploadRequestSchema.safeParse({
        tgzBase64: 'AA==',
        manifestBase64: 'e30=',
        signature: 'c2ln',
      }).success,
    ).toBe(true)
    expect(
      artifactUploadResponseSchema.safeParse({ artifact }).success,
    ).toBe(true)
    expect(artifactListResponseSchema.safeParse({ artifacts: [artifact] }).success).toBe(true)
  })
})

describe('项目 DTO', () => {
  const project = { deviceId: 'dev-1', path: '/home/dev/repo', addedAt: createdAt }

  it('接受合法项目与请求', () => {
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/repo' }).success).toBe(true)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/' }).success).toBe(true)
    expect(projectListResponseSchema.safeParse({ projects: [project] }).success).toBe(true)
    expect(createProjectResponseSchema.safeParse({ project }).success).toBe(true)
    expect(deleteProjectResponseSchema.safeParse({ ok: true }).success).toBe(true)
  })

  it('拒绝相对路径与空路径', () => {
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'repo' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '~/repo' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: '', path: '/repo' }).success).toBe(false)
  })

  it('拒绝 NUL 与 . / .. 段', () => {
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/re\0po' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/a/../b' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/a/./b' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/a/..b' }).success).toBe(true)
  })

  it('拒绝多余字段与非法时间戳', () => {
    expect(
      projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/repo', extra: true }).success,
    ).toBe(false)
    expect(projectListResponseSchema.safeParse({ projects: [{ ...project, addedAt: 'now' }] }).success).toBe(
      false,
    )
  })
})

describe('制品 manifest', () => {
  it('接受合法 manifest', () => {
    const parsed = artifactManifestSchema.safeParse(manifest)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.protocol).toEqual({ min: 1, max: 1 })
    }
  })

  it('拒绝非小写十六进制 sha256', () => {
    expect(artifactManifestSchema.safeParse({ ...manifest, sha256: 'A'.repeat(64) }).success).toBe(
      false,
    )
    expect(artifactManifestSchema.safeParse({ ...manifest, sha256: 'abc' }).success).toBe(false)
  })

  it('拒绝非法协议区间', () => {
    expect(
      artifactManifestSchema.safeParse({ ...manifest, protocol: { min: 2, max: 1 } }).success,
    ).toBe(false)
    expect(
      artifactManifestSchema.safeParse({ ...manifest, protocol: { min: -1, max: 1 } }).success,
    ).toBe(false)
  })

  it('拒绝多余字段与缺失字段', () => {
    expect(artifactManifestSchema.safeParse({ ...manifest, extra: true }).success).toBe(false)
    const { node: _node, ...missingNode } = manifest
    void _node
    expect(artifactManifestSchema.safeParse(missingNode).success).toBe(false)
    expect(
      artifactManifestSchema.safeParse({ ...manifest, platform: 'linux-arm64' }).success,
    ).toBe(true)
  })
})
