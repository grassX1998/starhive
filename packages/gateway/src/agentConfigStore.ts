import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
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
  /** 磁盘原始对象：保留本版本 schema 不认识的字段，写回时原样合并。 */
  private configRaw: Record<string, unknown> | undefined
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
    // 旧版本回滚场景：磁盘上可能有更新版本写入的字段（如 model.models）。
    // 本版本认识的字段以入参为准，不认识的字段按位置合回，避免保存时抹掉。
    const merged =
      this.configRaw === undefined
        ? (config as unknown as Record<string, unknown>)
        : mergePreservedFields(config, this.configRaw)
    const tmp = this.tmpPath(this.configFile)
    writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.configFile)
    chmodSync(this.configFile, 0o600)
    this.configCache = structuredClone(config)
    this.configRaw = structuredClone(merged)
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

    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      this.backupInvalidConfig()
      this.logger.warn('agent config file is not valid JSON; using empty config')
      return
    }

    const strict = agentConfigSchema.safeParse(parsed)
    if (strict.success) {
      this.configCache = strict.data
      this.configRaw = isPlainObject(parsed) ? structuredClone(parsed) : undefined
      this.configPresent = true
      return
    }

    // 回滚下限（README V0/V7）：新版本可能写入本版本不认识的字段。
    // 只剔除 schema 判定的「多余字段」后重试；未知字段留在 configRaw 里供写回合并。
    if (isPlainObject(parsed)) {
      const lenient = lenientParseAgentConfig(parsed)
      if (lenient !== undefined) {
        this.configCache = lenient
        this.configRaw = structuredClone(parsed)
        this.configPresent = true
        return
      }
    }

    // 结构性损坏：备份原文件，且绝不写空配置覆盖。
    this.backupInvalidConfig()
    this.logger.warn('agent config file is invalid; using empty config')
  }

  /** 备份损坏的配置文件；保留原路径内容不动，避免被空配置覆盖。 */
  private backupInvalidConfig(): void {
    const backup = `${this.configFile}.corrupt-${Date.now()}-${randomUUID()}`
    try {
      copyFileSync(this.configFile, backup)
      chmodSync(backup, 0o600)
      this.logger.warn(`backed up invalid agent config to ${backup}`)
    } catch (error) {
      this.logger.warn(`failed to back up invalid agent config: ${String(error)}`)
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

const AGENT_CONFIG_KNOWN_KEYS = new Set([
  'rev',
  'updatedAt',
  'model',
  'instructions',
  'skills',
  'mcp',
  'agents',
  'engines',
  'deviceOverrides',
  // engines.v2（A3）：顶层系统引擎开关；本版本认识，以入参为准（不再按未知字段合回）。
  'systemEngines',
  // agentConfig.v3（v2 配置中心）：多 Provider、引擎鉴权、动态目标版本与 OpenCode 插件配置。
  'providers',
  'engineAuth',
  'engineVersions',
  'opencode',
  // agentConfig.v4：内置 Skills 开关与版本自动热更新策略。
  'builtinSkills',
  'engineAutoUpdate',
  // agentConfig.v5：声明式 Git Skill 仓库源。
  'skillSources',
])

const MODEL_SERVICE_KNOWN_KEYS = new Set(['name', 'baseUrl', 'keySecret', 'defaultModels', 'models'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 宽松读取：反复剔除 schema 判为 `unrecognized_keys` 的多余字段后重试。
 * 只要出现任何其它结构错误就返回 undefined（调用方按损坏文件处理），
 * 以免把形状未知、无法安全合并的配置当成可用配置使用。
 */
function lenientParseAgentConfig(value: Record<string, unknown>): AgentConfig | undefined {
  const candidate = structuredClone(value) as unknown
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const parsed = agentConfigSchema.safeParse(candidate)
    if (parsed.success) return parsed.data
    const issues = parsed.error.issues
    if (issues.length === 0) return undefined
    if (issues.some(issue => issue.code !== 'unrecognized_keys')) return undefined
    for (const issue of issues) {
      if (issue.code !== 'unrecognized_keys') continue
      const target = valueAtPath(candidate, issue.path)
      if (!isPlainObject(target)) return undefined
      for (const key of issue.keys) delete target[key]
    }
  }
  return undefined
}

function valueAtPath(root: unknown, path: readonly (string | number)[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) return undefined
      current = current[segment]
    } else {
      if (!isPlainObject(current) || !(segment in current)) return undefined
      current = current[segment]
    }
  }
  return current
}

/**
 * 写回合并：本版本认识的字段以 `config` 为准，磁盘原始对象里的未知字段按位置保留。
 * 当前至少覆盖顶层与 `model` 对象（例如未来版本写入的 `model.models`）。
 */
function mergePreservedFields(
  config: AgentConfig,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...config }
  for (const [key, value] of Object.entries(raw)) {
    if (!AGENT_CONFIG_KNOWN_KEYS.has(key)) merged[key] = structuredClone(value)
  }
  const rawModel = raw['model']
  if (isPlainObject(rawModel)) {
    const model: Record<string, unknown> = { ...config.model }
    for (const [key, value] of Object.entries(rawModel)) {
      if (!MODEL_SERVICE_KNOWN_KEYS.has(key)) model[key] = structuredClone(value)
    }
    merged['model'] = model
  }
  return merged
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
