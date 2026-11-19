import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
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

/** 控制面入口（中继）：join.sh 通过 /etc/hosts 把 controlHost 指向其中一个公网 IP。 */
export interface TailnetEntry {
  name: string
  label?: string
  publicIp: string
}

/**
 * `state/config.json` 的可选 `tailnet` 段（architecture.md §8）。
 * 未配置时 gateway 行为与未引入 tailnet 时完全一致。
 */
export interface TailnetConfig {
  /** 设备访问的控制面 URL，如 https://control.hive.internal:8444。 */
  controlUrl: string
  /** headscale 管理 API（只监听本机），如 http://127.0.0.1:8080。 */
  apiUrl: string
  /** Bearer API key 文件路径；可相对 root。 */
  apiKeyFile: string
  /** headscale 用户名（也接受纯数字 user id）。 */
  user: string
  /** 控制面前门证书公钥钉扎（curl --pinnedpubkey）。 */
  bootstrapPin: string
  /** 控制面 TLS 用名（如 control.hive.internal）。 */
  controlHost: string
  entries: TailnetEntry[]
  /** hub 的 tailnet 地址（join.sh 等待可达）。 */
  hubTailnetUrl: string
  /** hub 证书公钥钉扎。 */
  hubPin: string
  /** bootstrap 目录中的 tailscale 包文件名，默认 tailscale.tgz。 */
  tailscalePackage: string
  /** 设备/admin key 的 acl tag；默认见 DEFAULT_*。 */
  deviceTag: string
  adminTag: string
}

export const DEFAULT_TAILNET_DEVICE_TAG = 'tag:starhive-device'
export const DEFAULT_TAILNET_ADMIN_TAG = 'tag:starhive-admin'
export const DEFAULT_TAILSCALE_PACKAGE = 'tailscale.tgz'

const PIN_PATTERN = /^sha256\/\/[A-Za-z0-9+/=]+$/
const DNS_NAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/
const ENTRY_NAME_PATTERN = /^[A-Za-z0-9_-]+$/

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function parseHttpsOrigin(raw: unknown): string | undefined {
  const value = nonEmpty(raw)
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    if (url.search !== '' || url.hash !== '') return undefined
    if (url.pathname !== '/' && url.pathname !== '') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

function parseHttpUrl(raw: unknown): string | undefined {
  const value = nonEmpty(raw)
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    if (url.search !== '' || url.hash !== '') return undefined
    return url.toString().replace(/\/$/, '')
  } catch {
    return undefined
  }
}

function isIp(value: string): boolean {
  return isIP(value) !== 0
}

function parseTailnet(raw: unknown): TailnetConfig | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const controlUrl = parseHttpsOrigin(record.controlUrl)
  const apiUrl = parseHttpUrl(record.apiUrl)
  const apiKeyFile = nonEmpty(record.apiKeyFile)
  const user = nonEmpty(record.user)
  const bootstrapPin = nonEmpty(record.bootstrapPin)
  const controlHost = nonEmpty(record.controlHost)
  const hubTailnetUrl = parseHttpsOrigin(record.hubTailnetUrl)
  const hubPin = nonEmpty(record.hubPin)
  if (
    controlUrl === undefined ||
    apiUrl === undefined ||
    apiKeyFile === undefined ||
    user === undefined ||
    bootstrapPin === undefined ||
    controlHost === undefined ||
    hubTailnetUrl === undefined ||
    hubPin === undefined ||
    !PIN_PATTERN.test(bootstrapPin) ||
    !PIN_PATTERN.test(hubPin) ||
    !DNS_NAME_PATTERN.test(controlHost) ||
    new URL(controlUrl).hostname !== controlHost
  ) {
    return undefined
  }

  if (!Array.isArray(record.entries) || record.entries.length === 0) return undefined
  const entries: TailnetEntry[] = []
  for (const item of record.entries) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const entry = item as Record<string, unknown>
    const name = nonEmpty(entry.name)
    const publicIp = nonEmpty(entry.publicIp)
    if (name === undefined || publicIp === undefined) return undefined
    if (!ENTRY_NAME_PATTERN.test(name) || !isIp(publicIp)) return undefined
    const label = nonEmpty(entry.label)
    entries.push({ name, publicIp, ...(label !== undefined ? { label } : {}) })
  }

  const tailscalePackage = nonEmpty(record.tailscalePackage) ?? DEFAULT_TAILSCALE_PACKAGE
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tailscalePackage)) return undefined
  const deviceTag = nonEmpty(record.deviceTag) ?? DEFAULT_TAILNET_DEVICE_TAG
  const adminTag = nonEmpty(record.adminTag) ?? DEFAULT_TAILNET_ADMIN_TAG
  if (!/^tag:[A-Za-z0-9_-]+$/.test(deviceTag) || !/^tag:[A-Za-z0-9_-]+$/.test(adminTag)) {
    return undefined
  }

  return {
    controlUrl,
    apiUrl,
    apiKeyFile,
    user,
    bootstrapPin,
    controlHost,
    entries,
    hubTailnetUrl,
    hubPin,
    tailscalePackage,
    deviceTag,
    adminTag,
  }
}

interface ParsedConfigFile {
  config: BrokerConfig
  publicUrl?: string
  tailnet?: TailnetConfig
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
  const tailnet = parseTailnet(record.tailnet)
  if (publicUrl !== undefined && typeof publicUrl !== 'string') return undefined
  return {
    config: parsed.data,
    ...(typeof publicUrl === 'string' && publicUrl.trim() !== ''
      ? { publicUrl: publicUrl.trim() }
      : {}),
    ...(tailnet !== undefined ? { tailnet } : {}),
  }
}

/**
 * `<root>/state/config.json` 的加载、PUT 更新与 SIGHUP 重载。
 * rev 只增不减；外部编辑缺少 rev 时自动递增，保证在线 broker 能收到 config.update。
 */
export class ConfigManager {
  private current: BrokerConfig
  private publicUrl: string | undefined
  private tailnet: TailnetConfig | undefined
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
    this.tailnet = parsed.tailnet
    return this.get()
  }

  get(): BrokerConfig {
    return { rev: this.current.rev, params: { ...stripUndefined(this.current.params) } }
  }

  /** state/config.json 中的对外地址（安装命令用），未配置返回 undefined。 */
  getPublicUrl(): string | undefined {
    return this.publicUrl
  }

  /** state/config.json 中的 tailnet 段；未配置或非法时返回 undefined。 */
  getTailnet(): TailnetConfig | undefined {
    return this.tailnet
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
    const tailnetChanged = JSON.stringify(parsed.tailnet) !== JSON.stringify(this.tailnet)
    this.tailnet = parsed.tailnet
    if (sameConfig(parsed.config, this.current) && !publicUrlChanged && !tailnetChanged) {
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
    const body = {
      ...config,
      ...(this.publicUrl === undefined ? {} : { publicUrl: this.publicUrl }),
      ...(this.tailnet === undefined ? {} : { tailnet: this.tailnet }),
    }
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
