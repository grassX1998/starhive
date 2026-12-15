import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')
const SHOT_DIR = process.env.E2E_SHOT_DIR || ''

const ISO_NOW = '2026-12-15T10:00:00.000Z'
const DEVICE = {
  deviceId: 'dev-1',
  hostname: 'alpha-dev',
  os: 'Linux',
  arch: 'x86_64',
  version: '0.1.0',
  protocol: 1,
  status: 'online',
  lastSeenAt: ISO_NOW,
  configRev: 7,
  home: '/home/alpha',
  caps: ['fs', 'git', 'chat'],
  engines: {
    agy: { status: 'ready', activeVersion: '1.0.0' },
    claude: { status: 'ready', activeVersion: '1.0.0' },
    codex: { status: 'ready', activeVersion: '1.0.0' },
    opencode: { status: 'ready', activeVersion: '1.0.0' },
  },
}

const PROJECT = {
  deviceId: 'dev-1',
  path: '/home/alpha/projects/starhive',
  addedAt: ISO_NOW,
}

function assert(condition, message) {
  if (!condition) throw new Error(`E2E 断言失败：${message}`)
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        server.close()
        reject(new Error('无法获取可用端口'))
        return
      }
      const { port } = addr
      server.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // 等待预览服务就绪
    }
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  throw new Error(`等待预览服务超时：${url}`)
}

async function maybeShot(page, name) {
  if (!SHOT_DIR) return
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false })
}

async function main() {
  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const previewProc = spawn(
    'pnpm',
    ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: WEB_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
  )

  const missions = {
    missionok001: {
      chatId: 'missionok001',
      title: 'Mission 验收 UI 与自动回收交付',
      projectPath: PROJECT.path,
      ledger: {
        schemaVersion: 1,
        goal: '完成 Mission 验收横幅、侧栏待验收置顶与 0-Token 自动回收机制。',
        phase: 'completed',
        milestones: [],
        stages: [
          {
            id: 's1',
            title: 'PR 1 · Broker 0-Token 自动回收',
            description: '实现 24h 宽限期回收与重启反熵补挂。',
            prompt: '目标：实现 24h 宽限期回收与重启反熵补挂。',
            projectPath: PROJECT.path,
            dependsOn: [],
            status: 'merged',
            advanceOn: 'pr_merged',
            chatId: 'stageok00001',
            startedAt: '2026-12-15T08:00:00.000Z',
            completedAt: '2026-12-15T08:25:00.000Z',
            artifacts: {
              branch: 'task/s1',
              prNumber: 612,
              prState: 'MERGED',
              prUrl: 'https://github.com/example/starhive/pull/612',
            },
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
          {
            id: 's2',
            title: 'PR 2 · Web 验收 UI 与直归档',
            description: '补齐交付 PR 清单横幅与一键验收并归档交互。',
            prompt: '目标：补齐交付 PR 清单横幅与一键验收并归档交互。',
            projectPath: PROJECT.path,
            dependsOn: ['s1'],
            status: 'merged',
            advanceOn: 'pr_merged',
            chatId: 'stageok00002',
            startedAt: '2026-12-15T08:30:00.000Z',
            completedAt: '2026-12-15T09:10:00.000Z',
            artifacts: {
              branch: 'task/s2',
              prNumber: 613,
              prState: 'MERGED',
              prUrl: 'https://github.com/example/starhive/pull/613',
            },
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
        ],
        budget: {
          maxAutoTurns: 8,
          autoTurnsUsed: 0,
          maxChildTasks: 8,
          childTasksCreated: 2,
          autoAdvanceEnabled: true,
        },
        updatedAt: ISO_NOW,
      },
      progress: {
        phase: 'completed',
        doneMilestones: 0,
        totalMilestones: 0,
        doneStages: 2,
        totalStages: 2,
        runningStages: 0,
        failedStages: 0,
        pausedStages: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
      },
    },
    missionblk01: {
      chatId: 'missionblk01',
      title: '含活跃子任务的已完成 Mission',
      projectPath: PROJECT.path,
      ledger: {
        schemaVersion: 1,
        goal: '验证存在 active_children 时点击验收并归档回退弹窗并支持级联归档。',
        phase: 'completed',
        milestones: [],
        stages: [
          {
            id: 'b1',
            title: '阶段 1 · 已合并 PR',
            description: '已合并但本地子任务尚未清理。',
            prompt: '目标：已合并。',
            projectPath: PROJECT.path,
            dependsOn: [],
            status: 'merged',
            advanceOn: 'pr_merged',
            chatId: 'childactive1',
            artifacts: { prNumber: 614, prState: 'MERGED' },
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
          {
            id: 'b2',
            title: '阶段 2 · 已跳过阶段',
            description: '跳过阶段需人工验收。',
            prompt: '目标：跳过。',
            projectPath: PROJECT.path,
            dependsOn: ['b1'],
            status: 'skipped',
            advanceOn: 'pr_merged',
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
        ],
        budget: {
          maxAutoTurns: 6,
          autoTurnsUsed: 0,
          maxChildTasks: 6,
          childTasksCreated: 1,
          autoAdvanceEnabled: true,
        },
        updatedAt: ISO_NOW,
      },
      progress: {
        phase: 'completed',
        doneMilestones: 0,
        totalMilestones: 0,
        doneStages: 2,
        totalStages: 2,
        runningStages: 0,
        failedStages: 0,
        pausedStages: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
      },
    },
  }

  let chats = [
    {
      chatId: 'normalmerged',
      engine: 'claude',
      kind: 'task',
      title: '普通已合并任务',
      cwd: PROJECT.path,
      projectPath: PROJECT.path,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 3,
      createdAt: ISO_NOW,
      updatedAt: '2026-12-15T10:05:00.000Z',
      worktree: { path: '/tmp/wt-normal', branch: 'task/normalmerged', baseBranch: 'master', managed: true },
    },
    {
      chatId: 'missionok001',
      engine: 'claude',
      kind: 'task',
      taskKind: 'orchestrator',
      title: missions.missionok001.title,
      cwd: PROJECT.path,
      projectPath: PROJECT.path,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 2,
      createdAt: ISO_NOW,
      updatedAt: '2026-12-15T09:50:00.000Z',
      missionProgress: missions.missionok001.progress,
    },
    {
      chatId: 'missionblk01',
      engine: 'claude',
      kind: 'task',
      taskKind: 'orchestrator',
      title: missions.missionblk01.title,
      cwd: PROJECT.path,
      projectPath: PROJECT.path,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 2,
      createdAt: ISO_NOW,
      updatedAt: '2026-12-15T09:40:00.000Z',
      missionProgress: missions.missionblk01.progress,
    },
  ]

  const archiveCalls = []
  const consoleErrors = []
  const pageErrors = []
  let browser
  let page

  try {
    await waitForHttp(baseUrl)
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    page = await context.newPage()

    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', err => {
      pageErrors.push(err instanceof Error ? err.message : String(err))
    })

    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url())
      const p = url.pathname
      let body = { ok: true }
      if (p === '/api/devices') body = { devices: [DEVICE] }
      else if (p === '/api/gateway') body = { version: '0.1.0', protocol: 1, startedAt: ISO_NOW }
      else if (p === '/api/updates') body = { updates: [] }
      else if (p === '/api/artifacts') body = { artifacts: [] }
      else if (p === '/api/config') {
        body = {
          rev: 7,
          params: {
            heartbeatIntervalMs: 5000,
            onlineTimeoutMs: 15000,
            maxWsBufferedBytes: 4 * 1024 * 1024,
          },
        }
      } else if (p === '/api/projects') body = { projects: [PROJECT] }
      else if (p === `/api/devices/${DEVICE.deviceId}/sessions`) body = { sessions: [] }
      else if (p === '/api/bots') body = { bots: [] }
      else if (p === '/api/auth/status') body = { configured: true, authenticated: true }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      })
    })

    await page.routeWebSocket('**/ws/ui*', ws => {
      ws.onMessage(raw => {
        let frame
        try {
          frame = JSON.parse(String(raw))
        } catch {
          return
        }
        if (frame.t !== 'req') return
        const reqBody = frame.body || {}
        let body = { ok: true }
        switch (frame.op) {
          case 'devices.subscribe':
          case 'devices.list':
            body = { devices: [DEVICE] }
            break
          case 'resume':
            body = { devices: [DEVICE], updates: [], terminals: [] }
            break
          case 'bot.listSummaries':
            body = { summaries: {}, offlineBotIds: [] }
            break
          case 'hostAgent.listSummaries': {
            const activeCount = chats.filter(c => !c.archived).length
            body = {
              summaries: [
                {
                  hostId: 'device',
                  scope: { kind: 'device' },
                  title: 'alpha-dev',
                  enabled: true,
                  turnState: 'idle',
                  modelSelection: { mode: 'system_default' },
                  activeTasksCount: activeCount,
                  pendingDecisionsCount: 0,
                  pendingProposalsCount: 0,
                  enabledCronsCount: 0,
                  lastSeq: 0,
                  compression: {
                    estimatedTokens: 800,
                    softBudgetTokens: 120000,
                    hardBudgetTokens: 180000,
                    compressedSpans: 0,
                    prunedToolResults: 0,
                    archiveDigestCount: 0,
                    memoryBytes: 0,
                  },
                  updatedAt: ISO_NOW,
                },
              ],
            }
            break
          }
          case 'hostAgent.get':
          case 'hostAgent.subscribe': {
            const activeList = chats.filter(c => !c.archived)
            const hostSummary = {
              hostId: 'device',
              scope: { kind: 'device' },
              title: 'alpha-dev',
              enabled: true,
              turnState: 'idle',
              modelSelection: { mode: 'system_default' },
              activeTasksCount: activeList.length,
              pendingDecisionsCount: 0,
              pendingProposalsCount: 0,
              enabledCronsCount: 0,
              lastSeq: 0,
              compression: {
                estimatedTokens: 800,
                softBudgetTokens: 120000,
                hardBudgetTokens: 180000,
                compressedSpans: 0,
                prunedToolResults: 0,
                archiveDigestCount: 0,
                memoryBytes: 0,
              },
              updatedAt: ISO_NOW,
            }
            const hostBoard = {
              generatedAt: ISO_NOW,
              scope: { kind: 'device' },
              activeTasks: activeList.map(c => ({
                chatId: c.chatId,
                title: c.title,
                engine: c.engine,
                projectPath: c.projectPath,
                deviceId: DEVICE.deviceId,
                turnState: c.turnState,
                ...(c.taskKind ? { taskKind: c.taskKind } : {}),
                ...(c.missionProgress ? { missionProgress: c.missionProgress } : {}),
                updatedAt: c.updatedAt,
              })),
              pendingDecisions: [],
              pendingTaskConfirmations: [],
              pendingProposalsCount: 0,
              enabledCronsCount: 0,
            }
            body =
              frame.op === 'hostAgent.get'
                ? { summary: hostSummary, board: hostBoard, memory: '', memoryUpdatedAt: ISO_NOW, projectMemories: {}, models: [] }
                : { hostId: 'device', summary: hostSummary, board: hostBoard, entries: [], hasMore: false, queue: [] }
            break
          }
          case 'hostAgent.history':
            body = { hostId: 'device', entries: [], hasMore: false }
            break
          case 'hostAgent.proposals.list':
            body = { proposals: [] }
            break
          case 'hostAgent.cron.list':
            body = { jobs: [], recentRuns: [] }
            break
          case 'hostAgent.triggers.list':
            body = { triggers: [], recentRuns: [] }
            break
          case 'hostAgent.flow.list':
            body = { flows: [] }
            break
          case 'hostAgent.flow.runs':
            body = { runs: [] }
            break
          case 'hostAgent.session.reviewList':
            body = { suggestions: [] }
            break
          case 'workspace.get':
            body = { projects: [PROJECT] }
            break
          case 'chat.list':
            body = { chats: chats.filter(c => !c.archived) }
            break
          case 'session.list':
            body = { sessions: [] }
            break
          case 'scm.projectGet':
            body = { projectPath: PROJECT.path, bound: false, config: {} }
            break
          case 'mission.get':
            body = missions[reqBody.chatId] || missions.missionok001
            break
          case 'task.archive': {
            archiveCalls.push(reqBody)
            if (reqBody.chatId === 'missionblk01' && reqBody.archiveChildren !== true && reqBody.force !== true) {
              body = {
                archived: false,
                blocked: { reason: 'active_children', activeChildIds: ['childactive1'] },
              }
            } else {
              chats = chats.map(c => (c.chatId === reqBody.chatId ? { ...c, archived: true } : c))
              body = {
                archived: true,
                reason: 'completed',
                cleanup: {
                  worktreeRemoved: false,
                  branchDeleted: false,
                  terminalsKilled: 0,
                  sharedByOthers: false,
                },
              }
            }
            break
          }
          case 'hostAgent.list':
          case 'bot.list':
            body = { bots: [], hosts: [] }
            break
          case 'chat.catalog':
            body = {
              engine: 'claude',
              features: [],
              models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', contextWindow: 200000 }],
              modes: ['default'],
              current: { mode: 'default', model: 'claude-sonnet-4' },
            }
            break
          case 'chat.history':
            body = { events: [], hasMore: false }
            break
          default:
            body = { ok: true }
            break
        }
        ws.send(JSON.stringify({ t: 'res', id: frame.id, ok: true, body }))
      })
    })

    await page.addInitScript(() => {
      localStorage.setItem('starhive.v2.sidebarTab', 'hosts')
      localStorage.setItem('starhive.appearance', 'light')
    })

    await page.goto(baseUrl, { waitUntil: 'networkidle' })

    // 1. 进入 alpha-dev Host 控制面板，打开已完成 Mission 预览
    await page.getByText('alpha-dev').first().click()
    const missionCardOk = page.getByTestId('host-control-task-missionok001')
    await missionCardOk.waitFor({ timeout: 10000 })
    await missionCardOk.click()

    // 2. 验证 HostCanvasMissionPreview 顶栏「验收并归档」按钮、嵌入式交付 PR 清单横幅与右侧状态栏交付成果
    const banner = page.getByTestId('mission-completion-banner')
    await banner.waitFor({ timeout: 10000 })
    const bannerText = (await banner.textContent()) || ''
    assert(bannerText.includes('已完成 · 待验收'), '交付横幅应包含「已完成 · 待验收」')
    assert(bannerText.includes('#612 已合并') && bannerText.includes('#613 已合并'), '应展示交付 PR #612 与 #613')
    assert(
      (await page.getByTestId('host-mission-btn-accept-archive').textContent()) === '验收并归档',
      'Host 预览顶栏按钮应为「验收并归档」',
    )

    // 展开右侧编排概览状态栏，验证交付成果卡片与验收按钮
    await page.getByTestId('host-task-toggle-status-rail').click()
    await page.getByTestId('host-mission-sidebar-delivery').waitFor({ timeout: 5000 })
    assert(
      ((await page.getByTestId('host-mission-sidebar-delivery').textContent()) || '').includes('#612 已合并'),
      '右侧状态栏应展示交付 PR 清单',
    )
    await maybeShot(page, '01-mission-preview-banner-and-sidebar-light.png')
    await page.getByTestId('host-task-toggle-status-rail').click()

    // 3. 点击「进入主会话 ↗」切到完整 MissionBoard 视图，验证顶栏 + 交付横幅 + 一键直归档 + Toast
    await page.getByTestId('host-mission-enter-page-btn').click()
    await page.getByTestId('mission-header-btn-accept-archive').waitFor({ timeout: 10000 })
    await banner.waitFor({ timeout: 10000 })
    await maybeShot(page, '02-mission-board-completed-banner-light.png')

    await page.getByTestId('mission-btn-accept-archive').click()
    await page.getByText('已验收并归档 Mission「Mission 验收 UI 与自动回收交付」').waitFor({ timeout: 8000 })
    assert((await page.getByTestId('mission-archive-active-children').count()) === 0, '无阻塞时不应弹出确认框')
    await maybeShot(page, '03-mission-direct-archived-toast.png')

    // 4. 返回 alpha-dev Host 面板，打开含 active_children 与 skipped 阶段的已完成 Mission
    await page.getByText('alpha-dev').first().click()
    const missionCardBlk = page.getByTestId('host-control-task-missionblk01')
    await missionCardBlk.waitFor({ timeout: 10000 })
    await missionCardBlk.click()
    await banner.waitFor({ timeout: 10000 })
    assert(
      ((await banner.textContent()) || '').includes('含 1 个已跳过阶段，请人工验收后归档'),
      '含 skipped 阶段的 Mission 应提示需人工验收',
    )

    // 5. 点击「验收并归档」-> 因 active_children 回退弹出 TaskArchiveDialog，验证 Mission 专用标题与级联归档
    await page.getByTestId('mission-btn-accept-archive').click()
    await page.getByTestId('mission-archive-active-children').waitFor({ timeout: 8000 })
    assert(
      (await page.getByRole('heading', { name: 'Mission 存在未归档子任务' }).count()) === 1,
      '应展示 Mission 专用阻塞弹窗标题',
    )
    await maybeShot(page, '04-mission-active-children-fallback-dialog.png')

    await page.getByTestId('mission-archive-children-btn').click()
    await page.getByTestId('mission-archive-active-children').waitFor({ state: 'detached', timeout: 8000 })
    assert(
      archiveCalls.some(c => c.chatId === 'missionblk01' && c.archiveChildren === true),
      '应发送 archiveChildren=true RPC 完成级联归档',
    )

    assert(consoleErrors.length === 0, `存在控制台错误: ${consoleErrors.join('; ')}`)
    assert(pageErrors.length === 0, `存在页面未捕获异常: ${pageErrors.join('; ')}`)
    console.log('✓ Playwright E2E 验证全部通过：侧栏待验收置顶、交付 PR 横幅、一键直归档+Toast 与 active_children 回退弹窗')
  } catch (err) {
    const bodyText = await page?.evaluate(() => document.body.innerText).catch(() => '')
    console.error('E2E 诊断:', { consoleErrors, pageErrors, archiveCalls, bodyText: String(bodyText).slice(0, 800) })
    throw err
  } finally {
    if (browser) await browser.close()
    previewProc.kill('SIGTERM')
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
