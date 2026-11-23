import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'

/** 轮询探针直到返回非 undefined，超时抛出带标签错误。 */
export async function waitFor(probe, timeoutMs, label, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await new Promise(resolveWait => setTimeout(resolveWait, intervalMs))
  }
}

/** 从 Set-Cookie 列表或单值中提取 `starhive_session=...` 对。 */
export function parseSessionCookie(setCookieHeader) {
  const cookies = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader === undefined
      ? []
      : [setCookieHeader]
  const session = cookies.find(value => value.startsWith('starhive_session='))
  if (session === undefined) throw new Error('admin login did not set starhive_session')
  return session.split(';')[0]
}

/** 使用钉扎 CA 发起 HTTPS 请求（避免受环境 https_proxy 影响访问 tailnet/ZT）。 */
export function httpsRequestJson(url, { method = 'GET', headers = {}, body, caPem, timeoutMs = 5000 } = {}) {
  return new Promise((resolveRequest, rejectRequest) => {
    const request = httpsRequest(
      url,
      {
        method,
        headers,
        ca: caPem,
        timeout: timeoutMs,
      },
      response => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          resolveRequest({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    request.on('timeout', () => request.destroy(new Error(`request timed out: ${url}`)))
    request.on('error', rejectRequest)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

/** 扫描 dist 目录中的完整三件套制品（.tgz + .manifest.json + .manifest.sig）。 */
export function artifactSets(distDir) {
  let entries
  try {
    entries = readdirSync(distDir)
  } catch {
    return []
  }
  return entries
    .filter(name => name.endsWith('.manifest.json'))
    .map(name => {
      const manifestPath = join(distDir, name)
      const base = name.slice(0, -'.manifest.json'.length)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const tgzPath = join(distDir, `${base}.tgz`)
      const signaturePath = join(distDir, `${base}.manifest.sig`)
      if (!existsSync(tgzPath) || !existsSync(signaturePath)) return undefined
      const kind = manifest.name.startsWith('@') ? manifest.name.split('/')[1] : manifest.name
      return {
        kind,
        version: manifest.version,
        // 平台以 manifest 为准（文件名也含平台）；旧制品没有该字段时按 linux-x64 处理。
        platform: typeof manifest.platform === 'string' ? manifest.platform : 'linux-x64',
        manifest,
        manifestPath,
        tgzPath,
        signaturePath,
        mtime: statSync(tgzPath).mtimeMs,
      }
    })
    .filter(item => item !== undefined)
}

export function latestArtifact(distDir, kind, platform) {
  const candidates = artifactSets(distDir)
    .filter(item => item.kind === kind && (platform === undefined || item.platform === platform))
    .sort((left, right) => right.mtime - left.mtime)
  return candidates[0]
}

/** 每类制品每个平台各取最新一套；launcher 只有 any。 */
export function latestArtifactsByPlatform(distDir, kind) {
  const latest = new Map()
  for (const item of artifactSets(distDir)) {
    if (item.kind !== kind) continue
    const current = latest.get(item.platform)
    if (current === undefined || item.mtime > current.mtime) latest.set(item.platform, item)
  }
  return [...latest.values()].sort((left, right) => left.platform.localeCompare(right.platform))
}
