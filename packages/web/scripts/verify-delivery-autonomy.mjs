import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')
const SHOT_DIR = process.env.E2E_SHOT_DIR || ''

const ISO_NOW = '2026-12-14T12:00:00.000Z'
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

function makeRemoteStatus(phase, syncedAt = ISO_NOW) {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/starhive',
    branch: 'task/autopilot-ui',
    baseBranch: 'master',
    pr: {
      number: 250,
      title: 'feat: delivery autonomy ui',
      url: 'https://github.com/org/starhive/pull/250',
      state: 'open',
      draft: false,
      autoMergeEnabled: phase !== 'paused',
    },
    ci: {
      state: 'running',
      total: 3,
      passed: 1,
      failed: 0,
      pending: 2,
      checks: [],
    },
    mergedIntoBase: false,
    delivery: {
      phase,
      policy: {
        autoMerge: true,
        autoMergeMode: 'native',
        mergeMethod: 'squash',
        autoFixCi: true,
        autoResolveConflict: true,
        conflictStrategy: 'merge',
        maxCiFixRounds: 3,
        maxConflictRounds: 2,
      },
      ciFixRounds: 0,
      conflictRounds: 0,
      ...(phase === 'paused' ? { pausedReason: '用户一键急停并接管' } : {}),
      updatedAt: syncedAt,
    },
    syncedAt,
  }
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

  let previewStderr = ''
  previewProc.stderr?.on('data', chunk => {
    previewStderr += String(chunk)
  })

  // Stateful mock backend
  let nodeDeliveryDefaults = undefined
  let projectScmConfig = {
    remoteName: 'origin',
    defaultBranch: 'master',
    ciMonitorEnabled: true,
    deliveryDefaults: {
      defaultMergeMethod: 'squash',
      allowBrokerFallbackMerge: true,
      conflictStrategy: 'merge',
      maxCiFixRounds: 6,
      maxConflictRounds: 5,
    },
  }
  let taskPhase = 'watching'
  let taskSyncSeq = 1
  const hostDeliveryPhases = {
    taskauto0001: 'watching',
    taskauto0002: 'fixing_ci',
  }
  const recordedCreateTasks = []
  const recordedDeliveryUpdates = []

  const getChats = () => [
    {
      chatId: 'taskauto0001',
      engine: 'agy',
      mode: 'default',
      cwd: '/home/alpha/.worktrees/starhive/taskauto0001',
      kind: 'task',
      projectPath: PROJECT.path,
      title: '自动托管交付任务',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 3,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      worktree: {
        path: '/home/alpha/.worktrees/starhive/taskauto0001',
        branch: 'task/autopilot-ui',
        baseBranch: 'master',
        managed: true,
      },
      remoteStatus: makeRemoteStatus(taskPhase, `2026-12-14T12:0${taskSyncSeq}:00.000Z`),
    },
  ]

  const getHostBoard = () => ({
    scope: { kind: 'device' },
    generatedAt: ISO_NOW,
    activeTasks: [
      {
        chatId: 'taskauto0001',
        title: '自动托管交付任务',
        engine: 'agy',
        projectPath: PROJECT.path,
        branch: 'task/autopilot-ui',
        turnState: 'idle',
        prNumber: 250,
        prState: 'open',
        autoMerge: true,
        deliveryPhase: hostDeliveryPhases.taskauto0001,
        updatedAt: ISO_NOW,
      },
      {
        chatId: 'taskauto0002',
        title: '自动修 CI 托管任务',
        engine: 'claude',
        projectPath: PROJECT.path,
        branch: 'task/fix-ci',
        turnState: 'idle',
        prNumber: 251,
        prState: 'open',
        autoMerge: true,
        deliveryPhase: hostDeliveryPhases.taskauto0002,
        updatedAt: ISO_NOW,
      },
    ],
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
  })

  let browser
  let page
  const consoleErrors = []
  const pageErrors = []
  try {
    await waitForHttp(baseUrl)
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    })
    page = await context.newPage()
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', error => {
      pageErrors.push(error.message)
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
      else if (p === '/api/bots') body = { bots: [], tags: {} }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      })
    })

    await page.routeWebSocket('**/ws/ui*', ws => {
      ws.onMessage(raw => {
        if (typeof raw !== 'string') return
        let frame
        try {
          frame = JSON.parse(raw)
        } catch {
          return
        }
        if (frame.t !== 'req') return
        const reqBody = frame.body ?? {}
        let body = {}
        switch (frame.op) {
          case 'devices.subscribe':
            body = { devices: [DEVICE] }
            break
          case 'resume':
            body = { devices: [DEVICE], updates: [], terminals: [] }
            break
          case 'chat.list':
            body = { chats: getChats() }
            break
          case 'chat.subscribe':
            body = {
              subscriptionId: 'sub00001',
              summary: getChats()[0],
              replayTo: 3,
            }
            break
          case 'fs.list':
            body = { entries: [{ name: 'README.md', type: 'file', size: 16, mtimeMs: 1732400000000 }] }
            break
          case 'git.status':
            body = { branch: 'task/autopilot-ui', ahead: 1, behind: 0, changes: [] }
            break
          case 'git.branches':
            body = {
              current: 'master',
              branches: [
                { name: 'master', current: true },
                { name: 'origin/master', current: false, remote: true },
              ],
            }
            break
          case 'git.mergeCheck':
            body = {
              isAncestor: false,
              hasCommits: true,
              dirtyFiles: 0,
              unpushedCommits: 0,
              headSha: 'abc1234',
            }
            break
          case 'project.inspect':
            body = {
              projectPath: PROJECT.path,
              exists: true,
              vcsKind: 'git-remote',
              gitInstalled: true,
              isGitRepo: true,
              hasCommits: true,
              hasRemotes: true,
              remotes: [
                {
                  name: 'origin',
                  url: 'git@github.com:org/starhive.git',
                  transport: 'ssh',
                  host: 'github.com',
                  ownerRepo: 'org/starhive',
                  provider: 'github',
                },
              ],
              defaultBranch: 'master',
              scmBound: true,
              supportedTaskModes: ['worktree'],
              defaultTaskMode: 'worktree',
              activeInplaceTasks: [],
            }
            break
          case 'scm.accountList':
            body = { accounts: [] }
            break
          case 'scm.projectGet':
            body = {
              detected: {
                remotes: [
                  {
                    name: 'origin',
                    url: 'git@github.com:org/starhive.git',
                    transport: 'ssh',
                    host: 'github.com',
                    ownerRepo: 'org/starhive',
                    provider: 'github',
                  },
                ],
                defaultBranch: 'master',
              },
              config: projectScmConfig,
              ...(nodeDeliveryDefaults !== undefined ? { nodeDeliveryDefaults } : {}),
              vcsKind: 'git-remote',
              isGitRepo: true,
            }
            break
          case 'scm.projectPut':
            projectScmConfig = reqBody.config
            body = { config: projectScmConfig }
            break
          case 'scm.nodeDeliveryGet':
            body = nodeDeliveryDefaults !== undefined ? { deliveryDefaults: nodeDeliveryDefaults } : {}
            break
          case 'scm.nodeDeliveryPut':
            nodeDeliveryDefaults = reqBody.deliveryDefaults
            body = nodeDeliveryDefaults !== undefined ? { deliveryDefaults: nodeDeliveryDefaults } : {}
            break
          case 'task.create':
            recordedCreateTasks.push(reqBody)
            body = {
              chatId: 'taske2enew01',
              worktree: {
                path: '/home/alpha/.worktrees/starhive/taske2enew01',
                branch: 'task/e2e',
                baseBranch: 'master',
              },
            }
            break
          case 'task.deliveryUpdate': {
            recordedDeliveryUpdates.push(reqBody)
            const nextPhase = reqBody.action === 'pause' ? 'paused' : 'watching'
            if (reqBody.chatId === 'taskauto0001') taskPhase = nextPhase
            if (reqBody.chatId in hostDeliveryPhases) hostDeliveryPhases[reqBody.chatId] = nextPhase
            taskSyncSeq += 1
            const nextRemote = makeRemoteStatus(
              nextPhase,
              `2026-12-14T12:0${taskSyncSeq}:00.000Z`,
            )
            body = { delivery: nextRemote.delivery, remoteStatus: nextRemote }
            break
          }
          case 'hostAgent.get':
          case 'hostAgent.subscribe': {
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
            if (frame.op === 'hostAgent.subscribe') {
              body = {
                hostId: summary.hostId,
                summary,
                board: getHostBoard(),
                entries: [],
              }
            } else {
              body = {
                summary,
                memory: '',
                projectMemories: {},
                board: getHostBoard(),
                models: [],
              }
            }
            break
          }
          case 'hostAgent.stateBoard':
            body = { board: getHostBoard() }
            break
          case 'hostAgent.proposals.list':
          case 'hostAgent.listProposals':
            body = { proposals: [] }
            break
          case 'hostAgent.cron.list':
          case 'cron.list':
            body = { jobs: [], recentRuns: [] }
            break
          default:
            body = {}
        }
        ws.send(JSON.stringify({ t: 'res', id: frame.id, ok: true, body }))
      })
    })

    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.getByTestId('task-draft-prompt-first').waitFor({ timeout: 10000 })

    // -----------------------------------------------------------------------
    // 1. ProjectScmDrawer 四层默认继承展示、节点默认设置与项目覆写持久化
    // -----------------------------------------------------------------------
    await page.locator('button.ed-actbtn').nth(1).click()
    await page.getByRole('button', { name: '项目远端与 Task 设置' }).click()

    await page.getByTestId('delivery-mode-inherit').waitFor({ timeout: 10000 })
    assert(
      (await page.getByTestId('delivery-mode-inherit').getAttribute('aria-checked')) === 'true',
      '默认未显式覆写项目时应选中继承默认（inherit）',
    )
    assert(
      (await page.getByTestId('delivery-inheritance-badge').textContent())?.includes(
        '当前生效：全自动直交（来自全局默认）',
      ),
      '初始应展示全局默认 autopilot 继承来源',
    )

    // 展开节点级默认配置并设为 prompt，确认生效来源切换为节点默认
    await page.getByTestId('toggle-node-delivery-btn').click()
    await page.getByTestId('node-delivery-mode-prompt').click()
    await page.getByTestId('node-delivery-save-btn').click()
    await page.getByTestId('delivery-autopilot-options').waitFor({ state: 'hidden', timeout: 5000 })
    assert(
      (await page.getByTestId('delivery-inheritance-badge').textContent())?.includes(
        '当前生效：提交前确认（来自节点默认）',
      ),
      '保存节点默认 prompt 后应展示来自节点默认',
    )

    // 项目级显式覆写为 autopilot
    await page.getByTestId('delivery-mode-autopilot').click()
    await page.getByTestId('delivery-autopilot-options').waitFor()
    assert(
      (await page.getByTestId('delivery-inheritance-badge').textContent())?.includes(
        '当前生效：全自动直交（来自项目设置）',
      ),
      '项目显式选择 autopilot 后应展示来自项目设置',
    )
    await page.getByTestId('delivery-auto-fix-conflict').uncheck()
    await page.getByTestId('delivery-high-risk-paths').fill('packages/billing/**\ninfra/prod/**')
    await maybeShot(page, 'e2e-project-scm-drawer.png')
    await page.getByRole('button', { name: '保存项目配置' }).click()
    await page.getByTestId('delivery-autopilot-options').waitFor({ state: 'hidden' })

    // 重新打开抽屉确认持久化生效
    await page.getByRole('button', { name: '项目远端与 Task 设置' }).click()
    await page.getByTestId('delivery-autopilot-options').waitFor()
    assert(
      (await page.getByTestId('delivery-mode-autopilot').getAttribute('aria-checked')) === 'true',
      '重新打开后应持久化为 autopilot',
    )
    assert(
      (await page.getByTestId('delivery-high-risk-paths').inputValue()) ===
        'packages/billing/**\ninfra/prod/**',
      '自定义高危路径应持久化',
    )
    await page.getByRole('button', { name: '关闭', exact: true }).click()

    // -----------------------------------------------------------------------
    // 2. TaskDraftView 单任务交付策略覆写
    // -----------------------------------------------------------------------
    // 刷新页面使 TaskDraftView 读取已持久化的项目默认自治策略
    await page.reload({ waitUntil: 'networkidle' })
    await page.getByTestId('draft-advanced-toggle').waitFor({ timeout: 10000 })
    await page.getByTestId('draft-advanced-toggle').click()
    await page.getByTestId('draft-delivery-override-row').waitFor()
    assert(
      (await page.getByTestId('draft-delivery-mode-inherit').textContent())?.includes('全自动直交'),
      '继承项应反映项目已保存的 autopilot 策略',
    )
    await page.getByTestId('draft-delivery-mode-manual').click()
    await page.getByTestId('draft-delivery-force-draft').check()
    await maybeShot(page, 'e2e-task-draft-override.png')
    await page.getByPlaceholder(/描述这项任务的目标/).fill('E2E 验证单任务交付策略覆写')
    await page.getByRole('button', { name: '发送并创建 Task' }).click()

    await page.waitForTimeout(300)
    assert(recordedCreateTasks.length === 1, '应触发一次 task.create RPC')
    assert(
      JSON.stringify(recordedCreateTasks[0].deliveryOverride) ===
        JSON.stringify({ mode: 'manual', draft: true }),
      `deliveryOverride 透传不符合预期: ${JSON.stringify(recordedCreateTasks[0].deliveryOverride)}`,
    )

    // -----------------------------------------------------------------------
    // 3. HostControlPanel 批量暂停托管
    // -----------------------------------------------------------------------
    await page.getByRole('button', { name: /本机 Host/ }).first().click()
    await page.getByTestId('host-batch-pause-bar').waitFor({ timeout: 10000 })
    assert(
      (await page.getByTestId('host-batch-pause-bar').textContent())?.includes('自动托管中（2）'),
      'HostControlPanel 应展示 2 个活跃托管任务',
    )
    await page.getByTestId('host-batch-pause-delivery').click()
    await maybeShot(page, 'e2e-host-control-batch-pause.png')
    await page.getByTestId('host-batch-pause-confirm').click()
    await page.getByTestId('host-batch-pause-bar').waitFor({ state: 'hidden', timeout: 10000 })

    const batchPausedIds = recordedDeliveryUpdates
      .filter(u => u.action === 'pause' && u.reason === '总控面板批量暂停托管')
      .map(u => u.chatId)
      .sort()
    assert(
      JSON.stringify(batchPausedIds) === JSON.stringify(['taskauto0001', 'taskauto0002']),
      `批量暂停目标不符合预期: ${JSON.stringify(batchPausedIds)}`,
    )

    // -----------------------------------------------------------------------
    // 4. TaskContextBar 恢复托管 & 一键急停并接管
    // -----------------------------------------------------------------------
    // 从 HostControlPanel 进入「自动托管交付任务」会话（当前为批量暂停后的 paused 态）
    await page
      .getByTestId('host-control-task-acts-taskauto0001')
      .getByRole('button', { name: /进会话/ })
      .click()
    await page.getByTestId('task-delivery-resume-btn').waitFor({ timeout: 10000 })
    // 恢复托管后，出现防误触「急停并接管」按钮
    await page.getByTestId('task-delivery-resume-btn').click()
    await page.getByTestId('task-emergency-stop-btn').waitFor({ timeout: 10000 })

    await page.getByTestId('task-emergency-stop-btn').click()
    await page.getByTestId('task-emergency-stop-confirm-group').waitFor()
    await maybeShot(page, 'e2e-task-context-emergency-stop.png')
    await page.getByTestId('task-emergency-stop-confirm').click()

    await page.getByTestId('task-delivery-resume-btn').waitFor({ timeout: 10000 })
    assert(
      recordedDeliveryUpdates.some(
        u => u.chatId === 'taskauto0001' && u.action === 'pause' && u.reason === '用户一键急停并接管',
      ),
      '急停确认应发送 pause RPC',
    )

    assert(consoleErrors.length === 0, `存在控制台错误: ${consoleErrors.join('; ')}`)
    assert(pageErrors.length === 0, `存在页面未捕获异常: ${pageErrors.join('; ')}`)
    console.log('✓ Playwright E2E 验证全部通过：ProjectScmDrawer / TaskDraftView / TaskContextBar / HostControlPanel')
  } catch (err) {
    const bodyText = await page?.evaluate(() => document.body.innerText).catch(() => '')
    console.error('E2E 诊断:', { consoleErrors, pageErrors, bodyText: String(bodyText).slice(0, 800) })
    throw err
  } finally {
    if (browser) await browser.close()
    previewProc.kill('SIGTERM')
    if (previewStderr.trim() !== '') {
      // 仅在出错时由外层可见
    }
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
