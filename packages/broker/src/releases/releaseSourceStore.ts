import type { ReleaseSourceConfig, ReleaseSourceUpdateRequest } from '@starhive/protocol'

import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { defaultReleaseSource, type StoredReleaseSource } from './githubApi.js'
import {
  hasAnyProxyCredentials,
  hasProxyCredentials,
  redactProxyUrl,
  redactProxyUrls,
  resolveNextReleaseFallbackProxyUrls,
  resolveNextReleaseProxyUrl,
} from './httpClientTypes.js'

export const WORKSPACE_RELEASE_SOURCE_KEY = 'release.source'
export const WORKSPACE_RELEASE_TOKEN_SECRET = 'release.github_token'
export const WORKSPACE_RELEASE_PROXY_SECRET = 'release.proxy_url'
export const WORKSPACE_RELEASE_FALLBACK_PROXIES_SECRET = 'release.fallback_proxy_urls'
export const WORKSPACE_AUTO_UPDATE_KEY = 'release.auto_update'

function parseFallbackProxiesSecret(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return undefined
    const out = parsed
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map(item => item.trim())
    return out.length > 0 ? out.slice(0, 4) : undefined
  } catch {
    return undefined
  }
}

export function resolveEffectiveReleaseSource(
  workspace: WorkspaceRuntime | null,
  localSource: StoredReleaseSource,
): StoredReleaseSource {
  const fromNs2 = workspace?.getConfig<Partial<StoredReleaseSource>>(WORKSPACE_RELEASE_SOURCE_KEY)
  const tokenFromNs2 = workspace?.store.readSecret(WORKSPACE_RELEASE_TOKEN_SECRET)
  const proxyFromNs2 = workspace?.store.readSecret(WORKSPACE_RELEASE_PROXY_SECRET)
  const fallbacksFromNs2 = parseFallbackProxiesSecret(
    workspace?.store.readSecret(WORKSPACE_RELEASE_FALLBACK_PROXIES_SECRET),
  )
  const merged: StoredReleaseSource =
    fromNs2 !== undefined
      ? { ...defaultReleaseSource(), ...fromNs2 }
      : { ...defaultReleaseSource(), ...localSource }
  if (proxyFromNs2 !== undefined && proxyFromNs2.trim() !== '') merged.proxyUrl = proxyFromNs2.trim()
  if (fallbacksFromNs2 !== undefined) merged.fallbackProxyUrls = fallbacksFromNs2
  if (tokenFromNs2 !== undefined && tokenFromNs2 !== '') merged.token = tokenFromNs2
  else if (fromNs2 !== undefined) delete merged.token
  return merged
}

export function toPublicReleaseSource(src: StoredReleaseSource): ReleaseSourceConfig {
  const publicProxy = redactProxyUrl(src.proxyUrl)
  const publicFallbacks = redactProxyUrls(src.fallbackProxyUrls)
  return {
    enabled: src.enabled,
    repo: src.repo,
    apiBaseUrl: src.apiBaseUrl,
    pollIntervalMs: src.pollIntervalMs,
    includePrerelease: src.includePrerelease,
    ...(publicProxy !== undefined ? { proxyUrl: publicProxy } : {}),
    ...(publicFallbacks !== undefined ? { fallbackProxyUrls: publicFallbacks } : {}),
    hasToken: src.token !== undefined && src.token.trim() !== '',
  }
}

export function applyReleaseSourcePatch(
  cur: StoredReleaseSource,
  patch: ReleaseSourceUpdateRequest,
): {
  next: StoredReleaseSource
  proxyChanged: boolean
  fallbackProxiesChanged: boolean
} {
  const resolvedProxy = resolveNextReleaseProxyUrl(patch.proxyUrl, cur.proxyUrl)
  const resolvedFallbacks = resolveNextReleaseFallbackProxyUrls(
    patch.fallbackProxyUrls,
    cur.fallbackProxyUrls,
  )
  const next: StoredReleaseSource = {
    enabled: patch.enabled ?? cur.enabled,
    repo: patch.repo ?? cur.repo,
    apiBaseUrl: patch.apiBaseUrl ?? cur.apiBaseUrl,
    pollIntervalMs: patch.pollIntervalMs ?? cur.pollIntervalMs,
    includePrerelease: patch.includePrerelease ?? cur.includePrerelease,
    ...(resolvedProxy.nextProxyUrl !== undefined ? { proxyUrl: resolvedProxy.nextProxyUrl } : {}),
    ...(resolvedFallbacks.nextFallbackProxyUrls !== undefined
      ? { fallbackProxyUrls: resolvedFallbacks.nextFallbackProxyUrls }
      : {}),
    ...(patch.token === ''
      ? {}
      : patch.token !== undefined
        ? { token: patch.token }
        : cur.token !== undefined
          ? { token: cur.token }
          : {}),
  }
  return {
    next,
    proxyChanged: resolvedProxy.changed,
    fallbackProxiesChanged: resolvedFallbacks.changed,
  }
}

export async function persistReleaseSourceToWorkspace(
  workspace: WorkspaceRuntime,
  next: StoredReleaseSource,
  patch: ReleaseSourceUpdateRequest,
  flags: { proxyChanged: boolean; fallbackProxiesChanged: boolean },
): Promise<void> {
  const { token: _secret, proxyUrl: _rawProxy, fallbackProxyUrls: _rawFallbacks, ...publicBase } = next
  const publicProxy = redactProxyUrl(next.proxyUrl)
  const publicFallbacks = redactProxyUrls(next.fallbackProxyUrls)
  await workspace.putConfig(WORKSPACE_RELEASE_SOURCE_KEY, {
    ...publicBase,
    ...(publicProxy !== undefined ? { proxyUrl: publicProxy } : {}),
    ...(publicFallbacks !== undefined ? { fallbackProxyUrls: publicFallbacks } : {}),
  })
  if (flags.proxyChanged || hasProxyCredentials(next.proxyUrl)) {
    const { delta } = hasProxyCredentials(next.proxyUrl)
      ? workspace.store.putSecret(WORKSPACE_RELEASE_PROXY_SECRET, next.proxyUrl!)
      : workspace.store.deleteConfig(`secret:${WORKSPACE_RELEASE_PROXY_SECRET}`)
    await workspace.syncEngine.broadcastLocalDelta(delta)
  }
  if (flags.fallbackProxiesChanged || hasAnyProxyCredentials(next.fallbackProxyUrls)) {
    const { delta } = hasAnyProxyCredentials(next.fallbackProxyUrls)
      ? workspace.store.putSecret(
          WORKSPACE_RELEASE_FALLBACK_PROXIES_SECRET,
          JSON.stringify(next.fallbackProxyUrls),
        )
      : workspace.store.deleteConfig(`secret:${WORKSPACE_RELEASE_FALLBACK_PROXIES_SECRET}`)
    await workspace.syncEngine.broadcastLocalDelta(delta)
  }
  if (patch.token !== undefined) {
    const { delta } =
      patch.token === ''
        ? workspace.store.deleteConfig(`secret:${WORKSPACE_RELEASE_TOKEN_SECRET}`)
        : workspace.store.putSecret(WORKSPACE_RELEASE_TOKEN_SECRET, patch.token)
    await workspace.syncEngine.broadcastLocalDelta(delta)
  }
}
