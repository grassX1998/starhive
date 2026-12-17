import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, readlink, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { applyProviderProxyEnv } from '../../../shared/providerProxy.js'
import type { EngineRuntime, SendPayload } from '../../contracts.js'
import {
  isRecord,
  nonNegativeInt,
  numberField,
  previewText,
  stringField,
  truncateText,
} from '../shared/parse.js'
import { formatPrompt, resolveTaskAppendPrompt } from '../shared/prompt.js'
import { getEnvCaseInsensitive } from '../../../shared/windowsPath.js'
import { prependPathDirs } from '../shared/redactor.js'
import { dataArrayOf, type OpencodeModelRef } from './protocol.js'
import type { QueueDelivery } from './types.js'

export {
  MAX_SUMMARY_CHARS,
  buildFormAnswer,
  dataArrayOf,
  diffFiles,
  extractOpencodeErrorMessage,
  extractSubagentSessionFromInput,
  extractSubagentSessionFromMetadata,
  extractSubagentSessionFromOutput,
  hasTerminalSubagentMetadataStatus,
  isBackgroundSubagentLaunch,
  isSubagentTool,
  mapFormQuestions,
  mapPermission,
  mcpStateOf,
  modelRefOf,
  summariseTool,
  todoItemsOf,
  tokenUsageOf,
  toolOutputOf,
  toolPresentation,
  usageTurnOf,
  type ExtractedSessionMessage,
  type FormMapping,
  type OpencodeFileDiff,
  type OpencodeModelRef,
  type OpencodeTokenUsage,
  type PermissionChoice,
  type ToolPresentation,
} from './protocol.js'

export {
  isRecord,
  nonNegativeInt as nonNegativeIntField,
  numberField,
  stringField,
  truncateText as truncate,
}
export { formatPrompt }

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = 256): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

const OPENCODE_DEFAULT_TITLE_RE =
  /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** 旧版适配器创建会话时误传的固定标题；它会抑制 OpenCode 自动生成会话标题。 */
export const OPENCODE_LEGACY_PLACEHOLDER_TITLE = 'starhive'

/** 归一化 OpenCode 会话标题：忽略空白、旧版占位符 `'starhive'` 与默认时间戳标题。 */
export function normalizeOpencodeSessionTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().slice(0, 200)
  if (trimmed.length === 0) return undefined
  if (trimmed === OPENCODE_LEGACY_PLACEHOLDER_TITLE) return undefined
  if (OPENCODE_DEFAULT_TITLE_RE.test(trimmed)) return undefined
  return trimmed
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('failed to allocate a local port'))
      })
    })
  })
}

export function buildOpencodePromptBody(
  payload: SendPayload,
  delivery?: QueueDelivery,
): Record<string, unknown> {
  const text = payload.text
  const attachments = payload.attachments ?? []
  // 图片走 PromptInput.files（file:// URI，由 opencode 自行读取并按 MIME 识别为图片）。
  const files: Array<Record<string, unknown>> = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image') continue
    files.push({ uri: pathToFileURL(attachment.path).href, name: basename(attachment.path) })
  }
  for (const mention of payload.mentions ?? []) {
    const range =
      mention.startLine !== undefined
        ? `#L${mention.startLine}${mention.endLine !== undefined ? `-${mention.endLine}` : ''}`
        : ''
    const token = `@${mention.path}${range}`
    const index = text.indexOf(token)
    files.push({
      uri: pathToFileURL(mention.path).href,
      name: basename(mention.path),
      ...(mention.startLine !== undefined
        ? { description: `第 ${mention.startLine}-${mention.endLine ?? mention.startLine} 行` }
        : {}),
      ...(index >= 0 ? { mention: { start: index, end: index + token.length, text: token } } : {}),
    })
  }
  return {
    text: formatPrompt(
      text,
      attachments.filter(attachment => attachment.kind !== 'image'),
      'opencode',
    ),
    ...(files.length > 0 ? { files } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    ...(payload.clientMessageId !== undefined
      ? { metadata: { clientMessageId: payload.clientMessageId } }
      : {}),
  }
}

export function previewOf(text: string): string {
  return previewText(text, 500, 'ellipsis')
}

export function isGitWorktree(cwd: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      { cwd, timeout: 2_000, windowsHide: true },
      (error, stdout) => {
        resolve(error === null && stdout.trim() === 'true')
      },
    )
  })
}

export function buildOpencodeModelRef(
  rawModel: string,
  variant: string | undefined,
  runtime: EngineRuntime | null,
): OpencodeModelRef {
  if (runtime?.authMode === 'subscription') {
    const slash = rawModel.indexOf('/')
    if (slash > 0) {
      const providerID = rawModel.slice(0, slash)
      const id = rawModel.slice(slash + 1)
      return {
        id,
        providerID,
        ...(variant !== undefined ? { variant } : {}),
      }
    }
    return {
      id: rawModel,
      ...(variant !== undefined ? { variant } : {}),
    }
  }
  return {
    id: rawModel,
    providerID: runtime?.providerId ?? 'magpie',
    ...(variant !== undefined ? { variant } : {}),
  }
}

export function buildOpencodeCreateSessionBody(
  cwd: string,
  agent: string,
  runtime: EngineRuntime,
): Record<string, unknown> {
  const initialModel =
    runtime.model !== undefined ? buildOpencodeModelRef(runtime.model, undefined, runtime) : null
  return {
    location: { directory: cwd },
    agent,
    ...(initialModel !== null
      ? {
          model: {
            id: initialModel.id,
            ...(initialModel.providerID !== undefined
              ? { providerID: initialModel.providerID }
              : {}),
          },
        }
      : {}),
  }
}

export function parseOpencodeModelLimits(raw: unknown): Map<string, number> {
  const limits = new Map<string, number>()
  for (const item of dataArrayOf(raw)) {
    if (!isRecord(item)) continue
    const id = stringField(item.id)
    if (id === undefined) continue
    const providerID = stringField(item.providerID)
    const limit = isRecord(item.limit) ? numberField(item.limit.context) : undefined
    if (limit === undefined || limit <= 0) continue
    const context = Math.trunc(limit)
    limits.set(id, context)
    if (providerID !== undefined) limits.set(`${providerID}/${id}`, context)
  }
  return limits
}

export function lookupOpencodeModelLimit(
  limits: ReadonlyMap<string, number>,
  model: OpencodeModelRef | null,
): number | undefined {
  if (model === null) return undefined
  if (model.providerID !== undefined) {
    const byProvider = limits.get(`${model.providerID}/${model.id}`)
    if (byProvider !== undefined) return byProvider
  }
  return limits.get(model.id)
}

export async function syncOpencodeSubscriptionAuth(
  dataDir: string,
  hostDataHome: string,
  enabled: boolean,
): Promise<void> {
  const linkPath = join(dataDir, 'opencode', 'auth.json')
  if (!enabled) {
    try {
      const st = await lstat(linkPath)
      if (st.isSymbolicLink()) await unlink(linkPath)
    } catch {
      // ignore
    }
    return
  }
  const hostAuth = join(hostDataHome, 'opencode', 'auth.json')
  const exists = await stat(hostAuth).then(
    s => s.isFile(),
    () => false,
  )
  if (!exists) return
  try {
    const st = await lstat(linkPath)
    if (st.isSymbolicLink()) {
      const target = await readlink(linkPath)
      if (target === hostAuth) return
      await unlink(linkPath)
    } else {
      return
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(dirname(linkPath), { recursive: true, mode: 0o700 })
  await symlink(hostAuth, linkPath)
}

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
] as const

/** 在 Task 会话中按需生成含交付引导与/或项目只读记忆索引的临时 opencode.json。 */
export async function prepareOpencodeTaskConfig(
  runtime: EngineRuntime,
  tempDir: string,
): Promise<string | undefined> {
  const brief = resolveTaskAppendPrompt(runtime)
  if (brief === undefined) return undefined
  const briefPath = join(tempDir, 'task-delivery.md')
  await writeFile(briefPath, `${brief}\n`, { encoding: 'utf8', mode: 0o600 })
  let baseConfig: Record<string, unknown> = {}
  try {
    const raw = await readFile(join(runtime.configDir, 'opencode.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) baseConfig = { ...parsed }
  } catch {
    // 源配置不存在或非 JSON 时仍生成最小覆写配置
  }
  const existing = Array.isArray(baseConfig.instructions)
    ? baseConfig.instructions.filter((item): item is string => typeof item === 'string')
    : []
  baseConfig.instructions = existing.includes(briefPath) ? existing : [...existing, briefPath]
  const configPath = join(tempDir, 'opencode.json')
  await writeFile(configPath, `${JSON.stringify(baseConfig, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  return configPath
}

export function buildOpencodeSpawnEnv(params: {
  runtime: EngineRuntime
  tempDir: string
  storageDir: string
  dataDir: string
  cacheDir: string
  serverPassword: string
  planEnv?: Partial<Record<string, string>>
  configFile?: string
}): NodeJS.ProcessEnv {
  const { runtime, tempDir, storageDir, dataDir, cacheDir, serverPassword, planEnv, configFile } = params
  const proxyEnv: Record<string, string> = {}
  for (const name of PROXY_ENV_KEYS) {
    const value = process.env[name]
    if (value !== undefined && value.length > 0) proxyEnv[name] = value
  }
  const basePath = getEnvCaseInsensitive(process.env, 'PATH') ?? '/usr/local/bin:/usr/bin:/bin'
  const mergedPath = prependPathDirs(basePath, runtime.extraPathDirs) ?? basePath
  const env: NodeJS.ProcessEnv = {
    PATH: mergedPath,
    ...(process.env.LANG !== undefined ? { LANG: process.env.LANG } : {}),
    ...(process.env.SHELL !== undefined ? { SHELL: process.env.SHELL } : {}),
    ...proxyEnv,
    ...runtime.env,
    ...planEnv,
    HOME: join(tempDir, 'home'),
    TMPDIR: join(tempDir, 'tmp'),
    XDG_CONFIG_HOME: join(storageDir, 'config'),
    XDG_DATA_HOME: dataDir,
    XDG_STATE_HOME: join(storageDir, 'state'),
    XDG_CACHE_HOME: cacheDir,
    OPENCODE_CONFIG_DIR: runtime.configDir,
    OPENCODE_CONFIG: configFile ?? join(runtime.configDir, 'opencode.json'),
    OPENCODE_DB: join(storageDir, 'state', 'opencode.db'),
    OPENCODE_SERVER_PASSWORD: serverPassword,
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FILEWATCHER: '1',
  }
  applyProviderProxyEnv(env, {
    ...runtime,
    extraNoProxyEntries: ['127.0.0.1', 'localhost', '::1', '100.64.0.0/10'],
  })
  return env
}
