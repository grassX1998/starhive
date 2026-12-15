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
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false })
}

async function verifyDagEdgeGeometry(container, expectedEdgeCount) {
  const result = await container.evaluate(root => {
    const svg = root.querySelector('[data-testid="mission-dag-svg"]')
    const canvas = root.querySelector('[data-testid="mission-dag-canvas"]')
    if (!svg || !canvas) return { ok: false, reason: 'missing svg or canvas' }
    const paths = [...svg.querySelectorAll('path')]
    // 每条边至少有 1 条主路径 + 1 条箭头路径（flowing 时多 1 条）
    const curvePaths = paths.filter(p => (p.getAttribute('d') || '').includes(' C '))
    const cRect = canvas.getBoundingClientRect()
    const nodeRects = [...canvas.querySelectorAll('[data-stage-id]')].map(el => {
      const r = el.getBoundingClientRect()
      return { id: el.getAttribute('data-stage-id'), width: r.width, height: r.height }
    })
    return {
      ok: true,
      curveCount: curvePaths.length,
      canvasWidth: cRect.width,
      canvasHeight: cRect.height,
      nodeRects,
    }
  })
  assert(result.ok, result.reason || 'SVG 几何检查失败')
  assert(
    result.curveCount >= expectedEdgeCount,
    `期望至少 ${expectedEdgeCount} 条 SVG 贝塞尔连线，实际 ${result.curveCount}`,
  )
  return result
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
    mission00001: {
      chatId: 'mission00001',
      title: 'TaskTrigger 联动触发器 UI 落地',
      projectPath: PROJECT.path,
      ledger: {
        schemaVersion: 1,
        goal: '补齐 TaskTrigger 协议查询、侧栏触发器管理抽屉与端到端联动回归验收。',
        phase: 'paused',
        milestones: [],
        pausedReason: '阶段「PR 2 · Web 触发器管理抽屉」连续失败 2 次（CI 单测未通过），已熔断暂停',
        ownerBotId: 'bot:starhive',
        stages: [
          {
            id: 's1',
            title: 'PR 1 · 协议与 Broker 触发器列表 RPC',
            description: '定义 TaskTrigger 列表查询契约，在 broker 实现按项目/会话过滤的只读 RPC 与单测。',
            prompt: '请先完整阅读 AGENTS.md。\n目标：定义 TaskTrigger 列表查询契约。',
            projectPath: PROJECT.path,
            dependsOn: [],
            status: 'merged',
            advanceOn: 'pr_merged',
            chatId: 'taskstage001',
            startedAt: '2026-12-14T11:00:00.000Z',
            completedAt: '2026-12-14T11:18:00.000Z',
            artifacts: {
              branch: 'task/s1',
              prNumber: 418,
              prState: 'MERGED',
              changedFiles: [
                'packages/protocol/src/taskTrigger.ts',
                'packages/broker/src/rpc/taskTriggerRpc.ts',
              ],
            },
            summary: 'PR #418 已合入 master',
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
          {
            id: 's2',
            title: 'PR 2 · Web 触发器管理抽屉与状态徽标',
            // 故意省略 description 以验证 prompt 智能提取
            prompt:
              '请先完整阅读 AGENTS.md 与 MissionBoard.tsx。\n目标：在任务侧栏新增触发器管理抽屉，展示定时/事件/汇聚规则、实时状态与一键取消。',
            projectPath: PROJECT.path,
            dependsOn: ['s1'],
            status: 'failed',
            advanceOn: 'pr_merged',
            chatId: 'taskstage002',
            startedAt: '2026-12-14T11:25:00.000Z',
            errorReason: 'CI 单测未通过：TriggerDrawer 暗色对比度校验失败',
            failureCount: 2,
            updatedAt: ISO_NOW,
          },
          {
            id: 's3',
            title: 'PR 3 · Playwright E2E 回归与截图验收',
            description: '在隔离本地 broker + web 编写 E2E 用例，验证创建、触发、取消全链路。',
            prompt: '目标：编写 E2E 用例验证全链路。',
            projectPath: PROJECT.path,
            dependsOn: ['s2'],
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
        totalStages: 3,
        runningStages: 0,
        failedStages: 1,
        pausedStages: 0,
        waitingReason: '阶段「PR 2」连续失败 2 次',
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
    },

    mission00002: {
      chatId: 'mission00002',
      title: 'Unified Flow 统一编排架构演进（5-PR 并行）',
      projectPath: PROJECT.path,
      ledger: {
        schemaVersion: 1,
        goal: '统一 MissionRunner 与单任务执行流的状态机、事件投影和 Web 拓扑画布。',
        phase: 'paused',
        milestones: [],
        pausedReason: '阶段 pr-3-web-graph 合并冲突连续失败 2 次，已触发熔断暂停。',
        ownerBotId: 'bot:starhive',
        stages: [
          {
            id: 'pr-1-core-schema',
            title: 'PR 1 · 统一事件 Schema 与状态机',
            description: '收敛 execution 与 orchestrator 共享事件模型，定义 UnifiedFlowEvent 协议。',
            prompt: '目标：收敛共享事件模型。',
            projectPath: PROJECT.path,
            dependsOn: [],
            status: 'merged',
            advanceOn: 'pr_merged',
            chatId: 'taskuf001',
            startedAt: '2026-12-14T10:10:00.000Z',
            completedAt: '2026-12-14T10:32:00.000Z',
            artifacts: {
              branch: 'task/uf-schema',
              prNumber: 430,
              prState: 'MERGED',
              changedFiles: ['packages/protocol/src/mission.ts'],
            },
            summary: '已完成 UnifiedFlowEvent 与状态迁移表定义并合并。',
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
          {
            id: 'pr-2-broker-runner',
            title: 'PR 2 · Broker 接入统一事件总线',
            description: '改造 MissionRunner 与 ChatSession 统一派发事件，消除重复写盘。',
            prompt: '目标：改造 MissionRunner 统一派发事件。',
            projectPath: PROJECT.path,
            dependsOn: ['pr-1-core-schema'],
            status: 'merged',
            advanceOn: 'pr_merged',
            chatId: 'taskuf002',
            startedAt: '2026-12-14T10:36:00.000Z',
            completedAt: '2026-12-14T11:02:00.000Z',
            artifacts: { branch: 'task/uf-broker-bus', prNumber: 431, prState: 'MERGED' },
            summary: 'MissionRunner 已切至统一事件总线。',
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
          {
            id: 'pr-3-web-graph',
            title: 'PR 3 · Web 纵向推进图重构',
            description: '替换为自上而下 SVG 依赖图，并整合右侧按需详情抽屉。',
            prompt: '请先完整阅读 MissionBoard.tsx。\n目标：替换为自上而下 SVG 依赖图并整合抽屉。',
            projectPath: PROJECT.path,
            dependsOn: ['pr-1-core-schema'],
            status: 'paused',
            advanceOn: 'pr_merged',
            chatId: 'taskuf003',
            startedAt: '2026-12-14T10:36:00.000Z',
            errorReason: 'rebase 时与 PR #431 在 HostCanvasMissionPreview.tsx 冲突，自动解决失败',
            failureCount: 2,
            artifacts: {
              branch: 'task/uf-web-vertical-dag',
              prNumber: 432,
              prState: 'CONFLICT',
              changedFiles: [
                'packages/web/src/components/chat/MissionBoard.tsx',
                'packages/web/src/components/hostAgent/HostCanvasMissionPreview.tsx',
              ],
            },
            updatedAt: ISO_NOW,
          },
          {
            id: 'pr-3b-legacy-shim',
            title: 'PR 3b · 移动端旧版兼容垫片',
            description: '为旧版 Android 提供临时字段映射（客户端已同步发版，免做）。',
            prompt: '目标：为旧版 Android 提供临时字段映射垫片。',
            projectPath: PROJECT.path,
            dependsOn: ['pr-1-core-schema'],
            status: 'skipped',
            advanceOn: 'completed',
            summary: '用户手动跳过：按 3 天兼容窗口规则无需保留垫片。',
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
          {
            id: 'pr-4-convergence',
            title: 'PR 4 · 端到端联调与多端一致性验证',
            description: '汇聚 Broker 总线与 Web 纵向图，验证并行扇出/扇入与熔断续跑。',
            prompt: '目标：汇聚验证并行扇出/扇入与熔断续跑。',
            projectPath: PROJECT.path,
            dependsOn: ['pr-2-broker-runner', 'pr-3-web-graph', 'pr-3b-legacy-shim'],
            status: 'pending',
            advanceOn: 'pr_merged',
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
          {
            id: 'pr-5-cleanup-docs',
            title: 'PR 5 · 清理旧投影代码与文档更新',
            description: '移除双写逻辑，同步更新 docs/architecture.md 与内置 skill 文档。',
            prompt: '目标：移除双写逻辑并更新文档。',
            projectPath: PROJECT.path,
            dependsOn: ['pr-4-convergence'],
            status: 'pending',
            advanceOn: 'pr_merged',
            failureCount: 0,
            updatedAt: ISO_NOW,
          },
        ],
        budget: {
          maxAutoTurns: 10,
          autoTurnsUsed: 0,
          maxChildTasks: 12,
          childTasksCreated: 3,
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
        doneStages: 3,
        totalStages: 6,
        runningStages: 0,
        failedStages: 0,
        pausedStages: 1,
        waitingReason: '阶段 pr-3-web-graph 冲突暂停',
      },
      triggers: [],
    },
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
      title: missions.mission00001.title,
      kind: 'task',
      taskKind: 'orchestrator',
      projectPath: PROJECT.path,
      missionProgress: missions.mission00001.progress,
    },
    {
      chatId: 'mission00002',
      engine: 'claude',
      cwd: PROJECT.path,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      lastSeq: 0,
      title: missions.mission00002.title,
      kind: 'task',
      taskKind: 'orchestrator',
      projectPath: PROJECT.path,
      missionProgress: missions.mission00002.progress,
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
      title: 'PR 1 · 协议与 Broker 触发器列表 RPC',
      kind: 'task',
      projectPath: PROJECT.path,
      worktree: { path: '/tmp/wt-s1', branch: 'task/s1', baseBranch: 'master', managed: true },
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
              activeTasks: 3,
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
                  title: missions.mission00001.title,
                  engine: 'claude',
                  projectPath: PROJECT.path,
                  deviceId: DEVICE.deviceId,
                  turnState: 'idle',
                  taskKind: 'orchestrator',
                  missionProgress: missions.mission00001.progress,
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
                  chatId: 'mission00002',
                  title: missions.mission00002.title,
                  engine: 'claude',
                  projectPath: PROJECT.path,
                  deviceId: DEVICE.deviceId,
                  turnState: 'idle',
                  taskKind: 'orchestrator',
                  missionProgress: missions.mission00002.progress,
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
            } else if (action === 'triggers.list') {
              body = { triggers: [], recentRuns: [] }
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
                      text: '阶段1子任务已完成协议底座落地并合入 PR #418。',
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
            body = missions[reqBody.chatId] || missions.mission00001
            break
          case 'mission.control': {
            recordedControls.push(reqBody)
            const target = missions[reqBody.chatId] || missions.mission00001
            if (reqBody.action === 'resume') {
              target.ledger = {
                ...target.ledger,
                phase: 'running',
                pausedReason: undefined,
                stages: target.ledger.stages.map(s =>
                  s.status === 'failed' || s.status === 'paused'
                    ? { ...s, status: 'running', errorReason: undefined, failureCount: 0 }
                    : s,
                ),
              }
              target.progress = {
                ...target.progress,
                phase: 'running',
                runningStages: 1,
                failedStages: 0,
                pausedStages: 0,
                waitingReason: undefined,
              }
            } else if (reqBody.action === 'pause') {
              target.ledger = {
                ...target.ledger,
                phase: 'paused',
                pausedReason: reqBody.reason || '用户手动暂停 Mission',
              }
              target.progress = {
                ...target.progress,
                phase: 'paused',
                runningStages: 0,
                pausedStages: 1,
              }
            }
            body = {
              chatId: target.chatId,
              ledger: target.ledger,
              progress: target.progress,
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

    // 1. 亮色模式：串行 3-PR Mission 详情页（纵向推进图 + 右侧抽屉展开态）
    const sidebarBadge = page.getByTestId('sidebar-mission-badge-mission00001')
    await sidebarBadge.waitFor({ timeout: 10000 })
    assert(
      (await sidebarBadge.textContent())?.includes('Mission 失败 1/3'),
      `侧栏徽标文案不符: ${await sidebarBadge.textContent()}`,
    )
    await sidebarBadge.click()

    const board = page.getByTestId('mission-board')
    await board.waitFor({ timeout: 10000 })
    await page.getByTestId('mission-dag-layer-0').waitFor()
    await page.getByTestId('mission-dag-layer-1').waitFor()
    await page.getByTestId('mission-dag-layer-2').waitFor()
    await page.waitForTimeout(300)

    await verifyDagEdgeGeometry(board, 2)
    assert(
      (await page.getByTestId('mission-paused-reason').textContent())?.includes('熔断暂停'),
      '应展示暂停/熔断原因',
    )
    // 点击失败节点 s2 展开右侧详情抽屉，验证从 prompt 提取的任务目标与失败原因
    await page.getByTestId('mission-stage-s2').click()
    await page.waitForTimeout(250)
    assert(
      (await page.getByTestId('mission-stage-drawer').getAttribute('data-open')) === 'true',
      '点击节点后应展开右侧节点详情抽屉',
    )
    assert(
      (await page.getByTestId('mission-drawer-objective').textContent())?.includes('触发器管理抽屉'),
      '抽屉应展示从 prompt 智能提取的任务目标',
    )
    await maybeShot(page, '01-serial-3pr-light.png')

    // 2. 续跑与暂停交互
    const resumeBtn = page.getByTestId('mission-btn-resume')
    assert((await resumeBtn.textContent()) === '从失败阶段续跑', '存在失败阶段时应显示从失败阶段续跑')
    await resumeBtn.click()
    await page.getByTestId('mission-btn-pause').waitFor({ timeout: 10000 })
    assert(
      (await page.getByTestId('mission-phase-badge').textContent()) === '执行中',
      '续跑后状态徽标应切换为执行中',
    )
    await page.getByTestId('mission-btn-pause').click()
    await page.getByTestId('mission-btn-resume').waitFor({ timeout: 10000 })
    assert(
      recordedControls.some(c => c.action === 'resume' && c.retryFailedStages === true),
      '应发送 resume + retryFailedStages=true RPC',
    )

    // 3. 切到 Bot 工作区，打开 5-PR 并行菱形 Mission 弹窗（亮色 + 抽屉展开态）
    await page.getByText('Starhive 研发助手').first().click()
    const diamondCard = page.getByTestId('host-control-task-mission00002')
    await diamondCard.waitFor({ timeout: 10000 })
    await diamondCard.click()

    const modal = page.getByTestId('bot-subtask-modal')
    await modal.waitFor({ timeout: 10000 })
    await modal.getByTestId('mission-board').waitFor({ timeout: 10000 })
    await modal.getByTestId('mission-progress-bar').waitFor({ timeout: 10000 })
    await modal.getByTestId('mission-dag-layers').waitFor({ timeout: 10000 })
    await page.waitForTimeout(350)

    // 验证降噪：无重复状态栏、无底栏、无空白对话文案、无重复控制按钮
    assert(
      (await modal.getByTestId('host-mission-status-sidebar').count()) === 0,
      '弹窗右侧默认应让渡给节点详情抽屉，不展示旧状态栏',
    )
    assert(
      (await modal.getByTestId('mission-btn-pause').count()) +
        (await modal.getByTestId('mission-btn-resume').count()) ===
        1,
      '弹窗顶栏与嵌入式 MissionBoard 不应重复渲染暂停/续跑按钮',
    )

    // 验证 5-PR 并行菱形 DAG：7 条有向边（1->3 扇出 + 3->1 扇入 + 1->1 串行）与并行节点最小宽度 >= 220px
    const diamondGeom = await verifyDagEdgeGeometry(modal, 7)
    for (const id of ['pr-2-broker-runner', 'pr-3-web-graph', 'pr-3b-legacy-shim']) {
      const node = diamondGeom.nodeRects.find(n => n.id === id)
      assert(node && node.width >= 220, `并行节点 ${id} 宽度过窄: ${node?.width}`)
    }
    await maybeShot(page, '02-parallel-5pr-modal-light.png')

    // 4. 切换真实暗色主题（通过 starhive.appearance=dark 重载触发真实主题引擎）
    await page.evaluate(() => localStorage.setItem('starhive.appearance', 'dark'))
    await page.reload({ waitUntil: 'networkidle' })
    assert(
      (await page.evaluate(() => document.documentElement.dataset.scheme)) === 'dark',
      '重载后应处于真实暗色主题 (data-scheme=dark)',
    )
    await page.getByText('Starhive 研发助手').first().click()
    await page.getByTestId('host-control-task-mission00002').waitFor({ timeout: 10000 })
    await page.getByTestId('host-control-task-mission00002').click()
    const darkModal = page.getByTestId('bot-subtask-modal')
    await darkModal.waitFor({ timeout: 10000 })
    await darkModal.getByTestId('mission-dag-layers').waitFor({ timeout: 10000 })
    await page.waitForTimeout(350)
    await maybeShot(page, '03-parallel-5pr-modal-dark.png')

    // 5. 窄视口 (1024px) 下验证抽屉切换为悬浮覆盖模式
    await page.setViewportSize({ width: 1024, height: 820 })
    await page.waitForTimeout(300)
    await maybeShot(page, '04-parallel-5pr-narrow-overlay-dark.png')
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForTimeout(200)

    // 6. 点击「进入主会话 ↗」关闭弹窗并跳转到完整 Mission 页面
    await darkModal.getByTestId('host-mission-enter-page-btn').click()
    await page.getByTestId('mission-board').waitFor({ timeout: 10000 })
    assert(
      (await page.getByTestId('bot-subtask-modal').count()) === 0,
      '点击进入主会话后弹窗应关闭',
    )
    await page.waitForTimeout(300)
    await maybeShot(page, '05-parallel-5pr-page-dark.png')

    // 7. 切回串行 3-PR 暗色截图
    await page.getByTestId('sidebar-mission-badge-mission00001').click()
    await page.getByTestId('mission-dag-layer-2').waitFor({ timeout: 10000 })
    await page.waitForTimeout(300)
    await maybeShot(page, '06-serial-3pr-dark.png')

    assert(consoleErrors.length === 0, `存在控制台错误: ${consoleErrors.join('; ')}`)
    assert(pageErrors.length === 0, `存在页面未捕获异常: ${pageErrors.join('; ')}`)
    console.log(
      '✓ Playwright E2E 验证全部通过：亮/暗色模式、串行 3-PR 与并行 5-PR 纵向依赖图、抽屉交互与弹窗降噪均无报错',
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
