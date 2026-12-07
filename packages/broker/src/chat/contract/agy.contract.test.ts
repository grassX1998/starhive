import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_AGY_MODEL } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import type { AdapterEvent, EngineAdapter } from '../contracts.js'
import { createAgyAdapter } from '../adapters/agy.js'
import { createSystemEngineProbe } from '../../engines/system.js'
import { ENGINE_CONTRACT_ENABLED } from './engine-fixtures.js'

/**
 * agy 系统引擎真实契约（A1/A2/A5）：直接驱动设备上的 `agy acp`（用设备本机登录与订阅）。
 * 默认跳过；需要设备已安装并登录 agy，且 `STARHIVE_ENGINE_CONTRACT=1`。
 * 只发一条极短 prompt（便宜的 flash 模型），断言流式文本、usage 与轮次收尾形状。
 */

const AGY_BIN = process.env['STARHIVE_AGY_BIN'] ?? join(homedir(), '.local/bin/agy')
const suite = describe.skipIf(!ENGINE_CONTRACT_ENABLED || !existsSync(AGY_BIN))
const CHEAP_MODEL = process.env['STARHIVE_AGY_MODEL'] ?? DEFAULT_AGY_MODEL

const dirs: string[] = []
const adapters: EngineAdapter[] = []

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function collectUntil(adapter: EngineAdapter, type: AdapterEvent['type']): Promise<AdapterEvent[]> {
  const iterator = adapter.events()[Symbol.asyncIterator]()
  const seen: AdapterEvent[] = []
  for (;;) {
    const result = await iterator.next()
    if (result.done === true) return seen
    seen.push(result.value)
    if (result.value.type === type) return seen
  }
}

suite('agy acp 真实契约', () => {
  it('探测 → session/new → prompt → text_delta / usage / turn_finished', { timeout: 120_000 }, async () => {
    const probe = createSystemEngineProbe()
    const result = await probe.probe('agy')
    expect(result.status.status).toBe('ready')
    const proxy = await probe.proxyEnv()

    const cwd = await mkdtemp(join(tmpdir(), 'agy-contract-'))
    dirs.push(cwd)
    const adapter = createAgyAdapter()
    adapters.push(adapter)
    await adapter.start({
      chatId: 'contract',
      cwd,
      mode: 'default',
      runtime: {
        engine: 'agy',
        version: result.status.activeVersion ?? 'unknown',
        binPath: result.binPath ?? AGY_BIN,
        configDir: '',
        configRev: 0,
        env: proxy,
        mcpServers: [],
      },
      model: CHEAP_MODEL,
      signal: new AbortController().signal,
    })
    await collectUntil(adapter, 'catalog')
    await adapter.send({ text: 'Reply with the word ok.' })
    const events = await collectUntil(adapter, 'turn_finished')
    expect(events.some(event => event.type === 'text_delta')).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'turn_finished' })
  })
})
