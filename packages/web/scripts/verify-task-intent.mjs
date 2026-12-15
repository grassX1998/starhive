import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')
const SHOT_DIR = process.env.E2E_SHOT_DIR || ''

const ISO_NOW = '2026-12-15T12:00:00.000Z'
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
    cpuLoad: { load1: 0.25, load5: 0.2, load15: 0.15 },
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

  const intents = { taskexplore1: 'explore', taskplan0001: 'plan' }
  const recordedCreateTasks = []
  const recordedSetIntents = []

  const getChats = () => [
    {
      chatId: 'taskexplore1',
      engine: 'agy',
      mode: 'default',
      cwd: '/home/alpha/.worktrees/starhive/taskexplore1',
      kind: 'task',
      taskIntent: intents.taskexplore1,
      projectPath: PROJECT.path,
      title: '只读调研任务',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      worktree: {
        path: '/home/alpha/.worktrees/starhive/taskexplore1',
        branch: 'task/explore-arch',
        baseBranch: 'master',
        managed: true,
      },
      workspace: {
        mode: 'worktree',
        rootPath: '/home/alpha/.worktrees/starhive/taskexplore1',
        vcsKind: 'git-remote',
        readonly: true,
      },
    },
    {
      chatId: 'taskplan0001',
      engine: 'agy',
      mode: 'default',
      cwd: '/home/alpha/.worktrees/starhive/taskplan0001',
      kind: 'task',
      taskIntent: intents.taskplan0001,
      projectPath: PROJECT.path,
      title: '方案设计任务',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 2,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      worktree: {
        path: '/home/alpha/.worktrees/starhive/taskplan0001',
        branch: 'task/plan-intent',
        baseBranch: 'master',
        managed: true,
      },
      workspace: {
        mode: 'worktree',
        rootPath: '/home/alpha/.worktrees/starhive/taskplan0001',
        vcsKind: 'git-remote',
      },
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
            const summary = getChats().find(c => c.chatId === reqBody.chatId) ?? getChats()[0]
            body = { subscriptionId: `sub-${summary.chatId}`, summary, replayTo: summary.lastSeq }
            break
          }
          case 'fs.list': body = { entries: [{ name: 'README.md', type: 'file', size: 16, mtimeMs: 1732400000000 }] }; break
          case 'git.status': body = { branch: 'task/plan-intent', ahead: 1, behind: 0, changes: [] }; break
          case 'git.branches': body = { current: 'master', branches: [{ name: 'master', current: true }] }; break
          case 'git.mergeCheck': body = { isAncestor: false, hasCommits: true, dirtyFiles: 1, unpushedCommits: 1, headSha: 'abc1234' }; break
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
          case 'task.create':
            recordedCreateTasks.push(reqBody)
            body = { chatId: 'taskcreate01', worktree: { path: '/tmp/wt', branch: 'task/new', baseBranch: 'master' } }
            break
          case 'hostAgent.get':
          case 'hostAgent.subscribe':
          case 'hostAgent.stateBoard': {
            const board = {
              scope: { kind: 'device' },
              generatedAt: ISO_NOW,
              activeTasks: getChats().map(c => ({
                chatId: c.chatId,
                title: c.title,
                engine: c.engine,
                projectPath: c.projectPath,
                branch: c.worktree.branch,
                taskIntent: c.taskIntent,
                turnState: 'idle',
                updatedAt: ISO_NOW,
              })),
              pendingDecisions: [],
              pendingTaskConfirmations: [],
              pendingProposalsCount: 0,
              enabledCronsCount: 0,
              projectOverviews: [
                {
                  hostId: 'host_dev00001',
                  projectPath: PROJECT.path,
                  activeTasks: 2,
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
              activeTasksCount: 2,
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
                archiveDigestCount: 0,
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
          case 'task.setIntent': {
            recordedSetIntents.push(reqBody)
            const prev = intents[reqBody.chatId] ?? 'execute'
            intents[reqBody.chatId] = reqBody.taskIntent
            body = {
              chatId: reqBody.chatId,
              previousIntent: prev,
              taskIntent: reqBody.taskIntent,
              effectiveDeliveryMode: reqBody.taskIntent === 'execute' ? 'autopilot' : reqBody.taskIntent === 'plan' ? 'manual' : 'none',
              notified: true,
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

    // 1. TaskDraftView: select explore intent & create task
    await page.getByTestId('draft-intent-explore').click()
    assert((await page.getByTestId('draft-intent-explore').getAttribute('aria-checked')) === 'true', '应选中调研意图')
    await maybeShot(page, 'e2e-task-draft-intent-explore.png')
    await page.getByPlaceholder(/描述这项任务的目标/).fill('调研 taskIntent 架构')
    await page.getByRole('button', { name: '发送并创建 Task' }).click()
    await page.waitForTimeout(300)
    assert(recordedCreateTasks.length === 1 && recordedCreateTasks[0].taskIntent === 'explore', 'task.create 应透传 taskIntent=explore')

    // 2. Open explore task via Host panel: verify read-only badge and no deliver/promote buttons
    await page.getByRole('button', { name: /本机 Host/ }).first().click()
    await page.getByTestId('host-control-task-acts-taskexplore1').getByRole('button', { name: /进会话/ }).click()
    const exploreBadge = page.getByTestId('task-intent-badge')
    await exploreBadge.waitFor({ timeout: 10000 })
    assert((await exploreBadge.getAttribute('data-intent')) === 'explore', '只读调研任务应展示 explore 意图标识')
    assert((await page.getByTestId('task-intent-to-execute-btn').count()) === 0, 'explore 任务不应显示「转为执行」按钮')
    assert((await page.getByTestId('task-deliver-now-btn').count()) === 0, 'explore 任务不应显示「提交并交付」按钮')
    await maybeShot(page, 'e2e-task-context-explore.png')

    // 3. Switch sidebar to Host tab -> alpha-dev -> open plan task: verify plan badge + one-click hot-switch to execute
    await page.getByText('Host', { exact: true }).first().click()
    await page.getByText('alpha-dev', { exact: true }).first().click()
    await page.getByTestId('host-control-task-acts-taskplan0001').getByRole('button', { name: /进会话/ }).click()
    await page.getByTestId('task-intent-to-execute-btn').waitFor({ timeout: 10000 })
    assert((await page.getByTestId('task-intent-badge').getAttribute('data-intent')) === 'plan', '方案任务应展示 plan 意图标识')
    await maybeShot(page, 'e2e-task-context-plan.png')

    await page.getByTestId('task-intent-to-execute-btn').click()
    await page.getByTestId('task-intent-to-execute-btn').waitFor({ state: 'hidden', timeout: 10000 })
    assert((await page.getByTestId('task-intent-badge').getAttribute('data-intent')) === 'execute', '热切后意图标识应实时更新为 execute')
    assert(
      recordedSetIntents.length === 1 &&
        recordedSetIntents[0].chatId === 'taskplan0001' &&
        recordedSetIntents[0].taskIntent === 'execute',
      `task.setIntent 调用不符合预期: ${JSON.stringify(recordedSetIntents)}`,
    )
    await maybeShot(page, 'e2e-task-context-after-promote.png')

    assert(consoleErrors.length === 0, `存在控制台错误: ${consoleErrors.join('; ')}`)
    assert(pageErrors.length === 0, `存在页面未捕获异常: ${pageErrors.join('; ')}`)
    console.log('✓ Playwright E2E 验证全部通过：explore/plan/execute 创建、状态栏标识与一键热切')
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
