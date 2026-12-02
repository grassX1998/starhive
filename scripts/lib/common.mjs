import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 跨平台执行 pnpm 命令：
 * - POSIX 直接 `execFileSync('pnpm', args, ...)`；
 * - Windows（Node 22 CVE-2024-27980 后禁直接 exec `.cmd`）走 `cmd.exe /d /s /c pnpm ...`，无字符串拼接注入风险。
 */
export function runPnpm(args, options = {}) {
  if (process.platform === 'win32') {
    const comspec = process.env['ComSpec'] || 'cmd.exe'
    return execFileSync(comspec, ['/d', '/s', '/c', 'pnpm', ...args], options)
  }
  return execFileSync('pnpm', args, options)
}

/** 将前导 `~` 或 `~/` 展开为当前用户主目录。 */
export function expandHome(filePath) {
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/')) return join(homedir(), filePath.slice(2))
  return filePath
}

/** POSIX sh 单引号安全转义。 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** 计算 PEM 证书公钥的 SPKI sha256 pin（`sha256//...`）。 */
export function spkiPin(certPem) {
  const cert = new X509Certificate(certPem)
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
  return `sha256//${createHash('sha256').update(spki).digest('base64')}`
}

/** 计算指定文件的 SHA-256 十六进制摘要。 */
export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * 轮询 `check()` 直到返回非 `undefined` / `null` / `false` 的值，超时抛出带标签错误。
 * 既支持布尔健康检查，也支持返回探测结果的探针函数。
 */
export async function waitFor(
  check,
  { label = 'condition', timeoutMs = 60_000, intervalMs = 1_000 } = {},
) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, intervalMs))
  }
}
