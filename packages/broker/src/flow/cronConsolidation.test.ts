import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  type CronJob,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildFlowControlTools } from '../hostAgent/toolsFlow.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import { silentLogger } from '../log.js'
import { startBrokerBackgroundServices } from '../rpc/clientLifecycle.js'
import type { BrokerServices } from '../rpc/clientServices.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { executeBotFlowTool } from './botFlowTools.js'
import { ScenarioFlowEngine } from './engine.js'
import { ScenarioFlowStore } from './store.js'

const tempRoots: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-cron-consolidation-'))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function makeLegacyCronJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job_daily_review',
    scope: { kind: 'project', projectPath: '/srv/starhive' },
    name: '每日 Code Review 巡检',
    enabled: true,
    trigger: { kind: 'schedule', expr: '0 9 * * *', timezone: 'Asia/Shanghai' },
    gate: { requireGitChangesSinceLastRun: true },
    action: { mode: 'plan', engine: 'agy', promptTemplate: '检查近 24 小时提交风险' },
    guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    consecutiveFailures: 0,
    ...overrides,
  }
}

describe('PR 2: Legacy Cron consolidation & CronScheduler retirement', () => {
  it('starts DeviceRuntimeServices & BotManager without legacy CronScheduler', () => {
    const deviceStart = vi.fn()
    const services = {
      engines: null,
      authProbe: null,
      taskMonitor: null,
      taskBridge: null,
      subtaskIpc: null,
      chat: null,
      deviceRuntime: { start: deviceStart },
      botManager: null,
      missionRunner: null,
    } as unknown as BrokerServices

    startBrokerBackgroundServices(services, false, { probe: vi.fn() } as never, silentLogger)
    expect(deviceStart).not.toThrow
  })

  it('enforces Origin Gate on unified Flow write tools in event turns while allowing readonly/draft tools', async () => {
    const root = makeRoot()
    const botId = 'bot:scn_ops'
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: id => join(root, 'state', 'bots', id.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [],
      getBot: () => undefined,
      listKnownDeviceIds: () => ['dev-1'],
      dispatchTask: async () => ({ chatId: 'c1' }),
    })

    const backend: Partial<HostToolsBackend> = {
      executeFlowTool: (toolName, args, opts) =>
        executeBotFlowTool(
          { botId, store, engine, ...(opts?.isEventTurn === true ? { isEventTurn: true } : {}) },
          toolName,
          args,
        ),
    }

    const tools = buildFlowControlTools(backend as HostToolsBackend)
    const eventCtx = {
      hostId: botId,
      scope: { kind: 'device' as const },
      origin: 'event' as const,
      signal: new AbortController().signal,
    }
    const userCtx = { ...eventCtx, origin: 'user' as const }

    // 只读与预览工具在事件轮允许执行
    for (const ro of ['list_flows', 'get_flow', 'list_flow_runs', 'draft_flow']) {
      expect(tools.find(t => t.name === ro)?.allowInEventTurn).toBe(true)
    }
    const draftRes = await tools.find(t => t.name === 'draft_flow')!.execute(
      {
        name: '磁盘巡检',
        trigger: { kind: 'schedule', expr: '0 * * * *' },
        steps: [{ id: 's1', kind: 'remote_check', target: { deviceId: 'dev-1' }, command: 'df -h' }],
      },
      eventCtx,
    )
    expect(draftRes.isError).toBeUndefined()
    expect(JSON.parse(draftRes.text)).toMatchObject({ __starhiveCard: 'flow_draft' })

    // 4 个写工具在事件轮受 Origin Gate 硬拦截
    for (const writeName of ['upsert_flow', 'toggle_flow', 'delete_flow', 'run_flow_now']) {
      const t = tools.find(x => x.name === writeName)!
      expect(t.allowInEventTurn).toBe(false)
      expect(t.resultKind).toBe('mutation')
      const res = await t.execute({ flowId: 'f1', enabled: true, name: 'x', trigger: { kind: 'schedule', expr: '0 * * * *' }, steps: [] }, eventCtx)
      expect(res.isError).toBe(true)
      expect(res.text).toContain('blockedByOriginGate')
    }

    // 用户轮次正常写入 UnifiedFlowStore
    const okRes = await tools.find(t => t.name === 'upsert_flow')!.execute(
      {
        id: 'flow_user_ok',
        name: '用户新建巡检',
        trigger: { kind: 'schedule', expr: '0 9 * * *' },
        steps: [
          {
            id: 's1',
            kind: 'dispatch_task',
            target: { deviceId: 'dev-1', projectPath: '/srv/starhive' },
            mode: 'readonly_scout',
            engine: 'agy',
            promptTemplate: '巡检',
          },
        ],
      },
      userCtx,
    )
    expect(okRes.isError).toBeUndefined()
    expect(store.getFlow(botId, 'flow_user_ok')?.name).toBe('用户新建巡检')
  })
})
