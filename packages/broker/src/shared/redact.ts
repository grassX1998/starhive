const URL_CREDENTIALS_RE = /((?:https?|ssh|socks5h?):\/\/)([^/\s@]+)@/gi

/** 兜底抹除错误文本或日志中 URL 内嵌的用户信息/密码（如 https://user:token@host）。 */
export function redactUrlCredentials(input: string): string {
  return input.replace(URL_CREDENTIALS_RE, '$1***@')
}

/** 从 URL 字符串中提取整串与内嵌用户名/密码（含解码值），供脱敏列表使用。 */
export function extractUrlSecrets(rawUrl: string | undefined): string[] {
  if (rawUrl === undefined || rawUrl.trim().length === 0) return []
  const secrets: string[] = [rawUrl]
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username.length > 0) {
      secrets.push(parsed.username)
      try {
        secrets.push(decodeURIComponent(parsed.username))
      } catch {
        // ignore malformed percent-encoding
      }
    }
    if (parsed.password.length > 0) {
      secrets.push(parsed.password)
      try {
        secrets.push(decodeURIComponent(parsed.password))
      } catch {
        // ignore malformed percent-encoding
      }
    }
  } catch {
    // ignore unparseable url
  }
  return secrets
}

/** 在字符串或错误消息中脱敏所有非空密钥（含 URL 编码形式）。 */
export function redactSecrets(input: string, secrets: readonly (string | undefined)[]): string {
  const unique = new Set<string>()
  for (const raw of secrets) {
    if (raw === undefined || raw.length === 0) continue
    unique.add(raw)
    try {
      const encoded = encodeURIComponent(raw)
      if (encoded.length > 0) unique.add(encoded)
    } catch {
      // ignore invalid surrogate
    }
  }
  if (unique.size === 0) return input
  let output = input
  const sorted = [...unique].sort((a, b) => b.length - a.length)
  for (const secret of sorted) {
    if (output.includes(secret)) {
      output = output.split(secret).join('***')
    }
  }
  return output
}
