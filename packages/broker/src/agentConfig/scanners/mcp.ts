import type { ImportKeyValue, ImportMcpServer } from '@starhive/protocol'

import { safeName } from '../../shared/naming.js'

export const SECRET_KEY_PATTERN = /(TOKEN|KEY|SECRET|AUTH|PASSWORD|PASSWD|CREDENTIAL|BEARER)/i
const AUTHORIZATION_HEADER = /^authorization$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keyValue(key: string, value: unknown, secretHint: boolean): ImportKeyValue {
  const secret = secretHint || SECRET_KEY_PATTERN.test(key) || AUTHORIZATION_HEADER.test(key)
  if (secret) return { key, value: { needsSecret: true } }
  if (typeof value === 'string') return { key, value: { literal: value } }
  return { key, value: { literal: String(value) } }
}

export function parseClaudeMcp(name: string, entry: Record<string, unknown>): ImportMcpServer | null {
  const id = `claude-mcp-${safeName(name)}`
  if (typeof entry.command === 'string') {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((v): v is string => typeof v === 'string')
      : undefined
    const env = isRecord(entry.env)
      ? Object.entries(entry.env).map(([key, value]) => keyValue(key, value, false))
      : undefined
    return {
      id,
      name,
      transport: {
        type: 'stdio',
        command: entry.command,
        ...(args !== undefined && args.length > 0 ? { args } : {}),
        ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
        ...(env !== undefined && env.length > 0 ? { env } : {}),
      },
    }
  }
  if (typeof entry.url === 'string') {
    const type = entry.type === 'sse' ? 'sse' : 'http'
    const headers = isRecord(entry.headers)
      ? Object.entries(entry.headers).map(([key, value]) => keyValue(key, value, false))
      : undefined
    return {
      id,
      name,
      transport: {
        type,
        url: entry.url,
        ...(headers !== undefined && headers.length > 0 ? { headers } : {}),
      },
    }
  }
  return null
}

export function parseCodexMcp(name: string, entry: Record<string, unknown>): ImportMcpServer | null {
  const id = `codex-mcp-${safeName(name)}`
  const timeout = typeof entry.startup_timeout_sec === 'number' ? entry.startup_timeout_sec : undefined
  const toolTimeout = typeof entry.tool_timeout_sec === 'number' ? entry.tool_timeout_sec : undefined
  if (typeof entry.command === 'string') {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((v): v is string => typeof v === 'string')
      : undefined
    const env: ImportKeyValue[] = []
    if (isRecord(entry.env)) {
      for (const [key, value] of Object.entries(entry.env)) {
        env.push(keyValue(key, value, false))
      }
    }
    if (Array.isArray(entry.env_vars)) {
      for (const key of entry.env_vars) {
        if (typeof key === 'string') env.push({ key, value: { needsSecret: true } })
      }
    }
    return {
      id,
      name,
      transport: {
        type: 'stdio',
        command: entry.command,
        ...(args !== undefined && args.length > 0 ? { args } : {}),
        ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
        ...(env.length > 0 ? { env } : {}),
      },
      ...(timeout !== undefined ? { startupTimeoutSec: timeout } : {}),
      ...(toolTimeout !== undefined ? { toolTimeoutSec: toolTimeout } : {}),
    }
  }
  if (typeof entry.url === 'string') {
    const headers: ImportKeyValue[] = []
    if (isRecord(entry.http_headers)) {
      for (const [key, value] of Object.entries(entry.http_headers)) {
        headers.push(keyValue(key, value, false))
      }
    }
    if (isRecord(entry.env_http_headers)) {
      for (const key of Object.keys(entry.env_http_headers)) {
        headers.push({ key, value: { needsSecret: true } })
      }
    }
    if (typeof entry.bearer_token_env_var === 'string') {
      headers.push({ key: 'Authorization', value: { needsSecret: true } })
    }
    return {
      id,
      name,
      transport: {
        type: 'http',
        url: entry.url,
        ...(headers.length > 0 ? { headers } : {}),
      },
      ...(timeout !== undefined ? { startupTimeoutSec: timeout } : {}),
      ...(toolTimeout !== undefined ? { toolTimeoutSec: toolTimeout } : {}),
    }
  }
  return null
}

function opencodeValue(key: string, value: unknown): ImportKeyValue {
  if (typeof value === 'string') {
    const envRef = /^\{env:([^}]+)\}$/.exec(value)
    if (envRef !== null) {
      return { key, value: { needsSecret: true } }
    }
  }
  return keyValue(key, value, false)
}

export function parseOpencodeMcp(
  name: string,
  entry: Record<string, unknown>,
): ImportMcpServer | null {
  const id = `opencode-mcp-${safeName(name)}`
  if (entry.type === 'local' && Array.isArray(entry.command)) {
    const command = entry.command.filter((v): v is string => typeof v === 'string')
    if (command.length === 0) return null
    const [first, ...rest] = command
    const env = isRecord(entry.environment)
      ? Object.entries(entry.environment).map(([key, value]) => opencodeValue(key, value))
      : undefined
    return {
      id,
      name,
      transport: {
        type: 'stdio',
        command: first as string,
        ...(rest.length > 0 ? { args: rest } : {}),
        ...(env !== undefined && env.length > 0 ? { env } : {}),
      },
    }
  }
  if (entry.type === 'remote' && typeof entry.url === 'string') {
    const headers = isRecord(entry.headers)
      ? Object.entries(entry.headers).map(([key, value]) => opencodeValue(key, value))
      : undefined
    return {
      id,
      name,
      transport: {
        type: 'http',
        url: entry.url,
        ...(headers !== undefined && headers.length > 0 ? { headers } : {}),
      },
    }
  }
  return null
}
