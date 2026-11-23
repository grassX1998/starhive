import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { ENGINE_NAMES, type EngineAuthStatus, type EngineName } from '@starhive/protocol'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 仅检测 macOS Keychain 是否存在 Claude Code 凭据条目（绝不传 `-w`，不读取密钥内容）。 */
function hasMacClaudeKeychain(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  return new Promise(resolve => {
    execFile(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials'],
      { timeout: 1500 },
      error => resolve(error === null),
    )
  })
}

function extractJwtEmail(idToken: unknown): string | undefined {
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

async function probeClaudeAuth(home: string): Promise<EngineAuthStatus> {
  const creds = await readJsonObject(join(home, '.claude', '.credentials.json'))
  const claudeJson = await readJsonObject(join(home, '.claude.json'))
  const oauthEmail =
    claudeJson !== null && isRecord(claudeJson.oauthAccount) && typeof claudeJson.oauthAccount.emailAddress === 'string'
      ? claudeJson.oauthAccount.emailAddress.trim().slice(0, 120)
      : undefined
  const hasFileCreds =
    creds !== null &&
    (isRecord(creds.claudeAiOauth) || isRecord(creds.oauthAccount) || Object.keys(creds).length > 0)
  if (hasFileCreds) {
    return {
      loggedIn: true,
      account: oauthEmail && oauthEmail.length > 0 ? oauthEmail : 'Claude 订阅',
      source: 'host-credentials',
    }
  }
  if (await hasMacClaudeKeychain()) {
    return {
      loggedIn: true,
      account: oauthEmail && oauthEmail.length > 0 ? oauthEmail : 'Claude 订阅',
      source: 'keychain',
    }
  }
  return { loggedIn: false }
}

async function probeCodexAuth(home: string): Promise<EngineAuthStatus> {
  const auth = await readJsonObject(join(home, '.codex', 'auth.json'))
  if (auth === null) return { loggedIn: false }
  const tokens = isRecord(auth.tokens) ? auth.tokens : null
  const hasTokens =
    tokens !== null &&
    ((typeof tokens.access_token === 'string' && tokens.access_token.length > 0) ||
      (typeof tokens.refresh_token === 'string' && tokens.refresh_token.length > 0) ||
      (typeof tokens.id_token === 'string' && tokens.id_token.length > 0))
  const hasApiKey = typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim().length > 0
  if (!hasTokens && !hasApiKey) return { loggedIn: false }
  const email = tokens !== null ? extractJwtEmail(tokens.id_token) : undefined
  return {
    loggedIn: true,
    account: email ?? (hasTokens ? 'ChatGPT 订阅' : '本机 auth.json'),
    source: 'host-auth-json',
  }
}

async function probeOpencodeAuth(home: string, env?: NodeJS.ProcessEnv): Promise<EngineAuthStatus> {
  const candidates = [
    ...(env?.XDG_DATA_HOME ? [join(env.XDG_DATA_HOME, 'opencode', 'auth.json')] : []),
    join(home, '.local', 'share', 'opencode', 'auth.json'),
  ]
  for (const path of candidates) {
    const auth = await readJsonObject(path)
    if (auth === null) continue
    const providers = Object.entries(auth)
      .filter(([, val]) => (isRecord(val) && Object.keys(val).length > 0) || (typeof val === 'string' && val.length > 0))
      .map(([name]) => name)
    if (providers.length === 0) continue
    return {
      loggedIn: true,
      account: providers.slice(0, 4).join(', ').slice(0, 120),
      source: 'host-auth-json',
    }
  }
  return { loggedIn: false }
}

async function probeAgyAuth(home: string): Promise<EngineAuthStatus> {
  const oauth = await readJsonObject(join(home, '.gemini', 'oauth_creds.json'))
  const accounts = await readJsonObject(join(home, '.gemini', 'google_accounts.json'))
  const active =
    accounts !== null && typeof accounts.active === 'string' && accounts.active.trim().length > 0
      ? accounts.active.trim().slice(0, 120)
      : undefined
  if (oauth !== null && Object.keys(oauth).length > 0) {
    return {
      loggedIn: true,
      account: active ?? 'Google 订阅',
      source: 'host-oauth',
    }
  }
  const hasAgyState =
    active !== undefined ||
    (await pathExists(join(home, '.gemini', 'antigravity-cli'))) ||
    (await pathExists(join(home, '.config', 'antigravity')))
  if (hasAgyState) {
    return {
      loggedIn: true,
      account: active ?? '本机登录',
      source: 'host-oauth',
    }
  }
  return { loggedIn: false }
}

/**
 * 探测设备本机官方订阅登录态（只读结构检查，绝不读取/返回任何 token 或 API key 原文）。
 */
export async function probeLocalEngineAuth(
  home: string,
  engine: EngineName,
  env?: NodeJS.ProcessEnv,
): Promise<EngineAuthStatus> {
  try {
    if (engine === 'claude') return await probeClaudeAuth(home)
    if (engine === 'codex') return await probeCodexAuth(home)
    if (engine === 'opencode') return await probeOpencodeAuth(home, env)
    return await probeAgyAuth(home)
  } catch {
    return { loggedIn: false }
  }
}

export async function probeAllLocalEngineAuth(
  home: string,
  env?: NodeJS.ProcessEnv,
): Promise<Record<EngineName, EngineAuthStatus>> {
  const entries = await Promise.all(
    ENGINE_NAMES.map(async engine => [engine, await probeLocalEngineAuth(home, engine, env)] as const),
  )
  return Object.fromEntries(entries) as Record<EngineName, EngineAuthStatus>
}
