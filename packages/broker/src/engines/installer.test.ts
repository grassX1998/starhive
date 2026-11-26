import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { EngineError, createEngineManager, isExecutable } from './installer.js'

const temps: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-engine-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('createEngineManager（统一系统引擎状态管理）', () => {
  it('默认全部四个引擎为 missing，setSystemStatus 与 setAuthStatuses 合并上报并触发 onChange', async () => {
    const root = await tempDir()
    const manager = createEngineManager({ root, logger: silentLogger })
    const snapshots: Array<ReturnType<typeof manager.status>> = []
    const unsubscribe = manager.onChange(map => snapshots.push(map))

    expect(manager.status()).toEqual({
      claude: { status: 'missing' },
      codex: { status: 'missing' },
      opencode: { status: 'missing' },
      agy: { status: 'missing' },
    })
    expect(manager.installed('claude')).toBeNull()

    manager.setSystemStatus(
      'claude',
      { status: 'ready', activeVersion: '2.1.330' },
      '/usr/local/bin/claude',
    )
    expect(manager.installed('claude')).toEqual({
      version: '2.1.330',
      binPath: '/usr/local/bin/claude',
    })
    expect(manager.statusOf('claude')).toEqual({
      status: 'ready',
      activeVersion: '2.1.330',
    })

    manager.setAuthStatuses({
      claude: { loggedIn: true, account: 'dev@example.com', source: 'host-credentials' },
      agy: { loggedIn: true, account: 'Google 订阅', source: 'host-oauth' },
    })
    expect(manager.statusOf('claude')).toEqual({
      status: 'ready',
      activeVersion: '2.1.330',
      auth: { loggedIn: true, account: 'dev@example.com', source: 'host-credentials' },
    })
    expect(manager.statusOf('agy')).toEqual({
      status: 'missing',
      auth: { loggedIn: true, account: 'Google 订阅', source: 'host-oauth' },
    })
    expect(snapshots).toHaveLength(2)

    // 重复写入相同状态不触发多余通知
    manager.setSystemStatus(
      'claude',
      { status: 'ready', activeVersion: '2.1.330' },
      '/usr/local/bin/claude',
    )
    expect(snapshots).toHaveLength(2)

    // 标记为 missing 时清除已解析 binPath
    manager.setSystemStatus('claude', { status: 'missing' })
    expect(manager.installed('claude')).toBeNull()
    expect(snapshots).toHaveLength(3)

    unsubscribe()
  })

  it('旧 ensure 调用明确提示改用系统引擎原生自更新', async () => {
    const root = await tempDir()
    const manager = createEngineManager({ root, logger: silentLogger })
    await expect(manager.ensure('claude', '2.1.330')).rejects.toThrow(EngineError)
    await expect(manager.ensure('opencode', '2.2.1')).rejects.toThrow('opencode upgrade')
  })

  it('isExecutable 正确检测可执行文件位', async () => {
    const root = await tempDir()
    const bin = join(root, 'tool')
    await writeFile(bin, '#!/bin/sh\necho ok\n', { mode: 0o644 })
    expect(await isExecutable(bin)).toBe(false)
    await chmod(bin, 0o755)
    expect(await isExecutable(bin)).toBe(true)
    expect(await isExecutable(join(root, 'missing'))).toBe(false)
  })
})
