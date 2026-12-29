import { describe, expect, it } from 'vitest'

import { KeyedLogThrottler, normalizeLogThrottleReason, type Logger } from './log.js'

function createCaptureLogger(): { logger: Logger; warns: string[]; infos: string[] } {
  const warns: string[] = []
  const infos: string[] = []
  return {
    warns,
    infos,
    logger: {
      debug: () => undefined,
      info: msg => infos.push(msg),
      warn: msg => warns.push(msg),
      error: () => undefined,
    },
  }
}

describe('KeyedLogThrottler', () => {
  it('首次立即原样输出、窗口内静默、跨窗附带抑制计数摘要且无抑制时不附后缀', () => {
    let nowMs = 1_000
    const throttler = new KeyedLogThrottler({ windowMs: 60_000, now: () => nowMs })
    const { logger, warns } = createCaptureLogger()

    expect(throttler.warn(logger, 'k1', 'bad frame')).toBe(true)
    expect(warns).toEqual(['bad frame'])

    // 窗口内连续命中 3 次均被静默计数
    nowMs += 10_000
    expect(throttler.warn(logger, 'k1', 'bad frame')).toBe(false)
    nowMs += 20_000
    expect(throttler.warn(logger, 'k1', 'bad frame')).toBe(false)
    nowMs += 29_999
    expect(throttler.warn(logger, 'k1', 'bad frame')).toBe(false)
    expect(warns).toHaveLength(1)

    // 窗口到期（>= 60s）再次命中：输出本次消息并附带 3 次抑制摘要
    nowMs += 1
    expect(throttler.warn(logger, 'k1', 'bad frame')).toBe(true)
    expect(warns).toEqual(['bad frame', 'bad frame (suppressed 3 identical messages in 60s)'])

    // 下一个完整窗口内无抑制，再过期命中时原样输出（不带 suppressed 0）
    nowMs += 60_000
    expect(throttler.warn(logger, 'k1', 'bad frame')).toBe(true)
    expect(warns).toEqual([
      'bad frame',
      'bad frame (suppressed 3 identical messages in 60s)',
      'bad frame',
    ])
  })

  it('抹平数组下标并保证不同 peer 与不同错误 key 互相隔离', () => {
    const r1 = normalizeLogThrottleReason(
      "workspace.sync body: delta.ns1.members.1.data.role: Invalid enum value, received 'member'",
    )
    const r2 = normalizeLogThrottleReason(
      "workspace.sync body: delta.ns1.members.42.data.role: Invalid enum value, received 'member'",
    )
    expect(r1).toBe(r2)
    expect(r1).toContain('delta.ns1.members.*.data.role:')
    expect(normalizeLogThrottleReason('delta.ns4[3].data.features[0]')).toBe(
      'delta.ns4[*].data.features[*]',
    )

    const nowMs = 5_000
    const throttler = new KeyedLogThrottler({ windowMs: 60_000, now: () => nowMs })
    const { logger, warns } = createCaptureLogger()

    // 同 peer 同归因（仅下标不同）被节流
    expect(throttler.warn(logger, `peer-a:${r1}`, 'peer-a idx 1')).toBe(true)
    expect(throttler.warn(logger, `peer-a:${r2}`, 'peer-a idx 42')).toBe(false)
    // 不同 peer 立即透出
    expect(throttler.warn(logger, `peer-b:${r1}`, 'peer-b idx 1')).toBe(true)
    // 同 peer 不同错误类型立即透出
    expect(throttler.warn(logger, 'peer-a:invalid json', 'peer-a json err')).toBe(true)
    expect(warns).toEqual(['peer-a idx 1', 'peer-b idx 1', 'peer-a json err'])
  })

  it('超出 maxKeys 时淘汰最早条目并支持 clear 与 guard 守卫节流', () => {
    let nowMs = 0
    const throttler = new KeyedLogThrottler({ windowMs: 60_000, maxKeys: 2, now: () => nowMs })
    const { logger, warns, infos } = createCaptureLogger()

    expect(throttler.warn(logger, 'k1', 'm1')).toBe(true)
    expect(throttler.warn(logger, 'k2', 'm2')).toBe(true)
    expect(throttler.size).toBe(2)

    // 插入 k3 触发淘汰最早的 k1
    expect(throttler.warn(logger, 'k3', 'm3')).toBe(true)
    expect(throttler.size).toBe(2)
    expect(throttler.warn(logger, 'k2', 'm2-again')).toBe(false)
    expect(throttler.warn(logger, 'k1', 'm1-reborn')).toBe(true)
    expect(warns).toEqual(['m1', 'm2', 'm3', 'm1-reborn'])

    // guard + infoWhenActive：未 mark 前直出；mark 后窗口内节流；clear 后清空
    throttler.infoWhenActive(logger, 'bad:p1', 'conn:p1', 'conn-0')
    expect(throttler.mark('bad:p1')).toBe(true)
    throttler.touch('conn:p1')
    throttler.infoWhenActive(logger, 'bad:p1', 'conn:p1', 'conn-1')
    expect(infos).toEqual(['conn-0'])

    nowMs += 60_000
    expect(throttler.isActive('bad:p1')).toBe(false)
    throttler.infoWhenActive(logger, 'bad:p1', 'conn:p1', 'conn-after-window')
    expect(infos).toEqual(['conn-0', 'conn-after-window'])

    throttler.clear()
    expect(throttler.size).toBe(0)
    expect(throttler.isActive('bad:p1')).toBe(false)
  })
})
