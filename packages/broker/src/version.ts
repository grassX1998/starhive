import { readFileSync } from 'node:fs'

let cached: string | undefined

/**
 * broker 版本：优先构建注入（STARHIVE_BROKER_VERSION），否则读包内 package.json。
 * src 与 lib 都位于 packages/broker/ 下一层，`../package.json` 对两者都成立。
 */
export function getBrokerVersion(): string {
  const injected = process.env.STARHIVE_BROKER_VERSION
  if (injected !== undefined && injected.length > 0) return injected
  if (cached !== undefined) return cached
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    cached = typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : '0.0.0'
  } catch {
    cached = '0.0.0'
  }
  return cached
}
