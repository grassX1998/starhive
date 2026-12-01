import type { EngineName } from '@starhive/protocol'

const ANSI_OSC8_RE = /\x1b]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)/g
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_ESC2_RE = /\x1b[@-Z\\-_]/g

export function stripAnsi(raw: string): string {
  return raw
    .replace(ANSI_OSC8_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC2_RE, '')
}

/** 从包含 OSC-8 超链接与普通文本的原始 PTY 输出中提取所有 https URL。 */
export function extractHttpsUrls(raw: string): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string): void => {
    const cleaned = candidate.trim().replace(/[),.;]+$/, '')
    if (!/^https:\/\/\S+$/i.test(cleaned)) return
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol !== 'https:') return
      const normalized = parsed.toString()
      if (!seen.has(normalized)) {
        seen.add(normalized)
        urls.push(normalized)
      }
    } catch {
      // ignore malformed URL
    }
  }

  for (const match of raw.matchAll(ANSI_OSC8_RE)) {
    if (match[1]) add(match[1])
  }

  const plain = stripAnsi(raw)
  // 兼容 TUI 折行（例如 agy 会在 80~200 列处将超长 Google OAuth URL 折成多行，续行前有空格）。
  const lines = plain.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const startIdx = line.indexOf('https://')
    if (startIdx < 0) continue
    let joined = line.slice(startIdx).trim()
    if (!/\s/.test(joined)) {
      let j = i + 1
      while (j < lines.length) {
        const nextTrimmed = (lines[j] ?? '').trim()
        if (
          nextTrimmed.length === 0 ||
          /\s/.test(nextTrimmed) ||
          !/^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/.test(nextTrimmed)
        ) {
          break
        }
        if (/^[A-Z0-9]{4,5}-[A-Z0-9]{4,6}$/.test(nextTrimmed)) break
        if (/^https?:\/\//i.test(nextTrimmed)) break
        if (joined.includes('?') || /[&=_%+]/.test(nextTrimmed) || nextTrimmed.length >= 16) {
          joined += nextTrimmed
          j += 1
          continue
        }
        break
      }
    }
    const token = joined.split(/\s+/)[0]
    if (token !== undefined) add(token)
  }

  return urls
}

/** 从终端输出提取一次性设备码（如 Codex `55RE-U8ULF`、OpenCode `JWBP-HHJW`）。 */
export function extractDeviceCode(raw: string): string | undefined {
  const plain = stripAnsi(raw)
  const explicit =
    /(?:Enter code|one-time code[^:\n]*|user[_ ]code)\s*[:：]?\s*\r?\n?\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/i.exec(
      plain,
    )
  if (explicit?.[1] !== undefined) return explicit[1].toUpperCase()

  const lines = plain.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.replace(/^[│●◆◇•\s]+/, '').trim()
    if (/^[A-Z0-9]{4,5}-[A-Z0-9]{4,6}$/.test(trimmed)) {
      return trimmed
    }
  }
  return undefined
}

/** 从 OAuth URL 的 `redirect_uri` 查询参数提取本地回环回调端口（仅限 localhost / 127.0.0.1）。 */
export function extractLocalCallbackPort(urlStr: string): number | undefined {
  try {
    const parsed = new URL(urlStr)
    const redirectUri = parsed.searchParams.get('redirect_uri')
    if (redirectUri === null) return undefined
    const target = new URL(redirectUri)
    if (target.protocol !== 'http:') return undefined
    if (target.hostname !== 'localhost' && target.hostname !== '127.0.0.1') return undefined
    const port = Number(target.port)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
    return port
  } catch {
    return undefined
  }
}

/** 校验用户粘贴的回调链接是否严格匹配本会话的本地回环端口。 */
export function parseMatchingLoopbackCallback(
  rawInput: string,
  expectedPort: number | undefined,
): { port: number; pathAndQuery: string } | null {
  if (expectedPort === undefined) return null
  const trimmed = rawInput.trim()
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):/i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:') return null
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') return null
    const port = Number(parsed.port)
    if (port !== expectedPort) return null
    return {
      port,
      pathAndQuery: `${parsed.pathname}${parsed.search}`,
    }
  } catch {
    return null
  }
}

export function sanitizeTerminalError(raw: string): string {
  const plain = stripAnsi(raw)
  const lines = plain
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !/^https?:\/\//i.test(l) && !/[▄▀█░▒▓┌└│◆◇●○]/.test(l))
  const match =
    lines.find(l =>
      /error|failed|denied|disabled|not enabled|invalid|expired|timeout|refused/i.test(l),
    ) ?? lines[lines.length - 1]
  if (match === undefined) return '登录流程意外退出，请重试'
  return match.length > 300 ? `${match.slice(0, 297)}…` : match
}

export function selectPreferredPtyUrl(engine: EngineName, urls: readonly string[]): string | undefined {
  if (urls.length === 0) return undefined
  return (
    urls.find(u => {
      if (engine === 'agy') return u.includes('accounts.google.com/o/oauth2')
      if (engine === 'claude') {
        return u.includes('claude.ai/oauth') || u.includes('anthropic.com') || u.includes('claude.com/')
      }
      if (engine === 'codex') return u.includes('auth.openai.com')
      return u.includes('opencode.ai') || u.includes('auth.openai.com')
    }) ?? urls[0]
  )
}
