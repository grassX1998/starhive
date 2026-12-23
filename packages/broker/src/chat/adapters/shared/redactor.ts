import { delimiter } from 'node:path'

import type { ChatToolDetail } from '@starhive/protocol'

import { dedupePathDirs, mergePathIntoEnv, splitWindowsPathEntries } from '../../../shared/windowsPath.js'
import type { AdapterEvent } from '../../contracts.js'

/** 代理类环境变量名：值可能是局域网 URL，不应作为密钥脱敏目标以免误伤日志。 */
export const PROXY_ENV_NAMES: ReadonlySet<string> = new Set([
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'no_proxy',
  'NO_PROXY',
  'all_proxy',
  'ALL_PROXY',
])

/** Starhive 会话非敏感元数据环境变量：路径/ID/模式等永不当作密钥脱敏（注意：不含 *_TOKEN / *_SECRET / *_KEY）。 */
export const NON_SECRET_STARHIVE_ENV_NAMES: ReadonlySet<string> = new Set([
  'STARHIVE_CHAT_ID',
  'STARHIVE_PLAN_DIR',
  'STARHIVE_PLAN_FILE',
  'STARHIVE_TASKS_FILE',
  'STARHIVE_TASK_IPC',
  'STARHIVE_SUBTASK_PARENT',
  'STARHIVE_TASK_MODE',
  'STARHIVE_TASK_INTENT',
  'STARHIVE_TASK_WORKSPACE_MODE',
  'STARHIVE_TASK_VCS',
  'STARHIVE_TASK_BRANCH',
  'STARHIVE_TASK_BASE_BRANCH',
  'STARHIVE_TASK_BASE_COMMIT',
  'STARHIVE_TASK_DETACHED_READONLY',
  'STARHIVE_TASK_INPLACE_BRANCH',
  'STARHIVE_TASK_DEFAULT_BRANCH',
  'STARHIVE_TASK_INPLACE_DETACHED',
  'STARHIVE_TASK_INPLACE_BEHIND',
  'STARHIVE_TASK_INPLACE_DIRTY',
  'STARHIVE_TASK_DELIVERY_MODE',
  'STARHIVE_TASK_DELIVERY_POLICY_MODE',
  'STARHIVE_TASK_SCM_BOUND',
  'STARHIVE_TASK_DELIVERY_PROMPT',
  'STARHIVE_TASK_BRIDGE_SOCKET',
  'STARHIVE_SUDO_BRIDGE_SOCKET',
  'STARHIVE_SUDOD_SOCKET',
  'STARHIVE_SUPERVISOR',
  'STARHIVE_BROKER_VERSION',
  'STARHIVE_AGY_BRAIN_ROOT',
])

const EXPLICIT_SECRET_ENV_PREFIXES = ['STARHIVE_SECRET_', 'STARHIVE_PROVIDER_KEY_'] as const
const NON_SECRET_ENV_SUFFIX_RE =
  /(?:_SOCK|_SOCKET|_PATH|_DIR|_FILE|_HOST|_PORT|_MODE|_VERSION|_NAME|_ID|_BRANCH|_VCS)$/i
const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|MASTER_?KEY|APP_?KEY|PROVIDER_?KEY|KEY|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN|ID_?TOKEN|SESSION_?TOKEN|BEARER_?TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL|CREDENTIALS|AUTHORIZATION|COOKIE|PAT)(?:$|_)/i

/** 判断环境变量名是否为显式密钥/凭据变量，避免将 worktree 等普通元数据值误判为密钥。 */
export function isSecretEnvName(name: string): boolean {
  if (NON_SECRET_STARHIVE_ENV_NAMES.has(name) || PROXY_ENV_NAMES.has(name)) return false
  if (EXPLICIT_SECRET_ENV_PREFIXES.some(prefix => name.startsWith(prefix))) return true
  if (NON_SECRET_ENV_SUFFIX_RE.test(name)) return false
  return SECRET_ENV_NAME_RE.test(name)
}

/** 把额外目录安全地前置到 PATH（去重且不覆盖原 PATH；Windows 下大小写不敏感去重）。 */
export function prependPathDirs(
  currentPath: string | undefined,
  extraDirs: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (extraDirs === undefined || extraDirs.length === 0) return currentPath
  const isWin = platform === 'win32'
  const sep = isWin ? ';' : delimiter
  const existing = isWin
    ? splitWindowsPathEntries(currentPath)
    : (currentPath ?? '').split(sep).filter(Boolean)
  return dedupePathDirs([...extraDirs, ...existing], platform).join(sep)
}

/** 原地把额外 PATH 目录前置到目标环境变量对象（无额外目录时无副作用；Windows 下归一化 Path/PATH）。 */
export function applyExtraPathDirs(
  env: NodeJS.ProcessEnv,
  extraDirs: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): void {
  if (extraDirs === undefined || extraDirs.length === 0) return
  const merged = mergePathIntoEnv(env, platform, extraDirs, { prepend: true })
  if (platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path' && key !== 'PATH') delete env[key]
    }
  }
  if (merged.PATH !== undefined) env.PATH = merged.PATH
}

const DEFAULT_MIN_SECRET_LENGTH = 8
const NO_PROXY_ENV_NAMES: ReadonlySet<string> = new Set(['no_proxy', 'NO_PROXY'])

/** 从含认证信息的 URL（如 `http://user:pass@proxy:8080`）提取整串与内嵌凭据子串。 */
function extractUrlCredentialSecrets(raw: string, out: Set<string>, minLength: number): void {
  if (!raw.includes('://') || !raw.includes('@')) return
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return
  }
  if (parsed.password.length === 0) return
  out.add(raw)
  const rawUserPass = `${parsed.username}:${parsed.password}`
  out.add(`${rawUserPass}@`)
  if (rawUserPass.length >= 4) out.add(rawUserPass)
  if (parsed.password.length >= minLength) out.add(parsed.password)
  try {
    const decodedPass = decodeURIComponent(parsed.password)
    const decodedUser = decodeURIComponent(parsed.username)
    const decodedUserPass = `${decodedUser}:${decodedPass}`
    out.add(`${decodedUserPass}@`)
    if (decodedUserPass.length >= 4) out.add(decodedUserPass)
    if (decodedPass.length >= minLength) out.add(decodedPass)
  } catch {
    // 非法百分号编码时保留原始形式即可。
  }
}

/**
 * 统一构造密钥脱敏列表：仅按显式密钥变量名/特征模式采集敏感环境变量值（默认 >= 8 字符），
 * 跳过全部非敏感 Starhive 元数据变量，对代理环境变量与任意含密码 URL 始终提取其中的认证凭据子串，
 * 去重并按长度降序排列，避免普通词（如 worktree）被误伤，也避免短串先匹配导致长密钥截断残留。
 */
export function collectSecretValues(
  env: Readonly<Record<string, string>>,
  extraSecrets: readonly string[] = [],
  options: {
    minLength?: number
    skipProxyEnv?: boolean
    proxyUrls?: readonly (string | undefined)[]
  } = {},
): string[] {
  const minLength = options.minLength ?? DEFAULT_MIN_SECRET_LENGTH
  const skipProxy = options.skipProxyEnv ?? true
  const unique = new Set<string>()
  for (const [name, value] of Object.entries(env)) {
    if (NON_SECRET_STARHIVE_ENV_NAMES.has(name)) continue
    if (PROXY_ENV_NAMES.has(name)) {
      if (!NO_PROXY_ENV_NAMES.has(name)) {
        extractUrlCredentialSecrets(value, unique, minLength)
      }
      if (!skipProxy && value.length >= minLength) unique.add(value)
      continue
    }
    extractUrlCredentialSecrets(value, unique, minLength)
    if (isSecretEnvName(name) && value.length >= minLength) unique.add(value)
  }
  for (const value of extraSecrets) {
    if (value.length >= minLength) unique.add(value)
    extractUrlCredentialSecrets(value, unique, minLength)
  }
  for (const proxyUrl of options.proxyUrls ?? []) {
    if (proxyUrl !== undefined && proxyUrl.length > 0) {
      extractUrlCredentialSecrets(proxyUrl, unique, minLength)
    }
  }
  return [...unique].sort((left, right) => right.length - left.length)
}

/** 用降序密钥表脱敏文本，绝不把注入环境的密钥泄露到事件或日志中。 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text
  for (const secret of secrets) {
    if (secret.length === 0) continue
    result = result.split(secret).join('[REDACTED]')
  }
  return result
}

export interface RedactionAnomaly {
  reason: 'path_field_redacted' | 'suspicious_secret_value'
  field?: 'path' | 'cwd'
  summary: string
}

const COMMON_PATH_WORDS: ReadonlySet<string> = new Set([
  'worktree',
  'worktrees',
  'workspace',
  'packages',
  'starhive',
  'projects',
  'documents',
  'downloads',
  'desktop',
  'node_modules',
  'localhost',
  'applications',
  'library',
  'appdata',
  'program files',
])
const PATH_LIKE_SECRET_RE = /^(?:\/|~\/|[A-Za-z]:[\\/])/
const PATH_SENSITIVE_DETAIL_FIELDS = new Set(['path', 'cwd'])

/**
 * 检测候选密钥表中是否混入常见路径词、绝对路径或工作区路径子串（绝不回显任何密钥值或路径原文）。
 */
export function detectSuspiciousSecretValues(
  secrets: readonly string[],
  workspaceCwd?: string,
): RedactionAnomaly[] {
  const normCwd = workspaceCwd?.trim().replace(/\\/g, '/').toLowerCase() ?? ''
  const seen = new Set<string>()
  const out: RedactionAnomaly[] = []
  const push = (summary: string): void => {
    if (seen.has(summary)) return
    seen.add(summary)
    out.push({ reason: 'suspicious_secret_value', summary })
  }
  for (const raw of secrets) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const lower = trimmed.toLowerCase()
    if (COMMON_PATH_WORDS.has(lower)) {
      push('suspicious_secret_value:common_path_word')
      continue
    }
    if (!trimmed.includes('://') && PATH_LIKE_SECRET_RE.test(trimmed)) {
      push('suspicious_secret_value:path_like_secret')
      continue
    }
    if (normCwd.length >= 4) {
      const normSecret = lower.replace(/\\/g, '/')
      if (normSecret.length >= 4 && normCwd.includes(normSecret)) {
        push('suspicious_secret_value:workspace_path_overlap')
      }
    }
  }
  return out
}

/** 脱敏 `ChatToolDetail` 中的全部字符串字段（命令、URL、查询词、描述等），路径字段被替换时触发结构化告警。 */
export function redactToolDetail(
  detail: ChatToolDetail,
  redact: (text: string) => string,
  onAnomaly?: (anomaly: RedactionAnomaly) => void,
): ChatToolDetail {
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(detail)) {
    if (typeof value === 'string') {
      const redacted = redact(value)
      if (onAnomaly !== undefined && PATH_SENSITIVE_DETAIL_FIELDS.has(key) && redacted !== value) {
        const field = key as 'path' | 'cwd'
        onAnomaly({
          reason: 'path_field_redacted',
          field,
          summary: `tool_call.detail.${field} redacted`,
        })
      }
      next[key] = redacted
    } else {
      next[key] = value
    }
  }
  return next as ChatToolDetail
}

/** 统一脱敏适配器发出的文本、思考、补丁、交互、待办、工具调用/输出与错误事件，防止泄漏密钥与代理凭据。 */
export function redactAdapterEvent(
  event: AdapterEvent,
  redact: (text: string) => string,
  onAnomaly?: (anomaly: RedactionAnomaly) => void,
): AdapterEvent {
  if (event.type === 'tool_call') {
    return {
      ...event,
      summary: redact(event.summary),
      ...(event.input !== undefined ? { input: redact(event.input) } : {}),
      ...(event.output !== undefined ? { output: redact(event.output) } : {}),
      ...(event.detail !== undefined
        ? { detail: redactToolDetail(event.detail, redact, onAnomaly) }
        : {}),
    }
  }
  if (event.type === 'tool_output') {
    return { ...event, text: redact(event.text) }
  }
  if (event.type === 'error' || event.type === 'notice') {
    return { ...event, message: redact(event.message) }
  }
  if (
    event.type === 'text_delta' ||
    event.type === 'assistant_message' ||
    event.type === 'reasoning_delta'
  ) {
    return { ...event, text: redact(event.text) }
  }
  if (event.type === 'file_diff') {
    return event.patch !== undefined ? { ...event, patch: redact(event.patch) } : event
  }
  if (event.type === 'approval') {
    return {
      ...event,
      summary: redact(event.summary),
      ...(event.target !== undefined ? { target: redact(event.target) } : {}),
      ...(event.command !== undefined ? { command: redact(event.command) } : {}),
      ...(event.proposal !== undefined
        ? {
            proposal: {
              ...event.proposal,
              ...(event.proposal.patch !== undefined ? { patch: redact(event.proposal.patch) } : {}),
              ...(event.proposal.preview !== undefined
                ? { preview: redact(event.proposal.preview) }
                : {}),
            },
          }
        : {}),
      ...(event.plan !== undefined
        ? { plan: { ...event.plan, text: redact(event.plan.text) } }
        : {}),
    }
  }
  if (event.type === 'question') {
    return {
      ...event,
      questions: event.questions.map(q => ({
        ...q,
        ...(q.header !== undefined ? { header: redact(q.header) } : {}),
        question: redact(q.question),
        options: q.options.map(opt => ({
          ...opt,
          value: redact(opt.value),
          label: redact(opt.label),
          ...(opt.description !== undefined ? { description: redact(opt.description) } : {}),
        })),
      })),
    }
  }
  if (event.type === 'todo') {
    return {
      ...event,
      items: event.items.map(item => ({ ...item, text: redact(item.text) })),
    }
  }
  if (event.type === 'title') {
    return { ...event, title: redact(event.title) }
  }
  return event
}

/**
 * 适配器统一脱敏发射器：脱敏事件并在命中路径字段脱敏或可疑密钥表时发出节流/去重的 `redaction_anomaly` notice。
 */
export function createRedactedEventEmitter(
  push: (event: AdapterEvent) => void,
  redact: (text: string) => string,
): {
  emit: (event: AdapterEvent) => void
  checkSecrets: (secrets: readonly string[], workspaceCwd?: string) => void
  reset: () => void
} {
  const emittedKeys = new Set<string>()
  const emitAnomaly = (anomaly: RedactionAnomaly): void => {
    const key = `${anomaly.reason}:${anomaly.field ?? anomaly.summary}`
    if (emittedKeys.has(key)) return
    emittedKeys.add(key)
    push({
      type: 'notice',
      level: 'warn',
      code: 'redaction_anomaly',
      message: `脱敏异常告警（${anomaly.reason}）：${anomaly.summary}`,
    })
  }
  return {
    emit(event: AdapterEvent): void {
      if (event.type === 'notice' && event.code === 'redaction_anomaly') {
        push(event)
        return
      }
      const anomalies: RedactionAnomaly[] = []
      push(redactAdapterEvent(event, redact, a => anomalies.push(a)))
      for (const anomaly of anomalies) emitAnomaly(anomaly)
    },
    checkSecrets(secrets: readonly string[], workspaceCwd?: string): void {
      for (const anomaly of detectSuspiciousSecretValues(secrets, workspaceCwd)) {
        emitAnomaly(anomaly)
      }
    },
    reset(): void {
      emittedKeys.clear()
    },
  }
}
