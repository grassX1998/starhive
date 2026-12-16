import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')
const SHOT_DIR = process.env.E2E_SHOT_DIR || ''

const ISO_NOW = new Date().toISOString()
const ISO_FUTURE_TIMER = new Date(Date.now() + 25 * 60 * 1000).toISOString()
const ISO_EXPIRES = new Date(Date.now() + 12 * 3600 * 1000).toISOString()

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
    cpuLoad: { load1: 0.2, load5: 0.18, load15: 0.15 },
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
      server.close(() => resolve(addr.port))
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

  let triggersState = [
    {
      id: 'trg_e2e_1',
      name: 'PR 合入后唤醒发布',
      status: 'pending',
      when: { kind: 'task_event', target: { chatId: 'task-ui-1' }, on: ['pr_merged'] },
      then: {
        kind: 'wake_bot',
        instruction: '检查发布流水线并推送通知',
        severity: 'high',
        includeSourceContext: true,
      },
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      expiresAt: ISO_EXPIRES,
      onExpire: 'wake_bot',
      category: 'host',
      chainId: 'chn_e2e_1',
      chainDepth: 0,
      createdOrigin: 'user',
    },
    {
      id: 'trg_e2e_2',
      name: '双端联调汇聚',
      status: 'pending',
      when: {
        kind: 'task_barrier',
        targets: [{ chatId: 'task-ui-1' }, { chatId: 'task-api-2' }],
        on: ['completed'],
        mode: 'all',
        satisfied: { 'task-ui-1': { event: 'completed', at: ISO_NOW } },
      },
      then: {
        kind: 'send_to_task',
        target: { chatId: 'task-ui-1' },
        text: '联调条件已满足，开始回归测试',
        delivery: 'queue',
      },
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      expiresAt: ISO_EXPIRES,
      onExpire: 'wake_bot',
      category: 'host',
      chainId: 'chn_e2e_2',
      chainDepth: 0,
      createdOrigin: 'user',
    },
    {
      id: 'trg_e2e_3',
      name: '25 分钟后定时巡检',
      status: 'fired',
      when: { kind: 'timer', fireAt: ISO_FUTURE_TIMER, misfirePolicy: 'fire_if_within_grace' },
      then: {
        kind: 'wake_bot',
        instruction: '汇总当前构建与告警状态',
        severity: 'medium',
        includeSourceContext: true,
      },
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      firedAt: ISO_NOW,
      onExpire: 'silent',
      category: 'host',
      chainId: 'chn_e2e_3',
      chainDepth: 0,
      createdOrigin: 'user',
    },
    {
      id: 'trg_e2e_promote_pending',
      name: '上游 PR 合入后自动晋升下游',
      status: 'pending',
      when: { kind: 'task_event', target: { chatId: 'task-ui-1' }, on: ['pr_merged'] },
      then: {
        kind: 'promote_task',
        target: { chatId: 'task-plan-3' },
        baseRef: 'origin/master',
        fetchRemote: true,
        handoffNotes: '上游协议 PR 已合入，按 1A/2A/3A 落地',
        message: '请拉取最新 master 并开始执行',
        includeSourceContext: true,
      },
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      expiresAt: ISO_EXPIRES,
      onExpire: 'wake_bot',
      category: 'host',
      chainId: 'chn_e2e_p1',
      chainDepth: 0,
      createdOrigin: 'user',
    },
    {
      id: 'trg_e2e_promote_fired',
      name: '已完成自动晋升并开工',
      status: 'fired',
      when: { kind: 'task_event', target: { chatId: 'task-ui-1' }, on: ['pr_merged'] },
      then: {
        kind: 'promote_task',
        target: { chatId: 'task-plan-3' },
        baseRef: 'origin/master',
        fetchRemote: true,
        message: '开始集成验证',
        includeSourceContext: true,
      },
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      firedAt: ISO_NOW,
      onExpire: 'wake_bot',
      category: 'host',
      chainId: 'chn_e2e_p2',
      chainDepth: 0,
      createdOrigin: 'user',
    },
    {
      id: 'trg_e2e_promote_failed',
      name: '脏工作区晋升阻断示例',
      status: 'failed',
      when: { kind: 'task_event', target: { chatId: 'task-ui-1' }, on: ['pr_merged'] },
      then: {
        kind: 'promote_task',
        target: { chatId: 'task-plan-3' },
        baseRef: 'origin/master',
        fetchRemote: true,
        includeSourceContext: true,
      },
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      lastError: '工作区晋升被阻断（dirty_workspace）：存在 2 个未提交改动',
      onExpire: 'wake_bot',
      category: 'host',
      chainId: 'chn_e2e_p3',
      chainDepth: 0,
      createdOrigin: 'user',
    },
    {
      id: 'trg_e2e_sys',
      name: 'Subtask终态:跨项目只读子任务',
      status: 'pending',
      when: { kind: 'task_event', target: { chatId: 'task-ui-1' }, on: ['completed', 'pr_merged', 'error', 'archived'] },
      then: {
        kind: 'send_to_task',
        target: { chatId: 'task-api-2' },
        text: '[Subtask 终态回报] 子任务已结束',
        delivery: 'queue',
      },
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      onExpire: 'silent',
      category: 'subtask_terminal',
      chainId: 'chn_e2e_sys',
      chainDepth: 0,
      createdOrigin: 'user',
    },
  ]

  const triggerTaskMeta = {
    'task-ui-1': { title: '前端触发器挂载与验收', projectName: 'starhive', archived: false },
    'task-api-2': { title: '后端协议与推送路由', projectName: 'starhive', archived: true },
    'task-plan-3': { title: '自动晋升 Worktree 落地', projectName: 'starhive', archived: false },
  }

  const triggerRecentRuns = [
    {
      runId: 'run_e2e_3',
      triggerId: 'trg_e2e_3',
      triggerName: '25 分钟后定时巡检',
      outcome: 'fired',
      at: ISO_NOW,
      actionKind: 'wake_bot',
      summary: '已汇总构建与告警状态并推送至主对话',
      chainId: 'chn_e2e_3',
      chainDepth: 0,
    },
    {
      runId: 'run_e2e_p2',
      triggerId: 'trg_e2e_promote_fired',
      triggerName: '已完成自动晋升并开工',
      outcome: 'fired',
      at: ISO_NOW,
      actionKind: 'promote_task',
      summary: '已自动晋升任务 task-plan-3 至隔离工作区（分支 task/plan-3）并已下发开工指令',
      affectedChatId: 'task-plan-3',
      chainId: 'chn_e2e_p2',
      chainDepth: 0,
    },
  ]

  const activeTasks = [
    {
      chatId: 'task-ui-1',
      title: '前端触发器挂载与验收',
      engine: 'claude',
      projectPath: PROJECT.path,
      deviceId: DEVICE.deviceId,
      turnState: 'idle',
      branch: 'task/e8bd6083',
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
      chatId: 'task-api-2',
      title: '后端推送接口联调',
      engine: 'claude',
      projectPath: PROJECT.path,
      deviceId: DEVICE.deviceId,
      turnState: 'idle',
      branch: 'task/api-2',
      orchestrator: {
        deviceId: DEVICE.deviceId,
        hostId: 'bot:scn_starhive',
        botId: 'bot:scn_starhive',
        botName: 'Starhive 研发助手',
        boundAt: ISO_NOW,
      },
      updatedAt: ISO_NOW,
    },
  ]

  const transcriptEntries = [
    {
      seq: 1,
      kind: 'user',
      text: '帮我监听前端触发器 PR 合并，合并后唤醒我继续发布。',
      at: ISO_NOW,
    },
    {
      seq: 2,
      kind: 'assistant',
      origin: 'user',
      text: '已创建联动触发器，会在 PR 合入后自动唤醒处理；同时附带一条历史快照示例。',
      at: ISO_NOW,
      toolCalls: [
        {
          callId: 'call_trg_live',
          name: 'upsert_task_trigger',
          inputJson: JSON.stringify({
            name: 'PR 合入后唤醒发布',
            when: { kind: 'task_event', target: { chatId: 'task-ui-1' }, on: ['pr_merged'] },
            then: { kind: 'wake_bot', instruction: '检查发布流水线并推送通知', severity: 'high' },
          }),
          outputText: JSON.stringify({ ok: true, trigger: triggersState[0] }),
        },
        {
          callId: 'call_trg_promote',
          name: 'upsert_task_trigger',
          inputJson: JSON.stringify({
            name: '上游 PR 合入后自动晋升下游',
            when: { kind: 'task_event', target: { chatId: 'task-ui-1' }, on: ['pr_merged'] },
            then: {
              kind: 'promote_task',
              target: { chatId: 'task-plan-3' },
              baseRef: 'origin/master',
              fetchRemote: true,
              message: '请拉取最新 master 并开始执行',
            },
          }),
          outputText: JSON.stringify({ ok: true, trigger: triggersState[3] }),
        },
        {
          callId: 'call_trg_snapshot',
          name: 'upsert_task_trigger',
          inputJson: JSON.stringify({
            name: '历史归档定时复查',
            when: { kind: 'timer', delayMinutes: 15 },
            then: { kind: 'wake_bot', instruction: '复查灰度指标' },
          }),
          outputText: JSON.stringify({
            ok: true,
            trigger: { id: 'trg_e2e_archived', name: '历史归档定时复查', status: 'expired' },
          }),
        },
      ],
    },
  ]

  const cancelledTriggerIds = []
  const consoleErrors = []
  const pageErrors = []
  let browser

  try {
    await waitForHttp(baseUrl)
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    })
    const page = await context.newPage()
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', error => {
      pageErrors.push(error.message)
    })

    await page.route('**/api/**', async route => {
      const p = new URL(route.request().url()).pathname
      let body = { ok: true }
      if (p === '/api/devices') body = { devices: [DEVICE] }
      else if (p === '/api/gateway') body = { version: '0.1.0', protocol: 1, startedAt: ISO_NOW }
      else if (p === '/api/updates') body = { updates: [] }
      else if (p === '/api/artifacts') body = { artifacts: [] }
      else if (p === '/api/config') {
        body = {
          rev: 7,
          params: { heartbeatIntervalMs: 5000, onlineTimeoutMs: 15000, maxWsBufferedBytes: 4 * 1024 * 1024 },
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
              description: '负责 Starhive 触发器联动与发布编排',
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
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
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
        const makeSummary = hostId => ({
          hostId,
          scope: { kind: 'device' },
          title: hostId.startsWith('bot:') ? 'Starhive 研发助手' : DEVICE.hostname,
          turnState: 'idle',
          modelSelection: {},
          activeTasksCount: activeTasks.length,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
          lastSeq: 2,
          compression: {
            estimatedTokens: 1200,
            softBudgetTokens: 16000,
            hardBudgetTokens: 24000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 0,
          },
          updatedAt: ISO_NOW,
        })
        const makeBoard = () => ({
          generatedAt: ISO_NOW,
          scope: { kind: 'device' },
          activeTasks,
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
          activeTriggersCount: triggersState.filter(t => t.status === 'pending' || t.status === 'delayed' || t.status === 'firing').length,
        })

        let body = {}
        switch (frame.op) {
          case 'devices.subscribe':
            body = { devices: [DEVICE] }
            break
          case 'resume':
            body = { devices: [DEVICE], updates: [], terminals: [] }
            break
          case 'chat.list':
            body = { chats: [] }
            break
          case 'bot.listSummaries':
            body = { summaries: {}, offlineBotIds: [] }
            break
          case 'hostAgent.get':
            body = {
              summary: makeSummary('host:dev-1'),
              board: makeBoard(),
              memory: '',
              projectMemories: {},
              models: [],
            }
            break
          case 'hostAgent.subscribe':
            body = {
              hostId: 'host:dev-1',
              summary: makeSummary('host:dev-1'),
              board: makeBoard(),
              entries: transcriptEntries,
              hasMore: false,
              queue: [],
            }
            break
          case 'hostAgent.proposals.list':
            body = { proposals: [] }
            break
          case 'hostAgent.cron.list':
            body = { jobs: [], recentRuns: [] }
            break
          case 'hostAgent.triggers.list':
            body = { triggers: triggersState, recentRuns: triggerRecentRuns, taskMeta: triggerTaskMeta }
            break
          case 'hostAgent.triggers.cancel': {
            const id = reqBody.triggerId
            if (id) {
              cancelledTriggerIds.push(id)
              triggersState = triggersState.map(t =>
                t.id === id ? { ...t, status: 'cancelled', cancelReason: reqBody.reason ?? '用户手动取消' } : t,
              )
            }
            body = { cancelledIds: id ? [id] : [] }
            break
          }
          case 'bot.rpc': {
            const action = reqBody.action
            if (action === 'get') {
              body = {
                summary: makeSummary('bot:scn_starhive'),
                board: makeBoard(),
                memory: '',
                memoryUpdatedAt: ISO_NOW,
                projectMemories: {},
                models: [],
              }
            } else if (action === 'subscribe') {
              body = {
                hostId: 'bot:scn_starhive',
                summary: makeSummary('bot:scn_starhive'),
                board: makeBoard(),
                entries: transcriptEntries,
                hasMore: false,
                queue: [],
              }
            } else if (action === 'proposals.list') {
              body = { proposals: [] }
            } else if (action === 'cron.list') {
              body = { jobs: [], recentRuns: [] }
            } else if (action === 'flow.list') {
              body = { flows: [], recentRuns: [] }
            } else if (action === 'session.reviewList') {
              body = { suggestions: [] }
            } else if (action === 'triggers.list') {
              body = { triggers: triggersState, recentRuns: triggerRecentRuns, taskMeta: triggerTaskMeta }
            } else if (action === 'triggers.cancel') {
              const id = reqBody.payload?.triggerId
              if (id) {
                cancelledTriggerIds.push(id)
                triggersState = triggersState.map(t =>
                  t.id === id ? { ...t, status: 'cancelled', cancelReason: '用户手动取消' } : t,
                )
              }
              body = { cancelledIds: id ? [id] : [] }
            } else {
              body = { ok: true }
            }
            break
          }
          default:
            body = { ok: true }
        }
        ws.send(JSON.stringify({ t: 'res', id: frame.id, ok: true, body }))
      })
    })

    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.getByText('Starhive 研发助手').first().click()
    await page.waitForSelector('[data-testid="bot-workspace"]', { timeout: 10000 })

    // 1. 验证对话流内联触发器卡片（实时绑定 + 历史快照回落）
    const inlineLive = page.locator('[data-testid="host-agent-messages"] [data-testid="task-trigger-card-trg_e2e_1"]')
    await inlineLive.waitFor({ state: 'visible', timeout: 8000 })
    assert((await inlineLive.getAttribute('data-variant')) === 'inline', '对话流卡片应为 inline 形态')
    assert((await inlineLive.getAttribute('data-snapshot')) === 'false', '实时触发器不应标记为快照')
    assert((await inlineLive.textContent())?.includes('前端触发器挂载与验收'), '内联卡片应解析任务标题')

    const inlineSnap = page.locator('[data-testid="host-agent-messages"] [data-testid="task-trigger-card-trg_e2e_archived"]')
    await inlineSnap.waitFor({ state: 'visible', timeout: 8000 })
    assert((await inlineSnap.getAttribute('data-snapshot')) === 'true', '缺失触发器应回落为快照模式')
    assert((await inlineSnap.textContent())?.includes('快照'), '快照卡片应展示快照标识')

    const inlinePromote = page.locator('[data-testid="host-agent-messages"] [data-testid="task-trigger-card-trg_e2e_promote_pending"]')
    await inlinePromote.waitFor({ state: 'visible', timeout: 8000 })
    assert((await inlinePromote.getAttribute('data-variant')) === 'inline', 'promote_task 内联卡片应为 inline 形态')
    assert((await inlinePromote.textContent())?.includes('晋升工作区'), 'promote_task 内联卡片应展示「晋升工作区」')
    assert((await inlinePromote.textContent())?.includes('自动晋升 Worktree 落地'), 'promote_task 内联卡片应展示目标任务标题')

    // 2. 验证 Bot tasks 页签紧凑触发器摘要条（展开 + 跳转至 flow 页签）
    const banner = page.getByTestId('bot-active-triggers-banner')
    await banner.waitFor({ state: 'visible', timeout: 8000 })
    assert((await banner.textContent())?.includes('3 条生效中'), '紧凑摘要条应显示 3 条生效中')
    await page.getByTestId('bot-active-triggers-toggle').click()
    await page.getByTestId('bot-active-triggers-expanded').waitFor({ state: 'visible' })
    await page.getByTestId('bot-active-triggers-manage').click()

    // 3. 验证 Bot flow 页签完整触发器管理卡片（默认收纳系统内部、无横向溢出、展开详情、二次确认取消）
    const botTriggersCard = page.getByTestId('bot-triggers-card')
    await botTriggersCard.waitFor({ state: 'visible', timeout: 8000 })
    assert(
      (await botTriggersCard.locator('[data-testid="task-trigger-card-trg_e2e_sys"]').count()) === 0,
      '默认应收纳系统内部触发器',
    )
    const noOverflow = await botTriggersCard.evaluate(el => el.scrollWidth <= el.clientWidth + 1)
    assert(noOverflow, '窄栏内联动触发器卡片不应出现横向溢出')
    const barrierCard = botTriggersCard.getByTestId('task-trigger-card-trg_e2e_2')
    await barrierCard.getByTestId('trigger-expand-btn').click()
    await barrierCard.getByTestId('trigger-barrier-targets').waitFor({ state: 'visible' })
    assert(
      (await barrierCard.getByTestId('trigger-task-archived-task-api-2').textContent())?.includes('已归档'),
      'taskMeta 已归档任务应展示已归档徽标',
    )

    await maybeShot(page, '01-bot-triggers-light.png')

    const livePanelCard = botTriggersCard.getByTestId('task-trigger-card-trg_e2e_1')
    await livePanelCard.getByTestId('trigger-cancel-btn').click()
    await livePanelCard.getByTestId('trigger-cancel-confirm-btn').click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="host-agent-messages"] [data-testid="task-trigger-card-trg_e2e_1"]')
          ?.getAttribute('data-status') === 'cancelled',
      { timeout: 5000 },
    )
    assert(cancelledTriggerIds.includes('trg_e2e_1'), '取消操作应调用 triggers.cancel RPC')
    assert(
      (await inlineLive.getAttribute('data-status')) === 'cancelled',
      '取消后对话流内联卡片应实时同步为已取消',
    )
    // 切换至「全部」查看已取消卡片、已触发 promote_task 与失败 promote_task 三态
    await botTriggersCard.getByTestId('trigger-filter-all').click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="bot-triggers-card"] [data-testid="task-trigger-card-trg_e2e_1"]')
          ?.getAttribute('data-status') === 'cancelled',
      { timeout: 5000 },
    )
    const promotePending = botTriggersCard.getByTestId('task-trigger-card-trg_e2e_promote_pending')
    await promotePending.getByTestId('trigger-expand-btn').click()
    assert((await promotePending.getByTestId('trigger-details').textContent())?.includes('baseRef=origin/master'), 'promote_task 待触发卡片展开应展示 baseRef')
    const promoteFired = botTriggersCard.getByTestId('task-trigger-card-trg_e2e_promote_fired')
    assert((await promoteFired.getAttribute('data-status')) === 'fired', 'promote_task 已触发态应为 fired')
    const promoteFailed = botTriggersCard.getByTestId('task-trigger-card-trg_e2e_promote_failed')
    assert((await promoteFailed.getAttribute('data-status')) === 'failed', 'promote_task 失败态应为 failed')
    await promoteFailed.getByTestId('trigger-expand-btn').click()
    assert((await promoteFailed.getByTestId('trigger-error-box').textContent())?.includes('dirty_workspace'), 'promote_task 失败态展开应展示 dirty_workspace 错误')
    await maybeShot(page, '02-bot-promote-all-light.png')
    const sysCheckbox = botTriggersCard.locator('[data-testid="trigger-system-toggle"] input[type="checkbox"]')
    await sysCheckbox.check()
    await botTriggersCard.getByTestId('task-trigger-card-trg_e2e_sys').waitFor({ state: 'visible', timeout: 5000 })

    // 4. 切换真实深色主题并进入 Device Host 工作区，验证 HostControlPanel 底部联动触发器区块与暗色对比度
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.evaluate(() => {
      localStorage.setItem('starhive.appearance', 'dark')
    })
    await page.reload({ waitUntil: 'networkidle' })
    assert((await page.evaluate(() => document.documentElement.getAttribute('data-scheme'))) === 'dark', '应已切换为深色外观')
    await page.getByRole('tab', { name: 'Host' }).click()
    await page.getByText('alpha-dev').first().click()
    await page.waitForSelector('[data-testid="host-triggers-section"]', { timeout: 8000 })
    const hostTriggers = page.getByTestId('host-triggers-section')
    await hostTriggers.scrollIntoViewIfNeeded()
    await hostTriggers.getByTestId('task-trigger-card-trg_e2e_2').waitFor({ state: 'visible', timeout: 8000 })
    assert((await hostTriggers.textContent())?.includes('联动触发器'), 'HostControlPanel 底部应渲染联动触发器区块')
    await hostTriggers.getByTestId('task-trigger-card-trg_e2e_2').getByTestId('trigger-expand-btn').click()
    await hostTriggers.getByTestId('trigger-barrier-targets').waitFor({ state: 'visible' })
    await maybeShot(page, '02-host-triggers-dark.png')

    assert(consoleErrors.length === 0, `存在控制台错误：${consoleErrors.join('; ')}`)
    assert(pageErrors.length === 0, `存在页面未捕获异常：${pageErrors.join('; ')}`)
    console.log('✓ Playwright E2E 验证全部通过：对话流内联卡片 / 快照回落 / Bot 紧凑条与列表 / 详情展开与取消 / 亮暗色 Host 挂载')
  } finally {
    if (browser) await browser.close()
    previewProc.kill('SIGTERM')
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
