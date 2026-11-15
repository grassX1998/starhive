import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  brokerConfigSchema,
  MAX_WS_BUFFERED_BYTES,
  type BrokerResBody,
} from '@starhive/protocol'

import type { Logger } from './types.js'

/** gateway 运行期配置：与 hello 响应里的 `{rev,params}` 同构。 */
export type BrokerConfig = BrokerResBody<'hello'>['config']
export type BrokerConfigParams = BrokerConfig['params']

export const DEFAULT_CONFIG_PARAMS: Required<BrokerConfigParams> = {
  heartbeatIntervalMs: 5000,
  onlineTimeoutMs: 15000,
  maxWsBufferedBytes: MAX_WS_BUFFERED_BYTES,
}

function stripUndefined(params: BrokerConfigParams): BrokerConfigParams {
  const result: BrokerConfigParams = {}
  if (params.heartbeatIntervalMs !== undefined) result.heartbeatIntervalMs = params.heartbeatIntervalMs
  if (params.onlineTimeoutMs !== undefined) result.onlineTimeoutMs = params.onlineTimeoutMs
  if (params.maxWsBufferedBytes !== undefined) result.maxWsBufferedBytes = params.maxWsBufferedBytes
  return result
}

function sameParams(a: BrokerConfigParams, b: BrokerConfigParams): boolean {
  return JSON.stringify(stripUndefined(a)) === JSON.stringify(stripUndefined(b))
}

function sameConfig(a: BrokerConfig, b: BrokerConfig): boolean {
  return a.rev === b.rev && sameParams(a.params, b.params)
}

interface ParsedConfigFile {
  config: BrokerConfig
  publicUrl?: string
}

/**
 * `state/config.json` = broker 运行期配置 `{rev,params}` + gateway 可选的 `publicUrl`。
 * publicUrl 不进入 hello/config DTO（broker schema 是 strict 的），只在 hub 侧使用。
 */
function parseConfigFile(value: unknown): ParsedConfigFile | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const parsed = brokerConfigSchema.safeParse({ rev: record.rev, params: record.params })
  if (!parsed.success) return undefined
  const publicUrl = record.publicUrl
  if (typeof publicUrl === 'string' && publicUrl.trim() !== '') {
    return { config: parsed.data, publicUrl: publicUrl.trim() }
  }
  return { config: parsed.data }
}

/**
 * `<root>/state/config.json` 的加载、PUT 更新与 SIGHUP 重载。
 * rev 只增不减；外部编辑缺少 rev 时自动递增，保证在线 broker 能收到 config.update。
 */
export class ConfigManager {
  private current: BrokerConfig
  private publicUrl: string | undefined
  private readonly file: string
  private readonly logger: Logger

  constructor(root: string, defaults: BrokerConfigParams, logger: Logger) {
    this.file = join(root, 'state', 'config.json')
    this.logger = logger
    this.current = { rev: 0, params: { ...stripUndefined(defaults) } }
  }

  /** 启动时加载；文件不存在或损坏时沿用默认值并告警。 */
  load(): BrokerConfig {
    let parsed: ParsedConfigFile
    try {
      const text = readFileSync(this.file, 'utf8')
      const result = parseConfigFile(JSON.parse(text) as unknown)
      if (result === undefined) {
        this.logger.warn(`config file ${this.file} is invalid; using defaults`)
        return this.get()
      }
      parsed = result
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.get()
      this.logger.warn(`failed to load config file ${this.file}: ${String(error)}; using defaults`)
      return this.get()
    }
    this.current = parsed.config
    this.publicUrl = parsed.publicUrl
    return this.get()
  }

  get(): BrokerConfig {
    return { rev: this.current.rev, params: { ...stripUndefined(this.current.params) } }
  }

  /** state/config.json 中的对外地址（安装命令用），未配置返回 undefined。 */
  getPublicUrl(): string | undefined {
    return this.publicUrl
  }

  /** PUT /api/config：合并部分参数并递增 rev，随后落盘（保留 publicUrl）。 */
  update(params: BrokerConfigParams): BrokerConfig {
    const merged = { ...stripUndefined(this.current.params), ...stripUndefined(params) }
    const next: BrokerConfig = { rev: this.current.rev + 1, params: merged }
    this.current = next
    this.persist(next)
    return this.get()
  }

  /** SIGHUP / POST /api/config/reload：从磁盘读取，返回是否发生变化。 */
  reload(): { config: BrokerConfig; changed: boolean } {
    let parsed: ParsedConfigFile
    try {
      const text = readFileSync(this.file, 'utf8')
      const result = parseConfigFile(JSON.parse(text) as unknown)
      if (result === undefined) {
        this.logger.warn(`config reload skipped: ${this.file} is invalid`)
        return { config: this.get(), changed: false }
      }
      parsed = result
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { config: this.get(), changed: false }
      }
      this.logger.warn(`config reload skipped: ${String(error)}`)
      return { config: this.get(), changed: false }
    }

    const publicUrlChanged = parsed.publicUrl !== this.publicUrl
    this.publicUrl = parsed.publicUrl
    if (sameConfig(parsed.config, this.current) && !publicUrlChanged) {
      return { config: this.get(), changed: false }
    }

    let rev = parsed.config.rev
    if (rev <= this.current.rev) rev = this.current.rev + 1
    const next: BrokerConfig = { rev, params: { ...stripUndefined(parsed.config.params) } }
    this.current = next
    this.persist(next)
    return { config: this.get(), changed: true }
  }

  private persist(config: BrokerConfig): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const body =
      this.publicUrl === undefined ? config : { ...config, publicUrl: this.publicUrl }
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
