import { lstat, mkdir, readFile, readlink, stat, symlink, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

import {
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  isValidSkillEnvKey,
  type ChatEngine,
  type EffectiveAgentConfig,
  type ManagedEngine,
  type McpServer,
  type ProviderConfig,
  type Skill,
} from '@starhive/protocol'

import { sha256Hex } from '../../shared/naming.js'
import type { ResolvedEngineProvider, SecretValueLookup } from '../types.js'

const UNCONFIGURED_FALLBACK_MODEL = {
  name: '未配置',
  baseUrl: 'https://unused.invalid',
  keySecret: { secretId: 'unused' },
  defaultModels: {},
} as const

/** 为多 Provider（除 legacy magpie 保持旧名外）生成环境变量名。 */
export function providerEnvKey(
  providerId: string,
  engine: 'codex' | 'opencode' | 'dsh' | 'omo',
): string {
  if (providerId === 'magpie') return engine === 'opencode' ? 'MAGPIE_KEY' : 'MAGPIE_API_KEY'
  const safe = providerId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `STARHIVE_PROVIDER_KEY_${safe.length > 0 ? safe : 'CUSTOM'}`
}

/** 解析单个托管引擎生效的鉴权通道（Provider / 官方订阅）与默认模型。 */
export function resolveEngineProvider(
  config: EffectiveAgentConfig,
  engine: ManagedEngine,
): ResolvedEngineProvider {
  const resolveInput = {
    model: config.model ?? UNCONFIGURED_FALLBACK_MODEL,
    ...(config.providers !== undefined ? { providers: config.providers } : {}),
    ...(config.engineAuth !== undefined ? { engineAuth: config.engineAuth } : {}),
  }
  const providers = effectiveProvidersOf(resolveInput)
  const auth = effectiveEngineAuthOf(resolveInput)[engine]
  if (auth.mode === 'subscription') {
    return {
      mode: 'subscription',
      ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
    }
  }
  const provider =
    (auth.providerId !== undefined
      ? providers.find(item => item.id === auth.providerId)
      : undefined) ?? providers[0]
  return {
    mode: 'provider',
    ...(provider !== undefined ? { providerId: provider.id, provider } : {}),
    ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
  }
}

/** secretId → 稳定的环境变量名（只暴露名字，不暴露值）。 */
export function secretEnvName(secretId: string): string {
  const digest = sha256Hex(secretId).slice(0, 16).toUpperCase()
  return `STARHIVE_SECRET_${digest}`
}

export function mergeBuiltinMcpServers(
  userServers: readonly McpServer[],
  builtins: readonly McpServer[] | undefined,
): McpServer[] {
  if (builtins === undefined || builtins.length === 0) return [...userServers]
  const taken = new Set(userServers.map(server => server.name.toLowerCase()))
  const merged = [...userServers]
  for (const server of builtins) {
    if (taken.has(server.name.toLowerCase())) continue
    taken.add(server.name.toLowerCase())
    merged.push(server)
  }
  return merged
}

export function collectMcpSecretEnv(
  servers: readonly McpServer[],
  secrets: SecretValueLookup,
  env: Record<string, string>,
): void {
  for (const server of servers) {
    const values =
      server.transport.type === 'stdio' ? server.transport.env : server.transport.headers
    if (values === undefined) continue
    for (const value of Object.values(values)) {
      if (!('secret' in value)) continue
      const name = secretEnvName(value.secret.secretId)
      const secret = secrets(value.secret.secretId)
      if (secret !== undefined) env[name] = secret
    }
  }
}

/**
 * agentConfig.v6：收集对指定引擎启用的全部生效 Skill 配套环境变量（明文直写、密钥经 SecretValueLookup 内存注入）。
 * 多 Skill 同名键按数组顺序确定性合并，并做保留键二次防御。
 */
export function collectSkillEnv(
  skills: readonly Skill[],
  engine: ChatEngine,
  secrets: SecretValueLookup,
  env: Record<string, string>,
): void {
  for (const skill of skills) {
    if (skill.engines[engine]?.enabled !== true) continue
    if (skill.env === undefined) continue
    for (const [key, value] of Object.entries(skill.env)) {
      if (!isValidSkillEnvKey(key)) continue
      if ('literal' in value) {
        env[key] = value.literal
      } else {
        const secret = secrets(value.secret.secretId)
        if (secret !== undefined) env[key] = secret
      }
    }
  }
}

/** agentConfig.v6：提取指定引擎启用的全部生效 Skill 声明的合法环境变量名（排序去重，供 Codex 白名单放行）。 */
export function collectSkillEnvKeys(skills: readonly Skill[], engine: ChatEngine): string[] {
  const keys = new Set<string>()
  for (const skill of skills) {
    if (skill.engines[engine]?.enabled !== true) continue
    if (skill.env === undefined) continue
    for (const key of Object.keys(skill.env)) {
      if (isValidSkillEnvKey(key)) keys.add(key)
    }
  }
  return [...keys].sort()
}

export async function ensureHostSymlink(hostFile: string, linkPath: string): Promise<void> {
  const isFile = await stat(hostFile).then(
    stats => stats.isFile(),
    () => false,
  )
  if (!isFile) return
  try {
    const existing = await lstat(linkPath)
    if (existing.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath)
      if (currentTarget === hostFile) return
      await unlink(linkPath)
    } else {
      return
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(dirname(linkPath), { recursive: true, mode: 0o700 })
  await symlink(hostFile, linkPath)
}

export async function removeSymlinkIfPresent(linkPath: string): Promise<void> {
  try {
    const existing = await lstat(linkPath)
    if (existing.isSymbolicLink()) await unlink(linkPath)
  } catch {
    // ignore missing path
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export function extractJwtEmail(idToken: unknown): string | undefined {
  if (typeof idToken !== 'string') return undefined
  const parts = idToken.split('.')
  if (parts.length < 2 || parts[1] === undefined) return undefined
  try {
    const jsonText = Buffer.from(parts[1], 'base64url').toString('utf8')
    const payload: unknown = JSON.parse(jsonText)
    if (!isRecord(payload)) return undefined
    const email = payload.email
    return typeof email === 'string' && email.trim().length > 0 ? email.trim().slice(0, 120) : undefined
  } catch {
    return undefined
  }
}

/** 按目标引擎返回 Provider 的有效协议入口地址（优先引擎专属入口，缺省回退通用 baseUrl）。 */
export function resolveProviderBaseUrl(provider: ProviderConfig, engine: ManagedEngine): string {
  if (engine === 'codex') {
    return provider.openaiBaseUrl ?? provider.baseUrl
  }
  if (engine === 'dsh' || engine === 'omo') {
    const protocols = provider.protocols
    if (
      protocols !== undefined &&
      protocols.length > 0 &&
      !protocols.includes('openai-chat') &&
      !protocols.includes('openai-responses') &&
      protocols.includes('anthropic-messages')
    ) {
      return provider.anthropicBaseUrl ?? provider.baseUrl
    }
    return provider.openaiBaseUrl ?? provider.baseUrl
  }
  return provider.anthropicBaseUrl ?? provider.baseUrl
}

/**
 * 规范化 OpenAI / Codex 的 `/v1` 根地址：
 * 仅在 pathname 尚未以 `/v1` 结尾时补齐 `/v1`，避免生成 `/v1/v1` 或破坏查询参数。
 */
export function normalizeOpenAiV1BaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  try {
    const url = new URL(trimmed)
    url.hash = ''
    const cleanPath = url.pathname.replace(/\/+$/, '')
    url.pathname = cleanPath.endsWith('/v1') ? cleanPath : `${cleanPath}/v1`
    return url.toString()
  } catch {
    const clean = trimmed.replace(/\/+$/, '')
    return clean.endsWith('/v1') ? clean : `${clean}/v1`
  }
}
