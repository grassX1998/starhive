import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import {
  agentConfigSchema,
  type AgentConfig,
  type AgentConfigSecretStatus,
  type ImportScan,
} from '@starhive/protocol'

import type { Logger } from './types.js'

/**
 * 空配置：文件不存在时 GET 返回的合法 AgentConfig（rev 0）。
 * 模型服务未配置时不发任何 apply，也不做连接测试（见 agentConfigService）。
 */
const EMPTY_UPDATED_AT = '1970-01-01T00:00:00.000Z'
const PLACEHOLDER_MODEL = {
  name: '未配置',
  baseUrl: 'https://api.anthropic.com',
  keySecret: { secretId: 'model' },
  defaultModels: {},
} as const

export function emptyAgentConfig(): AgentConfig {
  return {
    rev: 0,
    updatedAt: EMPTY_UPDATED_AT,
    model: { ...PLACEHOLDER_MODEL, keySecret: { secretId: 'model' }, defaultModels: {} },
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

export interface SecretRecord {
  value: string
  updatedAt: string
}

/** 导入扫描（内存态）：scanId 绑定来源设备、10 分钟有效、只能 apply 一次。 */
export interface ImportScanRecord {
  scanId: string
  deviceId: string
  createdAt: number
  expiresAt: number
  applied: boolean
  /** 已拉取并存入 blob 存储的 sha256 集合。 */
  blobs: Set<string>
  /** broker 返回的原始扫描清单（合并时使用）。 */
  scan: ImportScan
}

const SECRETS_FILE_VERSION = 1

interface SecretsFileShape {
  version: number
  secrets: Record<string, SecretRecord>
}

/**
 * Agent 配置中心持久层：
 * - `state/agent-config.json`：AgentConfig（原子写，0600）
 * - `state/agent-secrets.json`：secretId → 明文（原子写，0600；只由网关读写，绝不回显）
 * - `state/agent-blobs/<sha256>`：内容寻址 blob
 *
 * 长期状态只放 `<root>/state/`（architecture.md §7），不与 releases 版本目录混放。
 */
export class AgentConfigStore {
  readonly configFile: string
  readonly secretsFile: string
  readonly blobDir: string
  private configCache: AgentConfig | undefined
  private configPresent = false
  private readonly secrets = new Map<string, SecretRecord>()
  private readonly scans = new Map<string, ImportScanRecord>()
  private readonly logger: Logger

  constructor(root: string, logger: Logger) {
    const stateDir = join(root, 'state')
    this.configFile = join(stateDir, 'agent-config.json')
    this.secretsFile = join(stateDir, 'agent-secrets.json')
    this.blobDir = join(stateDir, 'agent-blobs')
    this.logger = logger
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.blobDir, { recursive: true, mode: 0o700 })
    this.loadConfig()
    this.loadSecrets()
  }

  /** 用户是否真正保存过配置；未保存时不下发 apply。 */
  hasConfig(): boolean {
    return this.configPresent
  }

  getConfig(): AgentConfig {
    this.configCache ??= emptyAgentConfig()
    return structuredClone(this.configCache)
  }

  saveConfig(config: AgentConfig): void {
    const tmp = this.tmpPath(this.configFile)
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.configFile)
    chmodSync(this.configFile, 0o600)
    this.configCache = structuredClone(config)
    this.configPresent = true
  }

  getSecret(secretId: string): SecretRecord | undefined {
    const record = this.secrets.get(secretId)
    return record === undefined ? undefined : { ...record }
  }

  getSecretStatus(secretId: string): AgentConfigSecretStatus {
    const record = this.secrets.get(secretId)
    return record === undefined
      ? { set: false }
      : { set: true, updatedAt: record.updatedAt }
  }

  listSecrets(): Record<string, AgentConfigSecretStatus> {
    const result: Record<string, AgentConfigSecretStatus> = {}
    for (const secretId of [...this.secrets.keys()].sort()) {
      result[secretId] = this.getSecretStatus(secretId)
    }
    return result
  }

  setSecret(secretId: string, value: string, updatedAt: string): AgentConfigSecretStatus {
    this.secrets.set(secretId, { value, updatedAt })
    this.persistSecrets()
    return { set: true, updatedAt }
  }

  deleteSecret(secretId: string): boolean {
    const existed = this.secrets.delete(secretId)
    if (existed) this.persistSecrets()
    return existed
  }

  /** 写入内容寻址 blob，返回 sha256（小写 hex）。 */
  writeBlob(content: string | Buffer): string {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const target = join(this.blobDir, sha256)
    // 内容寻址：已存在即同一内容，无需重写。
    if (fileSize(target) !== undefined) return sha256
    const tmp = this.tmpPath(target)
    writeFileSync(tmp, bytes, { mode: 0o600 })
    renameSync(tmp, target)
    chmodSync(target, 0o600)
    return sha256
  }

  readBlob(sha256: string): Buffer | undefined {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return undefined
    try {
      return readFileSync(join(this.blobDir, sha256))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  blobSize(sha256: string): number | undefined {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return undefined
    return fileSize(join(this.blobDir, sha256))
  }

  putScan(record: ImportScanRecord): void {
    this.scans.set(record.scanId, record)
  }

  getScan(scanId: string): ImportScanRecord | undefined {
    return this.scans.get(scanId)
  }

  deleteScan(scanId: string): void {
    this.scans.delete(scanId)
  }

  private loadConfig(): void {
    let text: string
    try {
      text = readFileSync(this.configFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.logger.warn(`failed to read agent config: ${String(error)}; using empty config`)
      return
    }
    try {
      const parsed = agentConfigSchema.safeParse(JSON.parse(text) as unknown)
      if (!parsed.success) {
        this.logger.warn('agent config file is invalid; using empty config')
        return
      }
      this.configCache = parsed.data
      this.configPresent = true
    } catch {
      this.logger.warn('agent config file is not valid JSON; using empty config')
    }
  }

  private loadSecrets(): void {
    let text: string
    try {
      const mode = fileMode(this.secretsFile)
      if (mode !== undefined && (mode & 0o077) !== 0) {
        // 收紧历史文件的权限；内容不打印。
        chmodSync(this.secretsFile, 0o600)
      }
      text = readFileSync(this.secretsFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.logger.warn(`failed to read agent secrets: ${String(error)}`)
      return
    }
    try {
      const raw = JSON.parse(text) as Partial<SecretsFileShape>
      if (raw.version !== SECRETS_FILE_VERSION || typeof raw.secrets !== 'object' || raw.secrets === null) {
        this.logger.warn('agent secrets file has unsupported shape; ignoring')
        return
      }
      for (const [secretId, record] of Object.entries(raw.secrets)) {
        if (typeof record?.value !== 'string' || typeof record.updatedAt !== 'string') continue
        this.secrets.set(secretId, { value: record.value, updatedAt: record.updatedAt })
      }
    } catch {
      this.logger.warn('agent secrets file is not valid JSON; ignoring')
    }
  }

  private persistSecrets(): void {
    const secrets: Record<string, SecretRecord> = {}
    for (const [secretId, record] of this.secrets) secrets[secretId] = record
    const body: SecretsFileShape = { version: SECRETS_FILE_VERSION, secrets }
    const tmp = this.tmpPath(this.secretsFile)
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.secretsFile)
    chmodSync(this.secretsFile, 0o600)
  }

  private tmpPath(target: string): string {
    return `${target}.tmp-${process.pid}-${randomUUID()}`
  }
}

function fileSize(path: string): number | undefined {
  try {
    return statSync(path).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function fileMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return undefined
  }
}
