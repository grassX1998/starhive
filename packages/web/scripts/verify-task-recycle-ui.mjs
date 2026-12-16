import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')
const SHOT_DIR = process.env.E2E_SHOT_DIR || ''

const NOW_MS = Date.now()
const ISO_NOW = new Date(NOW_MS).toISOString()
const ISO_STALLED = new Date(NOW_MS - 26 * 60 * 60_000).toISOString()
const ISO_COUNTDOWN = new Date(NOW_MS + 8 * 60_000).toISOString()
const ISO_ARCHIVED_1 = new Date(NOW_MS - 15 * 60_000).toISOString()
const ISO_ARCHIVED_2 = new Date(NOW_MS - 45 * 60_000).toISOString()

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
  metrics: {
    cpuLoad: { load1: 0.2, load5: 0.15, load15: 0.1 },
    mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 4 * 1024 ** 3 },
    disk: { totalBytes: 256 * 1024 ** 3, usedBytes: 64 * 1024 ** 3 },
    uptimeSec: 3600,
  },
}
const PROJECT = { deviceId: 'dev-1', path: '/home/alpha/projects/starhive', addedAt: ISO_NOW }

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
      // wait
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

  const recyclePolicies = { taskops00001: 'on_idle_grace' }
  const recordedSetRecyclePolicies = []

  const getChats = () => [
    {
      chatId: 'taskops00001',
      engine: 'agy',
      mode: 'default',
      cwd: PROJECT.path,
      kind: 'task',
      taskIntent: 'ops',
      recyclePolicy: recyclePolicies.taskops00001,
      ...(recyclePolicies.taskops00001 !== 'manual' ? { autoRecycleAt: ISO_COUNTDOWN } : {}),
      projectPath: PROJECT.path,
      title: '节点磁盘健康巡检',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      workspace: { mode: 'inplace', rootPath: PROJECT.path, vcsKind: 'git-remote' },
    },
    {
      chatId: 'taskstalled1',
      engine: 'agy',
      mode: 'default',
      cwd: '/home/alpha/.worktrees/starhive/taskstalled1',
      kind: 'task',
      taskIntent: 'explore',
      recyclePolicy: 'on_idle_grace',
      recycleStalled: true,
      projectPath: PROJECT.path,
      title: '滞留只读架构调研',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: ISO_STALLED,
      updatedAt: ISO_STALLED,
      worktree: {
        path: '/home/alpha/.worktrees/starhive/taskstalled1',
        branch: 'task/explore-stalled',
        baseBranch: 'master',
        managed: true,
      },
      workspace: {
        mode: 'worktree',
        rootPath: '/home/alpha/.worktrees/starhive/taskstalled1',
        vcsKind: 'git-remote',
        readonly: true,
      },
    },
    {
      chatId: 'taskclosedp1',
      engine: 'agy',
      mode: 'default',
      cwd: '/home/alpha/.worktrees/starhive/taskclosedp1',
      kind: 'task',
      taskIntent: 'execute',
      projectPath: PROJECT.path,
      title: '已关闭PR待确认任务',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      worktree: {
        path: '/home/alpha/.worktrees/starhive/taskclosedp1',
        branch: 'task/pr-closed',
        baseBranch: 'master',
        managed: true,
      },
      workspace: {
        mode: 'worktree',
        rootPath: '/home/alpha/.worktrees/starhive/taskclosedp1',
        vcsKind: 'git-remote',
      },
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/starhive',
        branch: 'task/pr-closed',
        baseBranch: 'master',
        pr: {
          number: 308,
          title: 'Abandoned experiment PR',
          url: 'https://github.com/org/starhive/pull/308',
          state: 'closed',
          draft: false,
          hasConflicts: false,
          autoMergeEnabled: false,
        },
        ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: false,
        syncedAt: ISO_NOW,
      },
    },
  ]

  const recentAutoArchived = [
    {
      chatId: 'taskarch0001',
      title: 'Nginx 证书到期巡检',
      projectPath: PROJECT.path,
      archivedAt: ISO_ARCHIVED_1,
      summary: '设备运维完成，自动安全归档任务「Nginx 证书到期巡检」(taskarch0001)',
      taskIntent: 'ops',
    },
    {
      chatId: 'taskarch0002',
      title: '缓存命中率只读调研',
      projectPath: PROJECT.path,
      archivedAt: ISO_ARCHIVED_2,
      summary: '只读调研完成，自动安全归档任务「缓存命中率只读调研」(taskarch0002)',
      taskIntent: 'explore',
    },
  ]

  let browser
  let page
  const consoleErrors = []
  const pageErrors = []
  try {
    await waitForHttp(baseUrl)
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
    page = await context.newPage()
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    page.on('pageerror', error => { pageErrors.push(error.message) })

    await page.route('**/api/**', async route => {
      const p = new URL(route.request().url()).pathname
      let body = { ok: true }
      if (p === '/api/devices') body = { devices: [DEVICE] }
      else if (p === '/api/gateway') body = { version: '0.1.0', protocol: 1, startedAt: ISO_NOW }
      else if (p === '/api/updates') body = { updates: [] }
      else if (p === '/api/artifacts') body = { artifacts: [] }
      else if (p === '/api/config') body = { rev: 7, params: { heartbeatIntervalMs: 5000, onlineTimeoutMs: 15000, maxWsBufferedBytes: 4 * 1024 * 1024 } }
      else if (p === '/api/projects') body = { projects: [PROJECT] }
      else if (p === `/api/devices/${DEVICE.deviceId}/sessions`) body = { sessions: [] }
      else if (p === '/api/bots') body = { bots: [], tags: {} }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    })

    await page.routeWebSocket('**/ws/ui*', ws => {
      ws.onMessage(raw => {
        if (typeof raw !== 'string') return
        let frame
        try { frame = JSON.parse(raw) } catch { return }
        if (frame.t !== 'req') return
        const reqBody = frame.body ?? {}
        let body = {}
        switch (frame.op) {
          case 'devices.subscribe': body = { devices: [DEVICE] }; break
          case 'resume': body = { devices: [DEVICE], updates: [], terminals: [] }; break
          case 'chat.list': body = { chats: getChats() }; break
          case 'chat.subscribe': {
            const summary = getChats().find(c => c.chatId === reqBody.chatId) ?? {
              chatId: reqBody.chatId,
              engine: 'agy',
              mode: 'default',
              cwd: PROJECT.path,
              kind: 'task',
              taskIntent: 'ops',
              archived: true,
              projectPath: PROJECT.path,
              title: 'Nginx 证书到期巡检',
              turnState: 'idle',
              pendingApprovals: 0,
              lastSeq: 1,
              createdAt: ISO_ARCHIVED_1,
              updatedAt: ISO_ARCHIVED_1,
            }
            body = { subscriptionId: `sub-${summary.chatId}`, summary, replayTo: 0 }
            break
          }
          case 'fs.list': body = { entries: [{ name: 'README.md', type: 'file', size: 16, mtimeMs: 1732400000000 }] }; break
          case 'git.status': body = { branch: 'master', ahead: 0, behind: 0, changes: [] }; break
          case 'git.branches': body = { current: 'master', branches: [{ name: 'master', current: true }] }; break
          case 'git.mergeCheck': body = { isAncestor: false, hasCommits: true, dirtyFiles: 0, unpushedCommits: 0, headSha: 'abc1234' }; break
          case 'project.inspect':
            body = {
              projectPath: PROJECT.path, exists: true, vcsKind: 'git-remote', gitInstalled: true, isGitRepo: true,
              hasCommits: true, hasRemotes: true, remotes: [{ name: 'origin', url: 'https://github.com/org/starhive.git' }],
              defaultBranch: 'master', scmBound: true, supportedTaskModes: ['worktree'], defaultTaskMode: 'worktree', activeInplaceTasks: [],
            }
            break
          case 'scm.projectGet':
            body = { projectPath: PROJECT.path, config: { remoteName: 'origin', ciMonitorEnabled: true }, detected: { remotes: [] } }
            break
          case 'hostAgent.get':
          case 'hostAgent.subscribe':
          case 'hostAgent.stateBoard': {
            const board = {
              scope: { kind: 'device' },
              generatedAt: ISO_NOW,
              activeTasks: [
                {
                  chatId: 'taskops00001',
                  title: '节点磁盘健康巡检',
                  engine: 'agy',
                  projectPath: PROJECT.path,
                  taskIntent: 'ops',
                  recyclePolicy: recyclePolicies.taskops00001,
                  ...(recyclePolicies.taskops00001 !== 'manual' ? { autoRecycleAt: ISO_COUNTDOWN } : {}),
                  turnState: 'idle',
                  updatedAt: ISO_NOW,
                },
                {
                  chatId: 'taskstalled1',
                  title: '滞留只读架构调研',
                  engine: 'agy',
                  projectPath: PROJECT.path,
                  branch: 'task/explore-stalled',
                  taskIntent: 'explore',
                  recycleStalled: true,
                  recycleBlockedReason: 'dirty_files',
                  turnState: 'idle',
                  updatedAt: ISO_STALLED,
                },
                {
                  chatId: 'taskclosedp1',
                  title: '已关闭PR待确认任务',
                  engine: 'agy',
                  projectPath: PROJECT.path,
                  branch: 'task/pr-closed',
                  taskIntent: 'execute',
                  prNumber: 308,
                  prState: 'closed',
                  turnState: 'idle',
                  updatedAt: ISO_NOW,
                },
              ],
              recentAutoArchived,
              pendingDecisions: [],
              pendingTaskConfirmations: [],
              pendingProposalsCount: 0,
              enabledCronsCount: 0,
              projectOverviews: [
                {
                  hostId: 'host_dev00001',
                  projectPath: PROJECT.path,
                  activeTasks: 3,
                  blockedDecisions: 0,
                  pendingProposals: 0,
                  enabledCrons: 0,
                },
              ],
            }
            const summary = {
              hostId: 'host_dev00001',
              scope: { kind: 'device' },
              title: 'alpha-dev Host',
              turnState: 'idle',
              modelSelection: { mode: 'auto' },
              activeTasksCount: 3,
              pendingDecisionsCount: 0,
              pendingProposalsCount: 0,
              enabledCronsCount: 0,
              singleHostMode: true,
              compression: {
                estimatedTokens: 120,
                softBudgetTokens: 80000,
                hardBudgetTokens: 120000,
                compressedSpans: 0,
                prunedToolResults: 0,
                archiveDigestCount: 2,
                memoryBytes: 0,
              },
              lastSeq: 1,
              updatedAt: ISO_NOW,
            }
            body =
              frame.op === 'hostAgent.stateBoard'
                ? { board }
                : frame.op === 'hostAgent.subscribe'
                  ? { hostId: summary.hostId, summary, board, entries: [] }
                  : { summary, memory: '', projectMemories: {}, board, models: [] }
            break
          }
          case 'hostAgent.proposals.list':
          case 'hostAgent.listProposals':
            body = { proposals: [] }
            break
          case 'hostAgent.cron.list':
          case 'cron.list':
            body = { jobs: [], recentRuns: [] }
            break
          case 'task.setRecyclePolicy': {
            recordedSetRecyclePolicies.push(reqBody)
            const prev = recyclePolicies[reqBody.chatId]
            recyclePolicies[reqBody.chatId] = reqBody.recyclePolicy
            body = {
              chatId: reqBody.chatId,
              ...(prev !== undefined ? { previousRecyclePolicy: prev } : {}),
              recyclePolicy: reqBody.recyclePolicy,
            }
            ws.send(JSON.stringify({ t: 'evt', op: 'chats.changed', body: { deviceId: DEVICE.deviceId } }))
            break
          }
          default: body = {}
        }
        ws.send(JSON.stringify({ t: 'res', id: frame.id, ok: true, body }))
      })
    })

    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.getByTestId('draft-intent-group').waitFor({ timeout: 10000 })
    await page.getByRole('button', { name: /本机 Host/ }).first().click()

    // 1. 验证右侧子任务面板：滞留 >24h、PR已关闭、以及默认折叠的「最近自动回收」
    const stalledBadge = page.getByTestId('host-control-task-stalled-taskstalled1')
    await stalledBadge.waitFor({ timeout: 10000 })
    assert((await stalledBadge.textContent())?.includes('已滞留 >24h'), '滞留任务应展示 >24h 提醒')

    const prClosedBadge = page.getByTestId('host-control-task-pr-closed-taskclosedp1')
    assert((await prClosedBadge.textContent())?.includes('PR已关闭 · 待确认回收'), 'PR已关闭任务应展示待确认回收提醒')

    assert((await page.getByTestId('recent-auto-archived-list').count()) === 0, '最近自动回收应默认折叠')
    await page.getByTestId('recent-auto-archived-toggle').click()
    await page.getByTestId('recent-auto-archived-list').waitFor({ timeout: 5000 })
    await page.getByTestId('recent-auto-archived-item-taskarch0001').click()
    await page.waitForTimeout(300)
    await maybeShot(page, 'e2e-recent-auto-archived.png')

    // 2. 进入倒计时中的 ops 任务：验证倒计时与「保持活跃」锁定防回收
    await page.getByTestId('host-control-task-more-taskops00001').click()
    await page.getByTestId('host-control-task-menu-taskops00001').getByRole('menuitem', { name: /进会话/ }).click()
    const countdown = page.getByTestId('task-auto-recycle-countdown')
    await countdown.waitFor({ timeout: 10000 })
    assert((await countdown.textContent())?.includes('已完成 · 将在'), '任务顶栏应展示自动归档倒计时')
    await maybeShot(page, 'e2e-task-countdown.png')

    await page.getByTestId('task-keep-active-btn').click()
    const lockedBadge = page.getByTestId('task-recycle-locked-badge')
    await lockedBadge.waitFor({ timeout: 10000 })
    assert((await countdown.count()) === 0, '点击保持活跃后倒计时应消失')
    assert(
      recordedSetRecyclePolicies.length === 1 &&
        recordedSetRecyclePolicies[0].chatId === 'taskops00001' &&
        recordedSetRecyclePolicies[0].recyclePolicy === 'manual',
      `task.setRecyclePolicy 调用不符合预期: ${JSON.stringify(recordedSetRecyclePolicies)}`,
    )
    await maybeShot(page, 'e2e-task-locked.png')

    assert(consoleErrors.length === 0, `存在控制台错误: ${consoleErrors.join('; ')}`)
    assert(pageErrors.length === 0, `存在页面未捕获异常: ${pageErrors.join('; ')}`)
    console.log('✓ Playwright E2E 验证全部通过：最近自动回收折叠回溯、滞留>24h、PR已关闭与顶栏倒计时/保持活跃')
  } catch (err) {
    const bodyText = await page?.evaluate(() => document.body.innerText).catch(() => '')
    console.error('E2E 诊断:', { consoleErrors, pageErrors, bodyText: String(bodyText).slice(0, 800) })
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
