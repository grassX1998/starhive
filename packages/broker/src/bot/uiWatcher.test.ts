import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HostAgentStreamEvent } from '@starhive/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { BotUiWatcher } from './uiWatcher.js'
import { BotUiWorkspace } from './uiWorkspace.js'

describe('BotUiWatcher', () => {
  let root: string
  let homeDir: string
  let workspace: BotUiWorkspace
  let watcher: BotUiWatcher
  let events: Array<{ botId: string; event: HostAgentStreamEvent }>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'starhive-bot-ui-watch-'))
    homeDir = join(root, 'home')
    mkdirSync(join(root, 'state'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    workspace = new BotUiWorkspace({ brokerRoot: root, homeDir })
    events = []
    watcher = new BotUiWatcher({
      brokerRoot: root,
      debounceMs: 60_000,
      publishBotEvent: (botId, event) => {
        events.push({ botId, event })
        return true
      },
    })
  })

  afterEach(() => {
    watcher.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  it('按工作区路径反查归属 Bot，reconcile 后广播 Git HEAD rev 与变更页面/数据且无改动零重复', async () => {
    const botId = 'bot:scn_trade'
    watcher.watchBot(botId)
    const wsDir = workspace.dirFor(botId)

    expect(watcher.resolveBotIdByWorkspacePath(wsDir)).toBe(botId)
    expect(watcher.resolveBotIdByWorkspacePath(join(wsDir, 'ui'))).toBe(botId)
    expect(watcher.resolveBotIdByWorkspacePath('/tmp/unrelated-project')).toBeNull()

    // 初始无改动：0 推送
    const emptyRes = await watcher.reconcileBotWorkspace(botId)
    expect(emptyRes).toEqual({ pagesBroadcast: false, dataBroadcast: false, uiValid: true })
    expect(events).toHaveLength(0)

    // 写入页面与数据（带真实 Git 提交）
    await workspace.writePagesManifest(botId, {
      schemaVersion: 1,
      pages: [{ id: 'metrics', title: '指标', entry: 'index.html', order: 0 }],
    })
    const p1 = await workspace.writePageFiles(botId, 'metrics', {
      'index.html': '<h1>v1</h1>',
      'app.js': 'export const v = 1;',
    })
    await workspace.writeDataFile(botId, 'pnl.json', JSON.stringify({ pnl: 42 }))

    const res1 = await watcher.reconcileBotWorkspace(botId)
    expect(res1).toEqual({ pagesBroadcast: true, dataBroadcast: true, uiValid: true })

    const pageEv = events.find(e => e.event.type === 'ui_pages_changed')
    const dataEv = events.find(e => e.event.type === 'ui_data_changed')
    expect(pageEv?.botId).toBe(botId)
    expect(pageEv?.event).toMatchObject({
      type: 'ui_pages_changed',
      changedPageIds: ['metrics'],
    })
    expect((pageEv?.event as { rev: string }).rev).toMatch(/^[0-9a-f]{7,40}$/i)
    expect(p1.commit).toBeTruthy()
    expect(dataEv?.event).toMatchObject({
      type: 'ui_data_changed',
      keys: ['pnl.json'],
    })

    // 再次对账无改动：0 重复推送
    const countBefore = events.length
    const res2 = await watcher.reconcileBotWorkspace(botId)
    expect(res2).toEqual({ pagesBroadcast: false, dataBroadcast: false, uiValid: true })
    expect(events.length).toBe(countBefore)
  })

  it('拦截非法 ui/pages.json、缺失入口文件与损坏 JSON 数据，修复后恢复推送', async () => {
    const botId = 'bot:scn_guard'
    watcher.watchBot(botId)
    const wsDir = await workspace.ensureWorkspace(botId)

    // 写入非法 JSON 的 pages.json 与损坏数据 JSON
    writeFileSync(join(wsDir, 'ui', 'pages.json'), '{ broken json', 'utf8')
    writeFileSync(join(wsDir, 'data', 'broken.json'), '{ nope', 'utf8')

    const bad1 = await watcher.reconcileBotWorkspace(botId)
    expect(bad1).toMatchObject({ pagesBroadcast: false, dataBroadcast: false, uiValid: false })
    expect(bad1.uiInvalidReason).toContain('JSON')
    expect(events).toHaveLength(0)

    // pages.json 合法但入口文件缺失：仍拦截
    writeFileSync(
      join(wsDir, 'ui', 'pages.json'),
      JSON.stringify({ schemaVersion: 1, pages: [{ id: 'dash', title: 'Dash', entry: 'index.html', order: 0 }] }),
      'utf8',
    )
    const bad2 = await watcher.reconcileBotWorkspace(botId)
    expect(bad2).toMatchObject({ pagesBroadcast: false, dataBroadcast: false, uiValid: false })
    expect(bad2.uiInvalidReason).toContain('缺少入口文件')
    expect(events).toHaveLength(0)

    // 补齐入口文件并修复 data/broken.json：恢复正常推送
    mkdirSync(join(wsDir, 'ui', 'dash'), { recursive: true })
    writeFileSync(join(wsDir, 'ui', 'dash', 'index.html'), '<p>ok</p>', 'utf8')
    writeFileSync(join(wsDir, 'data', 'broken.json'), '{"ok":true}', 'utf8')

    const fixed = await watcher.reconcileBotWorkspace(botId)
    expect(fixed).toEqual({ pagesBroadcast: true, dataBroadcast: true, uiValid: true })
    expect(events.some(e => e.event.type === 'ui_pages_changed')).toBe(true)
    expect(events.some(e => e.event.type === 'ui_data_changed')).toBe(true)
  })

  it('允许 kind=proxy-embed 页面无需静态入口目录并正常广播 ui_pages_changed', async () => {
    const botId = 'bot:scn_proxy'
    watcher.watchBot(botId)
    await workspace.writePagesManifest(botId, {
      schemaVersion: 1,
      pages: [
        {
          id: 'dsh-web',
          title: 'DSH Web',
          icon: '🤖',
          kind: 'proxy-embed',
          proxyTargets: ['dsh-mba-m4', 'dsh-grass-fam'],
          entry: 'index.html',
          order: 0,
          pinned: true,
        },
      ],
    })

    const res = await watcher.reconcileBotWorkspace(botId, 'ui')
    expect(res).toEqual({ pagesBroadcast: true, dataBroadcast: false, uiValid: true })
    expect(events.some(e => e.event.type === 'ui_pages_changed')).toBe(true)
    await expect(workspace.readPageBundle(botId, 'dsh-web')).rejects.toThrow(/受控反代嵌入页/)
  })
})
