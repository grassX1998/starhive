import { describe, expect, it } from 'vitest'

import {
  chatAttachmentSchema,
  safeRelativePathSchema,
} from './index.js'
import {
  agentConfigConflictResponseSchema,
  agentConfigGetResponseSchema,
  agentConfigImportApplyRequestSchema,
  agentConfigImportApplyResponseSchema,
  agentConfigImportScanRequestSchema,
  agentConfigModelTestRequestSchema,
  agentConfigModelTestResponseSchema,
  agentConfigPutRequestSchema,
  agentConfigPutResponseSchema,
  agentConfigSecretDeleteResponseSchema,
  agentConfigSecretPutRequestSchema,
  agentConfigSecretPutResponseSchema,
  agentConfigSkillFileUploadRequestSchema,
  agentConfigSkillFileUploadResponseSchema,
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
  deviceEnginesResponseSchema,
  engineEnsureRequestSchema,
  engineEnsureResponseSchema,
  enginePolicyUpdateRequestSchema,
  enginePolicyUpdateResponseSchema,
  enrollRequestSchema,
  enrollResponseSchema,
  execRequestSchema,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  logoutResponseSchema,
  MAX_AGENT_SKILL_FILE_BASE64_CHARS,
  MAX_DEVICE_NAME_CHARS,
  projectListResponseSchema,
  projectRequestSchema,
  renameDeviceRequestSchema,
  renameDeviceResponseSchema,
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

  it('接受合法项目与请求（含 POSIX 与 Windows 盘符绝对路径）', () => {
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/repo' }).success).toBe(true)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/' }).success).toBe(true)
    expect(
      projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'C:\\Users\\alice\\repo' }).success,
    ).toBe(true)
    expect(
      projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'D:/work/starhive' }).success,
    ).toBe(true)
    expect(projectListResponseSchema.safeParse({ projects: [project] }).success).toBe(true)
    expect(createProjectResponseSchema.safeParse({ project }).success).toBe(true)
    expect(deleteProjectResponseSchema.safeParse({ ok: true }).success).toBe(true)
  })

  it('拒绝相对路径、盘符相对路径与空路径', () => {
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'repo' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '~/repo' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'C:repo' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: '', path: '/repo' }).success).toBe(false)
  })

  it('拒绝 NUL 与 POSIX/Windows . / .. 段', () => {
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/re\0po' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/a/../b' }).success).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/a/./b' }).success).toBe(false)
    expect(
      projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'C:\\a\\..\\b' }).success,
    ).toBe(false)
    expect(
      projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'C:\\a\\.\\b' }).success,
    ).toBe(false)
    expect(
      projectRequestSchema.safeParse({ deviceId: 'dev-1', path: 'C:\\a\0b' }).success,
    ).toBe(false)
    expect(projectRequestSchema.safeParse({ deviceId: 'dev-1', path: '/a/..b' }).success).toBe(true)
  })

  it('P2-3: safeRelativePathSchema 拒绝 Windows 盘符前缀；chatAttachmentSchema 接受 Windows 绝对路径', () => {
    expect(safeRelativePathSchema.safeParse('scripts/run.sh').success).toBe(true)
    expect(safeRelativePathSchema.safeParse('C:/evil').success).toBe(false)
    expect(safeRelativePathSchema.safeParse('c:/evil').success).toBe(false)
    expect(safeRelativePathSchema.safeParse('C:evil').success).toBe(false)
    expect(safeRelativePathSchema.safeParse('C:').success).toBe(false)

    expect(
      chatAttachmentSchema.safeParse({
        kind: 'image',
        path: 'C:\\Users\\alice\\.starhive\\img.png',
        mimeType: 'image/png',
      }).success,
    ).toBe(true)
    expect(
      chatAttachmentSchema.safeParse({
        kind: 'image',
        path: 'C:/Users/alice/img.png',
        mimeType: 'image/png',
      }).success,
    ).toBe(true)
    expect(
      chatAttachmentSchema.safeParse({
        kind: 'image',
        path: '~\\img.png',
        mimeType: 'image/png',
      }).success,
    ).toBe(true)
    expect(
      chatAttachmentSchema.safeParse({
        kind: 'image',
        path: 'C:img.png',
        mimeType: 'image/png',
      }).success,
    ).toBe(false)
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

describe('Agent 配置中心 REST DTO', () => {
  const engineUse = {
    codex: { enabled: true },
  }
  const config = {
    rev: 4,
    updatedAt: createdAt,
    engines: {
      agy: { enabled: true, authMode: 'subscription' as const },
      codex: { enabled: true, authMode: 'provider' as const, providerId: 'magpie', defaultModel: 'main' },
      dsh: { enabled: true, authMode: 'provider' as const, providerId: 'magpie' },
    },
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://192.0.2.23:3425',
        keySecret: { secretId: 'magpie-key' },
      },
    ],
    instructions: { text: '全局指令' },
    skills: [],
    mcp: [],
    deviceOverrides: {},
  }

  it('GET /api/agent-config 只回传密钥状态', () => {
    expect(
      agentConfigGetResponseSchema.safeParse({
        config,
        secrets: {
          'magpie-key': { set: true, updatedAt: createdAt },
          'wolai-token': { set: false },
        },
        devices: {
          'dev-1': { appliedRev: 4, pendingRev: 4 },
          'dev-2': { error: { kind: 'auth', message: '凭据无效' } },
        },
      }).success,
    ).toBe(true)
    expect(
      agentConfigGetResponseSchema.safeParse({
        config,
        secrets: { 'magpie-key': { set: true, value: 'plain' } },
        devices: {},
      }).success,
    ).toBe(false)
    expect(
      agentConfigGetResponseSchema.safeParse({ config, secrets: {}, devices: {} }).success,
    ).toBe(true)
  })

  it('PUT /api/agent-config 的 rev 为乐观并发令牌（与存储版本比较，不在此处绑定 config.rev）', () => {
    expect(agentConfigPutRequestSchema.safeParse({ rev: 4, config }).success).toBe(true)
    expect(agentConfigPutRequestSchema.safeParse({ rev: 3, config }).success).toBe(true)
    expect(agentConfigPutRequestSchema.safeParse({ rev: -1, config }).success).toBe(false)
    expect(
      agentConfigPutRequestSchema.safeParse({ rev: 4, config: { ...config, engines: null } }).success,
    ).toBe(false)
    expect(
      agentConfigPutResponseSchema.safeParse({ rev: 5, updatedAt: createdAt }).success,
    ).toBe(true)
    expect(
      agentConfigConflictResponseSchema.safeParse({ error: 'CONFLICT', rev: 4 }).success,
    ).toBe(true)
    expect(agentConfigConflictResponseSchema.safeParse({ error: 'OTHER', rev: 4 }).success).toBe(
      false,
    )
  })

  it('密钥只写接口', () => {
    expect(agentConfigSecretPutRequestSchema.safeParse({ value: 'plain-secret' }).success).toBe(true)
    expect(agentConfigSecretPutRequestSchema.safeParse({ value: '' }).success).toBe(false)
    expect(
      agentConfigSecretPutResponseSchema.safeParse({ set: true, updatedAt: createdAt }).success,
    ).toBe(true)
    expect(agentConfigSecretPutResponseSchema.safeParse({ set: false }).success).toBe(false)
    expect(agentConfigSecretDeleteResponseSchema.safeParse({ set: false }).success).toBe(true)
    expect(agentConfigSecretDeleteResponseSchema.safeParse({ set: true }).success).toBe(false)
  })

  it('Skill 附件：≤ 5 MiB，relativePath 禁止绝对路径与 ..', () => {
    expect(
      agentConfigSkillFileUploadRequestSchema.safeParse({
        relativePath: 'scripts/screenshot.mjs',
        dataBase64: 'aGk=',
        executable: true,
      }).success,
    ).toBe(true)
    for (const relativePath of ['/etc/passwd', '../escape', 'a/../b', 'a/./b', '', 'a//b']) {
      expect(
        agentConfigSkillFileUploadRequestSchema.safeParse({
          relativePath,
          dataBase64: 'aGk=',
        }).success,
      ).toBe(false)
    }
    expect(
      agentConfigSkillFileUploadRequestSchema.safeParse({
        relativePath: 'a.txt',
        dataBase64: 'not base64',
      }).success,
    ).toBe(false)
    expect(
      agentConfigSkillFileUploadRequestSchema.safeParse({
        relativePath: 'a.txt',
        dataBase64: 'A'.repeat(MAX_AGENT_SKILL_FILE_BASE64_CHARS + 4),
      }).success,
    ).toBe(false)
    expect(
      agentConfigSkillFileUploadResponseSchema.safeParse({
        file: { path: 'a.txt', size: 2, sha256: 'a'.repeat(64), executable: false },
      }).success,
    ).toBe(true)
  })

  it('模型连接测试', () => {
    expect(agentConfigModelTestRequestSchema.safeParse({}).success).toBe(true)
    expect(agentConfigModelTestRequestSchema.safeParse({ deviceId: 'dev-1' }).success).toBe(true)
    expect(agentConfigModelTestRequestSchema.safeParse({ deviceId: '' }).success).toBe(false)
    expect(
      agentConfigModelTestResponseSchema.safeParse({
        ok: false,
        kind: 'auth',
        message: 'magpie 凭据无效',
        latencyMs: 42,
      }).success,
    ).toBe(true)
    expect(
      agentConfigModelTestResponseSchema.safeParse({ ok: false, kind: 'bogus' }).success,
    ).toBe(false)
    expect(
      agentConfigModelTestResponseSchema.safeParse({ ok: true, latencyMs: -1 }).success,
    ).toBe(false)
  })

  it('导入扫描与应用', () => {
    expect(agentConfigImportScanRequestSchema.safeParse({ deviceId: 'dev-1' }).success).toBe(true)
    expect(agentConfigImportScanRequestSchema.safeParse({}).success).toBe(false)
    expect(
      agentConfigImportApplyRequestSchema.safeParse({
        scanId: 'scan-1',
        selection: { model: true, instructions: true, skills: [{ id: 'commit-zh', overwrite: true }] },
        scope: 'global',
        expectedRev: 4,
      }).success,
    ).toBe(true)
    expect(
      agentConfigImportApplyRequestSchema.safeParse({
        scanId: 'scan-1',
        selection: { model: true },
        scope: { deviceId: 'dev-1' },
        expectedRev: 4,
      }).success,
    ).toBe(true)
    expect(
      agentConfigImportApplyRequestSchema.safeParse({
        scanId: 'scan-1',
        selection: {},
        scope: 'global',
      }).success,
    ).toBe(false)
    expect(agentConfigImportApplyResponseSchema.safeParse({ ok: true }).success).toBe(true)
    expect(agentConfigImportApplyResponseSchema.parse({ ok: true, extra: 1 })).toEqual({
      ok: true,
    })
  })

  it('设备引擎安装状态与策略', () => {
    const engines = {
      codex: { status: 'missing' },
      dsh: { status: 'installing', targetVersion: '1.0.0', progress: 0.2 },
    }
    expect(deviceEnginesResponseSchema.safeParse({ policy: 'auto', engines }).success).toBe(true)
    expect(
      deviceEnginesResponseSchema.safeParse({ policy: 'always', engines }).success,
    ).toBe(false)

    expect(enginePolicyUpdateRequestSchema.safeParse({ policy: 'manual' }).success).toBe(true)
    expect(enginePolicyUpdateRequestSchema.safeParse({ policy: 'always' }).success).toBe(false)
    expect(enginePolicyUpdateResponseSchema.safeParse({ policy: 'off' }).success).toBe(true)

    expect(engineEnsureRequestSchema.safeParse({}).success).toBe(true)
    expect(engineEnsureRequestSchema.safeParse({ version: 'x' }).success).toBe(false)
    expect(
      engineEnsureResponseSchema.safeParse({ engine: 'codex', version: '0.162.1' }).success,
    ).toBe(true)
  })

  it('PATCH /api/devices/:deviceId 重命名请求与响应校验', () => {
    expect(renameDeviceRequestSchema.safeParse({ name: '生产主节点' }).success).toBe(true)
    expect(renameDeviceRequestSchema.safeParse({ name: '' }).success).toBe(true)
    expect(renameDeviceRequestSchema.safeParse({ name: null }).success).toBe(true)
    expect(
      renameDeviceRequestSchema.safeParse({ name: `  ${'a'.repeat(MAX_DEVICE_NAME_CHARS)}  ` })
        .success,
    ).toBe(true)
    expect(
      renameDeviceRequestSchema.safeParse({ name: 'a'.repeat(MAX_DEVICE_NAME_CHARS + 1) }).success,
    ).toBe(false)
    expect(renameDeviceRequestSchema.safeParse({ name: 'line1\nline2' }).success).toBe(false)
    expect(renameDeviceRequestSchema.safeParse({ name: 'bad\0name' }).success).toBe(false)
    expect(renameDeviceRequestSchema.safeParse({ name: 'ok', extra: true }).success).toBe(false)

    expect(
      renameDeviceResponseSchema.safeParse({
        device: {
          deviceId: 'dev-1',
          hostname: '生产主节点',
          os: 'linux',
          arch: 'x64',
          version: '0.1.0',
          status: 'online',
          lastSeenAt: createdAt,
        },
        systemHostname: 'hub-node',
        customName: '生产主节点',
      }).success,
    ).toBe(true)
    expect(
      renameDeviceResponseSchema.safeParse({
        device: {
          deviceId: 'dev-1',
          hostname: 'hub-node',
          os: 'linux',
          arch: 'x64',
          version: '0.1.0',
          status: 'offline',
          lastSeenAt: null,
        },
        systemHostname: 'hub-node',
        customName: null,
      }).success,
    ).toBe(true)
  })
})
