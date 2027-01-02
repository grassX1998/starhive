import { randomUUID } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { AGY_FORCE_FILE_STORAGE_ENV, shouldForceAgyFileStorage } from '../../../shared/agyAuth.js'
import { isRecord } from '../shared/parse.js'

/** 启动 `agy` 前必须从宿主机环境剥离的 Google/Vertex/AGY 污染变量（对齐 still.fail `agy_scrubbed`）。 */
export const AGY_SCRUBBED_HOST_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'AGY_ADC_AUTH',
  'AGY_ACCOUNT',
] as const

/** Antigravity CLI 禁用后台自更新的环境变量名与精确值（必须为 `'true'`）。 */
export const AGY_DISABLE_AUTO_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE'
export const AGY_DISABLE_AUTO_UPDATE_VALUE = 'true'

/** Antigravity CLI 隔离 `.gemini` 目录的环境变量名（与 `--gemini-dir` 协同隔离多账号）。 */
export const AGY_GEMINI_DIR_ENV = 'ANTIGRAVITY_GEMINI_DIR'

/** 防无头环境弹出浏览器的固定 SSH_CLIENT 标记。 */
export const AGY_HEADLESS_SSH_CLIENT = '127.0.0.1 0 0'

/** 支持 lazy MCP 工具折叠的最低 Antigravity CLI 版本（SemVer `>= 1.5.26`）。 */
export const AGY_LAZY_MCP_MIN_VERSION = '1.5.26'

/** `--log-file` 结构化诊断默认读取尾部字节上限（64 KiB）。 */
export const AGY_DIAG_LOG_TAIL_BYTES = 64 * 1024

/**
 * 清除宿主机环境中的 Google/Vertex/AGY 凭证与账号变量，返回净化后的新环境变量对象。
 */
export function scrubAgyHostEnv(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  for (const key of AGY_SCRUBBED_HOST_ENV_KEYS) {
    delete next[key]
  }
  return next
}

/** 构造加固后的 agy 子进程环境变量（宿主机 scrub + 禁自更新 + 无头 SSH_CLIENT + 多账号隔离目录 + 文件凭据）。 */
export async function buildAgyRuntimeEnv(input: {
  baseEnv?: Readonly<NodeJS.ProcessEnv>
  runtimeEnv: Readonly<Record<string, string>>
  planEnv: Readonly<Record<string, string>>
  fallbackHome: string
  platform?: NodeJS.Platform
  /** 可选：账号隔离的 `.gemini` 目录（存在时注入 `ANTIGRAVITY_GEMINI_DIR` 并强制文件凭据存储）。 */
  geminiDir?: string
}): Promise<{ env: NodeJS.ProcessEnv; home: string }> {
  const env: NodeJS.ProcessEnv = {
    ...scrubAgyHostEnv(input.baseEnv ?? process.env),
    ...input.runtimeEnv,
    ...input.planEnv,
    [AGY_DISABLE_AUTO_UPDATE_ENV]: AGY_DISABLE_AUTO_UPDATE_VALUE,
    SSH_CLIENT: AGY_HEADLESS_SSH_CLIENT,
  }
  const home = env.HOME ?? input.fallbackHome
  const trimmedGeminiDir = input.geminiDir?.trim()
  if (trimmedGeminiDir !== undefined && trimmedGeminiDir.length > 0) {
    env[AGY_GEMINI_DIR_ENV] = resolve(trimmedGeminiDir)
    env[AGY_FORCE_FILE_STORAGE_ENV] = '1'
  } else if (await shouldForceAgyFileStorage(home, env, input.platform)) {
    env[AGY_FORCE_FILE_STORAGE_ENV] = '1'
  }
  return { env, home }
}

/** 生成单进程独立的 `--log-file` 临时路径。 */
export function createAgyLogFilePath(stateDir?: string): string {
  const dir = stateDir !== undefined && stateDir.trim().length > 0 ? stateDir.trim() : tmpdir()
  return join(dir, `starhive-agy-acp-${process.pid}-${randomUUID()}.log`)
}

/** 安全删除单进程临时 `--log-file`（静默忽略不存在或权限错误）。 */
export async function cleanupAgyLogFile(logFilePath: string | undefined): Promise<void> {
  if (logFilePath === undefined || logFilePath.length === 0) return
  await rm(logFilePath, { force: true }).catch(() => undefined)
}

/** 读取 `--log-file` 尾部最多 `maxBytes`（默认 64 KiB），文件不存在或为空时返回空串。 */
export async function readAgyLogTail(
  logFilePath: string | undefined,
  maxBytes: number = AGY_DIAG_LOG_TAIL_BYTES,
): Promise<string> {
  if (logFilePath === undefined || logFilePath.length === 0) return ''
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(logFilePath, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0) return ''
    const length = Math.min(info.size, Math.max(1, maxBytes))
    const position = Math.max(0, info.size - length)
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, position)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return ''
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export type AgyStartupDiagnosisCode =
  | 'agy_diag_list_experiments'
  | 'agy_diag_server_states'
  | 'agy_diag_googleapis_dial'

export interface AgyStartupDiagnosis {
  code: AgyStartupDiagnosisCode
  kind: 'network' | 'auth' | 'engine'
  message: string
}

const LIST_EXPERIMENTS_RE = /Failed to poll ListExperiments/i
const WRITE_SERVER_STATES_RE = /Failed to write server states/i
const GOOGLEAPIS_HOST_RE = /\b[a-z0-9.-]*googleapis\.com\b/i
const NETWORK_DIAL_FAILURE_RE =
  /dial tcp|connection refused|connection reset|i\/o timeout|no such host|tls handshake|context deadline exceeded|eof\b|connect:|network is unreachable|proxyconnect/i

/**
 * 从 `--log-file` 尾部日志中做结构化启动诊断：
 * 1. `Failed to poll ListExperiments`（Google 账号 Mendel/CCPA 实验拉取失败）
 * 2. `Failed to write server states`（懒加载 MCP 状态写盘失败，降级全量加载）
 * 3. `googleapis.com` 拨号/连接失败（逐行严格限定包含 `googleapis.com`，绝不把用户自配 MCP 失败误判为模型服务不可达）
 */
export function diagnoseAgyStartupLog(logText: string): AgyStartupDiagnosis | null {
  if (logText.trim().length === 0) return null
  if (LIST_EXPERIMENTS_RE.test(logText)) {
    return {
      code: 'agy_diag_list_experiments',
      kind: 'auth',
      message:
        'Antigravity 启动日志检测到 ListExperiments 拉取失败（Google 账号实验配置/代理受限），可能导致模型目录为空或握手异常；请检查本机代理与账号订阅状态后重试。',
    }
  }
  const lines = logText.split(/\r?\n/)
  const hasGoogleApisDialFailure = lines.some(
    line => GOOGLEAPIS_HOST_RE.test(line) && NETWORK_DIAL_FAILURE_RE.test(line),
  )
  if (hasGoogleApisDialFailure) {
    return {
      code: 'agy_diag_googleapis_dial',
      kind: 'network',
      message:
        'Antigravity 启动日志检测到访问 googleapis.com 网络拨号失败，请检查代理设置与出网连通性后重试。',
    }
  }
  if (WRITE_SERVER_STATES_RE.test(logText)) {
    return {
      code: 'agy_diag_server_states',
      kind: 'engine',
      message:
        'Antigravity 启动日志检测到 MCP 状态写盘失败（Failed to write server states），引擎已降级为全量加载工具；请检查 ~/.gemini 目录权限与磁盘空间。',
    }
  }
  return null
}

/** 从 ACP `initialize` 响应中提取 `agentInfo.version`。 */
export function parseAgyAgentVersion(init: unknown): string | undefined {
  if (!isRecord(init) || !isRecord(init.agentInfo)) return undefined
  const raw = init.agentInfo.version
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed.slice(0, 64) : undefined
}

function parseSemverCore(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(version.trim())
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 严格 SemVer 比较：判定 `agentInfo.version` 是否 `>= 1.5.26`（支持 lazy MCP 工具折叠）。 */
export function supportsAgyLazyMcp(version: string | undefined): boolean {
  if (version === undefined) return false
  const parsed = parseSemverCore(version)
  if (parsed === null) return false
  const min = parseSemverCore(AGY_LAZY_MCP_MIN_VERSION)!
  if (parsed[0] !== min[0]) return parsed[0] > min[0]
  if (parsed[1] !== min[1]) return parsed[1] > min[1]
  return parsed[2] >= min[2]
}
