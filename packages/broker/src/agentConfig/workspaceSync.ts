import { randomUUID } from 'node:crypto'

import {
  agentConfigSchema,
  collectSecretRefs,
  ENGINE_NAMES,
  MAX_AGENT_SKILL_FILE_BYTES,
  resolveAgentConfig,
  syncLegacyModelFromProviders,
  validateAgentConfig,
  type AgentConfig,
  type AgentConfigDeviceStatus,
  type AgentConfigGetResponse,
  type AgentConfigPutRequest,
  type AgentConfigSecretDeleteResponse,
  type AgentConfigSecretPutResponse,
  type AgentConfigSecretStatus,
  type AgentConfigSkillFileUploadRequest,
  type AgentConfigSkillFileUploadResponse,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { AgentConfigManager } from './manager.js'

export const WORKSPACE_AGENT_CONFIG_KEY = 'agent.config'

const EMPTY_UPDATED_AT = '1970-01-01T00:00:00.000Z'

export function emptyWorkspaceAgentConfig(): AgentConfig {
  return {
    rev: 0,
    updatedAt: EMPTY_UPDATED_AT,
    model: {
      name: 'Default',
      baseUrl: 'https://api.anthropic.com',
      keySecret: { secretId: 'model' },
      defaultModels: {},
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {},
  }
}

function collectConfigBlobSha256s(config: AgentConfig): string[] {
  const hashes = new Set<string>()
  const visitText = (text: unknown): void => {
    if (text !== null && typeof text === 'object' && 'blob' in text && typeof (text as { blob?: unknown }).blob === 'string') {
      hashes.add((text as { blob: string }).blob)
    }
  }
  visitText(config.instructions.text)
  for (const engine of ENGINE_NAMES) {
    visitText(config.instructions.byEngine?.[engine]?.append)
  }
  for (const skill of config.skills) {
    visitText(skill.body)
    for (const file of skill.files) {
      hashes.add(file.sha256)
    }
  }
  for (const agent of config.agents) {
    visitText(agent.prompt)
  }
  visitText(config.opencode?.omoSlim?.orchestratorAppend)
  for (const ov of Object.values(config.deviceOverrides)) {
    visitText(ov.instructionsAppend)
  }
  return [...hashes]
}

export interface WorkspaceAgentConfigServiceOptions {
  workspace: WorkspaceRuntime
  agentConfigManager: AgentConfigManager | null
  logger?: Logger
  now?: () => Date
}

/**
 * Zero-Hub AgentConfig 与加密密钥同步服务：
 * - 将 `AgentConfig` 存放在 Workspace NS2 `agent.config`（Skill 附件与大文本复用内容寻址 `WorkspaceBlobStore`）；
 * - 将全部密钥以 `secret:<id>` 写入 NS2 单向密封信封（X25519 + AES-256-GCM 按设备封装）；
 * - 严格门控管理角色：只有 `root` / `trusted` 节点可执行任何修改，普通工作节点（`untrusted`）仅可读与自动应用；
 * - 节点收到 NS2 变更后自动本地解封并渲染隔离配置目录，完全脱离中心 Hub 推送。
 */
export class WorkspaceAgentConfigService {
  private readonly workspace: WorkspaceRuntime
  private readonly manager: AgentConfigManager | null
  private readonly logger: Logger
  private readonly now: () => Date
  private lastAppliedHash = ''

  constructor(options: WorkspaceAgentConfigServiceOptions) {
    this.workspace = options.workspace
    this.manager = options.agentConfigManager
    this.logger = options.logger ?? silentLogger
    this.now = options.now ?? (() => new Date())
  }

  private assertCanWrite(): void {
    if (!this.workspace.isTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '当前节点非管理角色（untrusted），仅 Root / Trusted 管理节点有权限修改 Agent 配置与密钥',
      )
    }
  }

  getConfig(): AgentConfig {
    const raw = this.workspace.getConfig<unknown>(WORKSPACE_AGENT_CONFIG_KEY)
    if (raw === undefined) return emptyWorkspaceAgentConfig()
    const parsed = agentConfigSchema.safeParse(raw)
    return parsed.success ? parsed.data : emptyWorkspaceAgentConfig()
  }

  getSecrets(): Record<string, AgentConfigSecretStatus> {
    const config = this.getConfig()
    const ids = new Set<string>()
    for (const key of this.workspace.store.listActiveNs2Keys()) {
      if (key.startsWith('secret:')) ids.add(key.slice('secret:'.length))
    }
    for (const ref of collectSecretRefs(resolveAgentConfig(config, '__global__'))) ids.add(ref)
    for (const deviceId of Object.keys(config.deviceOverrides)) {
      for (const ref of collectSecretRefs(resolveAgentConfig(config, deviceId))) ids.add(ref)
    }
    const result: Record<string, AgentConfigSecretStatus> = {}
    for (const id of [...ids].sort()) {
      const entry = this.workspace.store.getNs2Entry(`secret:${id}`)
      const set = entry !== undefined && !entry.data.deleted
      result[id] = {
        set,
        ...(set && entry.data.hlc.pt > 0 ? { updatedAt: new Date(entry.data.hlc.pt).toISOString() } : {}),
      }
    }
    return result
  }

  getDeviceStatuses(): Record<string, AgentConfigDeviceStatus> {
    const result: Record<string, AgentConfigDeviceStatus> = {}
    const localRev = this.manager?.currentRev() ?? null
    for (const member of this.workspace.listMembers()) {
      if (member.revoked) continue
      result[member.deviceId] =
        member.deviceId === this.workspace.deviceId && localRev !== null && localRev > 0
          ? { appliedRev: localRev }
          : {}
    }
    return result
  }

  getResponse(): AgentConfigGetResponse {
    return {
      config: this.getConfig(),
      secrets: this.getSecrets(),
      devices: this.getDeviceStatuses(),
    }
  }

  async put(
    req: AgentConfigPutRequest,
  ): Promise<
    | { ok: true; rev: number; updatedAt: string }
    | { ok: false; conflict: true; rev: number }
  > {
    this.assertCanWrite()
    const current = this.getConfig()
    if (req.rev !== current.rev) {
      return { ok: false, conflict: true, rev: current.rev }
    }
    const normalized = syncLegacyModelFromProviders(req.config)
    const nextRev = current.rev + 1
    const updatedAt = this.now().toISOString()
    const nextConfig: AgentConfig = {
      ...normalized,
      rev: nextRev,
      updatedAt,
    }
    const validation = validateAgentConfig(nextConfig)
    if (!validation.ok) {
      const msg = validation.errors.map(e => `${e.path}: ${e.message}`).join('；')
      throw new BrokerRequestError('BAD_REQUEST', msg || 'invalid agent config')
    }

    const blobSha256s = collectConfigBlobSha256s(nextConfig)
    const blobs: Buffer[] = []
    for (const sha of blobSha256s) {
      const buf = this.workspace.store.blobs.get(sha)
      if (buf === undefined) {
        throw new BrokerRequestError('BAD_REQUEST', `missing skill/text blob: ${sha}`)
      }
      blobs.push(buf)
    }

    const { delta } = this.workspace.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, nextConfig, blobs)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace agentConfig local apply failed: ${String(error)}`)
    })
    return { ok: true, rev: nextRev, updatedAt }
  }

  async setSecret(secretId: string, value: string): Promise<AgentConfigSecretPutResponse> {
    this.assertCanWrite()
    const cleanId = secretId.trim()
    if (cleanId === '') throw new BrokerRequestError('BAD_REQUEST', 'secretId is required')
    const { delta } = this.workspace.store.putSecret(cleanId, value)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace secret local apply failed: ${String(error)}`)
    })
    return { set: true, updatedAt: this.now().toISOString() }
  }

  async deleteSecret(secretId: string): Promise<AgentConfigSecretDeleteResponse> {
    this.assertCanWrite()
    const key = secretId.startsWith('secret:') ? secretId : `secret:${secretId}`
    const { delta } = this.workspace.store.deleteConfig(key)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace secret delete local apply failed: ${String(error)}`)
    })
    return { set: false }
  }

  uploadSkillFile(
    _skillId: string,
    body: AgentConfigSkillFileUploadRequest,
  ): AgentConfigSkillFileUploadResponse {
    this.assertCanWrite()
    const buf = Buffer.from(body.dataBase64, 'base64')
    if (buf.byteLength > MAX_AGENT_SKILL_FILE_BYTES) {
      throw new BrokerRequestError('BAD_REQUEST', 'skill attachment exceeds size limit')
    }
    const ref = this.workspace.store.blobs.put(buf)
    return {
      file: {
        path: body.relativePath,
        sha256: ref.sha256,
        size: ref.size,
        executable: body.executable === true,
      },
    }
  }

  /** 按当前 Workspace NS2 状态自动在本机解封密钥并渲染隔离 Agent 配置目录。 */
  async applyLocal(): Promise<void> {
    if (this.manager === null) return
    const config = this.getConfig()
    if (config.rev <= 0) return

    const effective = resolveAgentConfig(config, this.workspace.deviceId)
    const secrets: Record<string, string> = {}
    for (const secretId of collectSecretRefs(effective)) {
      const plain = this.workspace.store.readSecret(secretId)
      if (plain !== undefined) secrets[secretId] = plain
    }

    const digest = `${config.rev}:${Object.keys(secrets).sort().join(',')}:${this.workspace.store.getNs2BucketDigests().secret}`
    if (digest === this.lastAppliedHash) return

    await this.manager.apply({ deliveryId: randomUUID(), config: effective, secrets })
    this.lastAppliedHash = digest
  }
}
