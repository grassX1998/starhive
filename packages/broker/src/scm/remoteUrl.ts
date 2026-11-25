import type { GitRemoteTransport, ScmProvider } from '@starhive/protocol'

export interface ParsedGitRemote {
  transport: GitRemoteTransport
  host?: string
  ownerRepo?: string
  provider?: ScmProvider
}

function cleanRepoPath(rawPath: string): string | undefined {
  let trimmed = rawPath.replace(/^\/+/, '').replace(/\/+$/, '')
  if (trimmed.endsWith('.git')) {
    trimmed = trimmed.slice(0, -4).replace(/\/+$/, '')
  }
  return trimmed.length > 0 ? trimmed : undefined
}

export function inferProviderFromHost(host: string | undefined): ScmProvider | undefined {
  if (host === undefined || host.length === 0) return undefined
  const lower = host.toLowerCase()
  const hostname = lower.split(':')[0] ?? lower
  if (hostname === 'github.com' || hostname.endsWith('.github.com') || hostname.includes('github')) {
    return 'github'
  }
  if (hostname === 'gitlab.com' || hostname.endsWith('.gitlab.com') || hostname.includes('gitlab')) {
    return 'gitlab'
  }
  return undefined
}

export function defaultApiBaseUrl(provider: ScmProvider, rawHost: string): string {
  const host = normalizeScmHost(rawHost)
  if (provider === 'github') {
    return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`
  }
  return `https://${host}/api/v4`
}

export function normalizeScmHost(rawHost: string): string {
  let value = rawHost.trim().toLowerCase()
  value = value.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  return value
}

/** 解析 git remote URL（支持 https / ssh:// / scp git@host:owner/repo 及 GitLab 多级组）。 */
export function parseGitRemoteUrl(rawUrl: string): ParsedGitRemote {
  const url = rawUrl.trim()
  if (url.length === 0) return { transport: 'other' }

  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url)
      const host = parsed.host.toLowerCase()
      const ownerRepo = cleanRepoPath(parsed.pathname)
      const provider = inferProviderFromHost(host)
      return {
        transport: 'https',
        ...(host.length > 0 ? { host } : {}),
        ...(ownerRepo !== undefined ? { ownerRepo } : {}),
        ...(provider !== undefined ? { provider } : {}),
      }
    } catch {
      return { transport: 'other' }
    }
  }

  if (/^(ssh|git\+ssh):\/\//i.test(url)) {
    try {
      const normalized = url.replace(/^git\+ssh:\/\//i, 'ssh://')
      const parsed = new URL(normalized)
      const host = parsed.hostname.toLowerCase()
      const ownerRepo = cleanRepoPath(parsed.pathname)
      const provider = inferProviderFromHost(host)
      return {
        transport: 'ssh',
        ...(host.length > 0 ? { host } : {}),
        ...(ownerRepo !== undefined ? { ownerRepo } : {}),
        ...(provider !== undefined ? { provider } : {}),
      }
    } catch {
      return { transport: 'other' }
    }
  }

  // scp syntax: [user@]host:owner/repo(.git) (ignore Windows drive paths like C:\foo)
  const scpMatch = /^(?:[^@/\s]+@)?([a-zA-Z0-9][a-zA-Z0-9.-]{1,}):([^\s]+)$/.exec(url)
  if (scpMatch !== null) {
    const host = scpMatch[1]!.toLowerCase()
    const ownerRepo = cleanRepoPath(scpMatch[2]!)
    const provider = inferProviderFromHost(host)
    return {
      transport: 'ssh',
      host,
      ...(ownerRepo !== undefined ? { ownerRepo } : {}),
      ...(provider !== undefined ? { provider } : {}),
    }
  }

  return { transport: 'other' }
}
