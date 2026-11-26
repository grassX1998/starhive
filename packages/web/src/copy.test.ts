import { describe, expect, it } from 'vitest'

import { formatMessageRelativeTime, sessionDisplayName, sessionDisplayNames } from './copy'
import { iso, makeSession } from './test/fixtures'

const HOME = '/home/alpha'

function shell(name: string, createdAt: string) {
  return makeSession({ name, kind: 'shell', cwd: HOME, createdAt })
}

describe('会话显示名冲突', () => {
  it('无冲突时保持简洁显示名', () => {
    const session = shell('shell-aaa111-bbb222', iso(-60_000))
    const labels = sessionDisplayNames([session])
    expect(labels.get(session.name)).toBe(sessionDisplayName(session))
    expect(labels.get(session.name)).toBe('Shell · alpha')
  })

  it('同一设备推算名冲突时追加分钟级创建时间，且各不相同', () => {
    const first = shell('shell-aaa111-bbb222', iso(-120_000))
    const second = shell('shell-ccc333-ddd444', iso(-60_000))
    const labels = sessionDisplayNames([first, second])

    const firstLabel = labels.get(first.name)
    const secondLabel = labels.get(second.name)
    expect(firstLabel).toMatch(/^Shell · alpha · \d{2}:\d{2}$/)
    expect(secondLabel).toMatch(/^Shell · alpha · \d{2}:\d{2}$/)
    expect(firstLabel).not.toBe(secondLabel)
  })

  it('同一分钟创建时提升到秒，仍保持稳定且可区分', () => {
    const first = shell('shell-aaa111-bbb222', '2026-11-15T02:35:10.000Z')
    const second = shell('shell-ccc333-ddd444', '2026-11-15T02:35:40.000Z')
    const labels = sessionDisplayNames([first, second])

    expect(labels.get(first.name)).toMatch(/^Shell · alpha · \d{2}:\d{2}:\d{2}$/)
    expect(labels.get(second.name)).toMatch(/^Shell · alpha · \d{2}:\d{2}:\d{2}$/)
    expect(labels.get(first.name)).not.toBe(labels.get(second.name))
  })

  it('新增同设备其他显示名不会改变已有冲突标签', () => {
    const first = shell('shell-aaa111-bbb222', iso(-120_000))
    const second = shell('shell-ccc333-ddd444', iso(-60_000))
    const before = sessionDisplayNames([first, second]).get(first.name)

    const codex = makeSession({
      name: 'codex-eee555-fff666',
      kind: 'codex',
      cwd: HOME,
      createdAt: iso(-30_000),
    })
    const after = sessionDisplayNames([first, second, codex]).get(first.name)
    expect(after).toBe(before)
  })

  it('创建时间完全相同（精确到秒）时用会话名尾部兜底区分', () => {
    const createdAt = '2026-11-15T02:35:10.000Z'
    const first = shell('shell-aaa111-bbb222', createdAt)
    const second = shell('shell-ccc333-ddd444', createdAt)
    const labels = sessionDisplayNames([first, second])
    const firstLabel = labels.get(first.name)
    const secondLabel = labels.get(second.name)

    expect(firstLabel).not.toBe(secondLabel)
    expect(firstLabel).toContain('Shell · alpha')
    expect(secondLabel).toContain('Shell · alpha')
  })
})

describe('对话消息相对时间 formatMessageRelativeTime', () => {
  const now = Date.parse('2026-11-25T12:00:00.000Z')

  it('覆盖刚刚 / 几秒前 / 几分钟前 / 几小时前 / 几天前与无效值', () => {
    expect(formatMessageRelativeTime(undefined, now)).toBeNull()
    expect(formatMessageRelativeTime('invalid', now)).toBeNull()
    expect(formatMessageRelativeTime(new Date(now - 3_000).toISOString(), now)).toBe('刚刚')
    expect(formatMessageRelativeTime(new Date(now - 18_000).toISOString(), now)).toBe('18 秒前')
    expect(formatMessageRelativeTime(new Date(now - 5 * 60_000).toISOString(), now)).toBe('5 分钟前')
    expect(formatMessageRelativeTime(new Date(now - 3 * 3_600_000).toISOString(), now)).toBe('3 小时前')
    expect(formatMessageRelativeTime(new Date(now - 2 * 86_400_000).toISOString(), now)).toBe('2 天前')
  })
})
