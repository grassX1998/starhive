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

async function maybeShot(page, name) {
  if (!SHOT_DIR) return
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: true })
}

async function main() {
  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const previewProc = spawn(
    'pnpm',
    ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: WEB_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
  )

  let missionState = {
    chatId: 'mission00001',
    title: '多阶段自治发布 Mission',
    projectPath: PROJECT.path,
    ledger: {
      schemaVersion: 1,
      goal: '串并行推进底座、前端与联调发布',
      phase: 'paused',
      milestones: [],
      pausedReason: '阶段「前端 UI」连续失败 2 次（CI 单测未通过），已熔断暂停',
      ownerBotId: 'bot:starhive',
      stages: [
        {
          id: 's1',
          title: '阶段1：协议与底座',
          prompt: '落地底座',
          projectPath: PROJECT.path,
          dependsOn: [],
          status: 'merged',
          advanceOn: 'pr_merged',
          chatId: 'taskstage001',
          artifacts: {
            branch: 'task/s1',
            prNumber: 247,
            prUrl: 'https://github.com/example/starhive/pull/247',
            prState: 'merged',
            changedFiles: ['packages/protocol/src/mission.ts'],
          },
          summary: '已完成 **协议底座** 冻结并合入 PR #247。',
          failureCount: 0,
          startedAt: '2026-12-14T11:30:00.000Z',
          completedAt: '2026-12-14T11:44:20.000Z',
          updatedAt: ISO_NOW,
        },
        {
          id: 's2',
          title: '阶段2：前端 UI',
          prompt: '落地前端',
          projectPath: PROJECT.path,
          dependsOn: ['s1'],
          status: 'failed',
          advanceOn: 'pr_merged',
          chatId: 'taskstage002',
          artifacts: {
            branch: 'task/s2',
            prNumber: 248,
            prUrl: 'https://github.com/example/starhive/pull/248',
            prState: 'open',
            prDraft: true,
          },
          errorReason: 'CI 单测未通过',
          failureCount: 2,
          startedAt: '2026-12-14T11:45:00.000Z',
          completedAt: '2026-12-14T11:56:10.000Z',
          updatedAt: ISO_NOW,
        },
        {
          id: 's2b',
          title: '阶段2B：实时遥测与指标',
          prompt: '接入遥测',
          projectPath: PROJECT.path,
          dependsOn: ['s1'],
          status: 'running',
          advanceOn: 'completed',
          chatId: 'taskstage002b',
          artifacts: { branch: 'task/s2b' },
          summary: '正在补充阶段耗时与失败熔断指标。',
          failureCount: 0,
          startedAt: '2026-12-14T11:50:00.000Z',
          updatedAt: ISO_NOW,
        },
        {
          id: 's3',
          title: '阶段3：联调验收',
          prompt: '端到端联调',
          projectPath: PROJECT.path,
          dependsOn: ['s2', 's2b'],
          status: 'pending',
          advanceOn: 'completed',
          failureCount: 0,
          updatedAt: ISO_NOW,
        },
      ],
      budget: {
        maxAutoTurns: 10,
        autoTurnsUsed: 0,
        maxChildTasks: 12,
        childTasksCreated: 2,
        autoAdvanceEnabled: true,
      },
      updatedAt: ISO_NOW,
    },
    progress: {
      phase: 'paused',
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 0,
      autoAdvanceEnabled: true,
      doneStages: 1,
      totalStages: 4,
      runningStages: 1,
      failedStages: 1,
      pausedStages: 0,
      waitingReason: '阶段「前端 UI」连续失败 2 次',
    },
    triggers: [
      {
        id: 'trg-e2e-1',
        name: '监听 s2 PR 合并',
        status: 'pending',
        when: { kind: 'task_event', target: { chatId: 'taskstage002' }, on: ['pr_merged'] },
        then: { kind: 'wake_bot', instruction: '汇报进度', severity: 'medium', includeSourceContext: true },
        createdAt: ISO_NOW,
        updatedAt: ISO_NOW,
        onExpire: 'wake_bot',
        chainId: 'chain-e2e',
        chainDepth: 0,
        createdOrigin: 'user',
      },
    ],
  }

  const recordedControls = []

  const getChats = () => [
    {
      chatId: 'mission00001',
      engine: 'claude',
      cwd: PROJECT.path,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      lastSeq: 0,
      title: missionState.title,
      kind: 'task',
      taskKind: 'orchestrator',
      projectPath: PROJECT.path,
      missionProgress: missionState.progress,
    },
    {
      chatId: 'taskstage001',
      engine: 'claude',
      cwd: PROJECT.path,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      lastSeq: 1,
      title: '阶段1：协议与底座',
      kind: 'task',
      archived: true,
      projectPath: PROJECT.path,
      worktree: { path: '/tmp/wt-s1', branch: 'task/s1', baseBranch: 'master', managed: true },
    },
    {
      chatId: 'taskstage002',
      engine: 'claude',
      cwd: PROJECT.path,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      lastSeq: 1,
      title: '阶段2：前端 UI',
      kind: 'task',
      projectPath: PROJECT.path,
      worktree: { path: '/tmp/wt-s2', branch: 'task/s2', baseBranch: 'master', managed: true },
    },
  ]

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
      else if (p === '/api/bots') {
        body = {
          bots: [
            {
              id: 'bot:scn_starhive',
              kind: 'scenario',
              name: 'Starhive 研发助手',
              description: '负责 Starhive 多阶段 Mission 编排',
              personaPrompt: '',
              scope: { mode: 'cluster' },
              hostDeviceId: DEVICE.deviceId,
              attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
              createdAt: 1700000000000,
              updatedAt: 1700000000000,
            },
          ],
          tags: { version: 1, deviceTags: {}, projectTags: {} },
        }
      }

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
          case 'bot.listSummaries':
            body = { summaries: {}, offlineBotIds: [] }
            break
          case 'bot.rpc': {
            const action = reqBody.action
            const botSummary = {
              hostId: 'bot:scn_starhive',
              scope: { kind: 'device' },
              enabled: true,
              turnState: 'idle',
              engine: 'claude',
              activeTasks: 2,
              pendingDecisions: 0,
              pendingProposals: 0,
              lastSeq: 0,
              compression: {
                estimatedTokens: 1200,
                maxTokens: 200000,
                ratio: 0.006,
                threshold: 0.78,
                rollingSummaryChars: 0,
                compactionCount: 0,
              },
              updatedAt: ISO_NOW,
            }
            const botBoard = {
              generatedAt: ISO_NOW,
              scope: { kind: 'device' },
              activeTasks: [
                {
                  chatId: 'mission00001',
                  title: missionState.title,
                  engine: 'claude',
                  projectPath: PROJECT.path,
                  deviceId: DEVICE.deviceId,
                  turnState: 'idle',
                  taskKind: 'orchestrator',
                  missionProgress: missionState.progress,
                  orchestrator: {
                    deviceId: DEVICE.deviceId,
                    hostId: 'bot:scn_starhive',
                    botId: 'bot:scn_starhive',
                    botName: 'Starhive 研发助手',
                    boundAt: ISO_NOW,
                  },
                  updatedAt: ISO_NOW,
                },
                {
                  chatId: 'taskstage001',
                  title: '阶段1：协议与底座',
                  engine: 'claude',
                  projectPath: PROJECT.path,
                  deviceId: DEVICE.deviceId,
                  turnState: 'idle',
                  branch: 'task/s1',
                  prNumber: 247,
                  prState: 'merged',
                  orchestrator: {
                    deviceId: DEVICE.deviceId,
                    hostId: 'bot:scn_starhive',
                    botId: 'bot:scn_starhive',
                    botName: 'Starhive 研发助手',
                    boundAt: ISO_NOW,
                  },
                  updatedAt: ISO_NOW,
                },
              ],
              pendingDecisions: [],
              pendingTaskConfirmations: [],
              pendingProposalsCount: 0,
              enabledCronsCount: 0,
            }
            if (action === 'get') {
              body = {
                summary: botSummary,
                board: botBoard,
                memory: '',
                memoryUpdatedAt: ISO_NOW,
                projectMemories: {},
                models: [],
              }
            } else if (action === 'subscribe') {
              body = {
                hostId: 'bot:scn_starhive',
                summary: botSummary,
                board: botBoard,
                entries: [],
                hasMore: false,
                queue: [],
              }
            } else if (action === 'history') {
              body = { hostId: 'bot:scn_starhive', entries: [], hasMore: false }
            } else if (action === 'proposals.list') {
              body = { proposals: [] }
            } else if (action === 'cron.list') {
              body = { jobs: [], recentRuns: [] }
            } else if (action === 'flow.list') {
              body = { flows: [] }
            } else if (action === 'flow.runs') {
              body = { runs: [] }
            } else if (action === 'session.reviewList') {
              body = { suggestions: [] }
            } else {
              body = { ok: true }
            }
            break
          }
          case 'chat.unsubscribe':
            body = { ok: true }
            break
          case 'chat.subscribe':
            body = { ok: true }
            ws.send(JSON.stringify({ t: 'res', id: frame.id, ok: true, body }))
            ws.send(
              JSON.stringify({
                t: 'evt',
                op: 'chat.event',
                body: {
                  deviceId: DEVICE.deviceId,
                  chatId: reqBody.chatId,
                  seq: 1,
                  event: {
                    type: 'message',
                    message: {
                      role: 'assistant',
                      id: 'stage-msg-1',
                      text: '阶段1子任务已完成协议底座落地并合入 PR #247。',
                      at: ISO_NOW,
                    },
                  },
                },
              }),
            )
            ws.send(
              JSON.stringify({
                t: 'evt',
                op: 'chat.live',
                body: { deviceId: DEVICE.deviceId, chatId: reqBody.chatId },
              }),
            )
            return
          case 'chat.history':
            body = { events: [], hasMore: false }
            break
          case 'chat.catalog':
            body = {
              engine: 'claude',
              features: ['subagents', 'toolOutput', 'childHistory'],
              models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', contextWindow: 200000 }],
              modes: ['default'],
              current: { mode: 'default', model: 'claude-sonnet-4' },
            }
            break
          case 'mission.get':
            body = missionState
            break
          case 'mission.control': {
            recordedControls.push(reqBody)
            if (reqBody.action === 'resume') {
              missionState = {
                ...missionState,
                ledger: {
                  ...missionState.ledger,
                  phase: 'running',
                  pausedReason: undefined,
                  stages: missionState.ledger.stages.map(s =>
                    s.id === 's2'
                      ? { ...s, status: 'running', errorReason: undefined, failureCount: 0 }
                      : s,
                  ),
                },
                progress: {
                  ...missionState.progress,
                  phase: 'running',
                  runningStages: 1,
                  failedStages: 0,
                  waitingReason: undefined,
                },
              }
            } else if (reqBody.action === 'pause') {
              missionState = {
                ...missionState,
                ledger: {
                  ...missionState.ledger,
                  phase: 'paused',
                  pausedReason: reqBody.reason || '用户手动暂停 Mission',
                },
                progress: {
                  ...missionState.progress,
                  phase: 'paused',
                  runningStages: 0,
                  pausedStages: 1,
                },
              }
            }
            body = {
              chatId: missionState.chatId,
              ledger: missionState.ledger,
              progress: missionState.progress,
            }
            break
          }
          default:
            body = {}
        }
        ws.send(JSON.stringify({ t: 'res', id: frame.id, ok: true, body }))
      })
    })

    await page.goto(baseUrl, { waitUntil: 'networkidle' })

    // 1. 侧栏展示 Mission 进度徽标并点击进入 Mission 详情页
    const sidebarBadge = page.getByTestId('sidebar-mission-badge-mission00001')
    await sidebarBadge.waitFor({ timeout: 10000 })
    assert(
      (await sidebarBadge.textContent())?.includes('Mission 失败 1/4'),
      `侧栏徽标文案不符: ${await sidebarBadge.textContent()}`,
    )
    await sidebarBadge.click()

    // 2. 验证横向 DAG 依赖推进图、贝塞尔连线、Hover 链路高亮与详情抽屉
    await page.getByTestId('mission-board').waitFor({ timeout: 10000 })
    await page.getByTestId('mission-dag-layer-0').waitFor()
    await page.getByTestId('mission-dag-layer-1').waitFor()
    await page.getByTestId('mission-dag-layer-2').waitFor()
    await page.getByTestId('mission-dag-edge-s1->s2').waitFor()
    await page.getByTestId('mission-dag-edge-s2->s3').waitFor()
    assert(
      (await page.getByTestId('mission-paused-reason').textContent())?.includes('熔断暂停'),
      '应展示暂停/熔断原因',
    )

    // Hover 阶段 s2 验证全链路高亮 + 无关节点 s2b 弱化
    await page.getByTestId('mission-stage-s2').hover()
    await page.getByTestId('mission-dag-chain-hint').waitFor()
    assert(
      (await page.getByTestId('mission-stage-s2b').getAttribute('data-dimmed')) === 'true',
      'Hover s2 时无关并行节点 s2b 应弱化',
    )
    await maybeShot(page, 'e2e-mission-dag-light.png')

    // 点击已归档阶段 s1 打开详情抽屉，验证不跳转草稿页且可展开归档详情 / 直达 PR
    await page.getByTestId('mission-stage-s1').click()
    await page.getByTestId('mission-stage-drawer').waitFor()
    assert(
      (await page.getByTestId('mission-drawer-subtask-state').textContent()) === '已归档',
      '已归档子任务应标注为已归档',
    )
    await page.getByTestId('mission-stage-archived-detail-btn-s1').click()
    await page.getByTestId('mission-drawer-archived-history').waitFor()
    await maybeShot(page, 'e2e-mission-drawer-light.png')

    // 切换暗色主题（走真实应用暗色偏好）并截图验证暗色适配
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.evaluate(() => {
      localStorage.setItem('starhive.theme', 'dark')
      document.documentElement.removeAttribute('style')
      document.documentElement.setAttribute('data-scheme', 'dark')
    })
    await maybeShot(page, 'e2e-mission-drawer-dark.png')
    await page.emulateMedia({ colorScheme: 'light' })
    await page.evaluate(() => {
      localStorage.setItem('starhive.theme', 'light')
      document.documentElement.setAttribute('data-scheme', 'light')
    })
    await page.getByTestId('mission-drawer-close').click()

    // 展开底部折叠编排详情，验证关联任务与触发器
    await page.getByTestId('mission-details-toggle').click()
    assert(
      (await page.getByTestId('mission-linked-tasks').textContent())?.includes('taskstage002'),
      '应展示活跃关联执行任务 taskstage002',
    )
    assert(
      (await page.getByTestId('mission-linked-tasks').textContent())?.includes('已归档'),
      '应标注已归档子任务',
    )
    assert(
      (await page.getByTestId('mission-linked-triggers').textContent())?.includes('监听 s2 PR 合并'),
      '应展示关联触发器',
    )
    await page.getByTestId('mission-details-toggle').click()

    // 3. 点击「从失败阶段续跑」
    const resumeBtn = page.getByTestId('mission-btn-resume')
    assert((await resumeBtn.textContent()) === '从失败阶段续跑', '存在失败阶段时应显示从失败阶段续跑')
    await resumeBtn.click()

    await page.getByTestId('mission-btn-pause').waitFor({ timeout: 10000 })
    assert(
      (await page.getByTestId('mission-phase-badge').textContent()) === '执行中',
      '续跑后状态徽标应切换为执行中',
    )
    await maybeShot(page, 'e2e-mission-board-running.png')

    // 4. 点击「暂停」
    await page.getByTestId('mission-btn-pause').click()
    await page.getByTestId('mission-btn-resume').waitFor({ timeout: 10000 })
    assert(
      recordedControls.some(c => c.action === 'resume' && c.retryFailedStages === true),
      '应发送 resume + retryFailedStages=true RPC',
    )
    assert(
      recordedControls.some(c => c.action === 'pause'),
      '应发送 pause RPC',
    )

    // 5. 切到 Bot 工作区，点击活跃任务列表中的 Mission 卡片，验证弹窗直接展示阶段拓扑与状态侧栏而非空白会话
    await page.getByText('Starhive 研发助手').first().click()
    const missionCard = page.getByTestId('host-control-task-mission00001')
    await missionCard.waitFor({ timeout: 10000 })
    await missionCard.click()

    const modal = page.getByTestId('bot-subtask-modal')
    await modal.waitFor({ timeout: 10000 })
    await modal.getByTestId('mission-board').waitFor({ timeout: 10000 })
    await modal.getByTestId('mission-progress-bar').waitFor({ timeout: 10000 })
    await modal.getByTestId('mission-dag-layers').waitFor({ timeout: 10000 })
    await modal.getByTestId('host-mission-status-sidebar').waitFor({ timeout: 10000 })

    const modalText = (await modal.textContent()) ?? ''
    assert(!modalText.includes('暂无会话消息'), 'Mission 弹窗不应显示「暂无会话消息」')
    assert(!modalText.includes('暂无计划步骤'), 'Mission 弹窗不应显示普通任务空状态栏')
    assert(
      (await modal.getByTestId('bot-subtask-composer').count()) === 0,
      'Mission 弹窗不应渲染普通 LLM 补充指令输入框',
    )
    await maybeShot(page, 'e2e-mission-modal-topology.png')

    // 宽屏弹窗内切换暗色模式并打开抽屉，验证暗色主题与侧栏互斥
    await modal.getByTestId('mission-stage-s1').click()
    await modal.getByTestId('mission-stage-drawer').waitFor({ timeout: 10000 })
    assert(
      (await modal.getByTestId('host-mission-status-sidebar').count()) === 0,
      '打开节点详情抽屉时应互斥隐藏右侧状态侧栏',
    )
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.evaluate(() => {
      document.documentElement.removeAttribute('style')
      document.documentElement.setAttribute('data-scheme', 'dark')
    })
    await maybeShot(page, 'e2e-mission-modal-dark-drawer.png')
    await page.emulateMedia({ colorScheme: 'light' })
    await page.evaluate(() => document.documentElement.setAttribute('data-scheme', 'light'))

    // 6. 在弹窗抽屉内点击打开关联子任务下钻预览 -> 点击「← 返回 Mission」回到拓扑
    await modal.getByTestId('mission-stage-open-task-s1').click()
    await modal.getByTestId('bot-subtask-back-mission-btn').waitFor({ timeout: 10000 })
    await modal.getByTestId('bot-subtask-back-mission-btn').click()
    await modal.getByTestId('mission-dag-layers').waitFor({ timeout: 10000 })

    // 7. 点击「进入任务会话 ↗」关闭弹窗并跳转到完整 Mission 页面（依然展示 MissionBoard）
    await modal.getByTestId('host-mission-enter-page-btn').click()
    await page.getByTestId('mission-board').waitFor({ timeout: 10000 })
    assert(
      (await page.getByTestId('bot-subtask-modal').count()) === 0,
      '点击进入任务会话后弹窗应关闭',
    )

    assert(consoleErrors.length === 0, `存在控制台错误: ${consoleErrors.join('; ')}`)
    assert(pageErrors.length === 0, `存在页面未捕获异常: ${pageErrors.join('; ')}`)
    console.log(
      '✓ Playwright E2E 验证全部通过：Sidebar Mission 徽标 / Bot Mission 弹窗拓扑与下钻 / MissionBoard DAG 控制',
    )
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
