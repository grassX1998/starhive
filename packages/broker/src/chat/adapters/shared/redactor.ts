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

/** Starhive 会话非敏感元数据环境变量：路径/ID 永不当作密钥脱敏。 */
export const NON_SECRET_STARHIVE_ENV_NAMES: ReadonlySet<string> = new Set([
  'STARHIVE_CHAT_ID',
  'STARHIVE_PLAN_DIR',
  'STARHIVE_PLAN_FILE',
  'STARHIVE_TASKS_FILE',
  'STARHIVE_TASK_IPC',
  'STARHIVE_SUBTASK_PARENT',
])

const DEFAULT_MIN_SECRET_LENGTH = 8

/**
 * 统一构造密钥脱敏列表：过滤代理变量、非敏感 Starhive 路径变量与过短值（默认 >= 8 字符），
 * 去重并按长度降序排列，避免短值误伤普通报错文本，也避免短串先匹配导致长密钥截断残留。
 */
export function collectSecretValues(
  env: Readonly<Record<string, string>>,
  extraSecrets: readonly string[] = [],
  options: { minLength?: number; skipProxyEnv?: boolean } = {},
): string[] {
  const minLength = options.minLength ?? DEFAULT_MIN_SECRET_LENGTH
  const skipProxy = options.skipProxyEnv ?? true
  const unique = new Set<string>()
  for (const [name, value] of Object.entries(env)) {
    if (NON_SECRET_STARHIVE_ENV_NAMES.has(name)) continue
    if (skipProxy && PROXY_ENV_NAMES.has(name)) continue
    if (value.length >= minLength) unique.add(value)
  }
  for (const value of extraSecrets) {
    if (value.length >= minLength) unique.add(value)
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
