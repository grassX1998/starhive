import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  ChatApprovalBatchGetResponse,
  ChatApprovalDecision,
  ChatApprovalPolicyResponse,
  ChatApprovalRequestEventV3,
  ChatApproveBatchResponse,
  ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import {
  readApprovalPolicySync,
  resolveSafeReadAutoApproveForRoot,
  updateApprovalPolicySync,
} from '../approvalPolicy.js'
import { buildApprovalBatchSummary, computeApprovalBatchDigest } from '../approvals.js'
import { AsyncQueue } from '../async-queue.js'
import type { AdapterEvent, EngineAdapter } from '../contracts.js'
import type { ChatMeta, ReconstructedChat } from '../log.js'
import { createChat, useChatV3Harness, type ChatV3Frame } from '../v3TestHarness.js'
import { HostInteractionController } from './approvalsAndQuestions.js'
import { evaluateSafeReadAutoApprove, type ShellPreCheckContext } from './shellPreCheck.js'

const WORKSPACE_CTX: ShellPreCheckContext = {
  workspaceCwd: '/workspace/starhive',
}

describe('evaluateSafeReadAutoApprove', () => {
  it.each([
    'ls -la',
    'pwd',
    'cat README.md',
    'git status',
    'git log -n 10 --oneline',
    'git diff HEAD~1',
    'git branch -a',
    'rg "HostInteractionController" packages/',
    'rg "foo$" packages/',
    'ls -la packages/ | head -n 20',
    'git log --oneline | grep fix | wc -l',
    'sed -n "1,20p" package.json',
    'node --version',
    "echo 'hello $USER'",
    'find packages/broker -name "*.ts"',
  ])('allows closed safe_read command: %s', command => {
    const verdict = evaluateSafeReadAutoApprove(command, WORKSPACE_CTX)
    expect(verdict.allowed).toBe(true)
    expect(verdict.preCheck.category).toBe('safe_read')
  })

  it.each([
    // 重定向边界（全部拦截，包括 2>/dev/null 与 2>&1）
    ['echo hello > output.txt', '重定向'],
    ['echo hello >> output.txt', '重定向'],
    ['cat < README.md', '重定向'],
    ['rg "foo" packages/ 2>/dev/null', '重定向'],
    ['find packages/broker -name "*.ts" 2>&1', '重定向'],
    // 命令替换 / 进程替换 / 子 Shell / 变量展开
    ['echo "$(date +%s)"', '命令替换'],
    ['echo "`whoami`"', '命令替换'],
    ['diff <(ls a) <(ls b)', '进程替换'],
    ['(ls -la)', '子 Shell'],
    ['cat $TARGET_FILE', '变量展开'],
    ['ls "$TARGET_DIR"', '变量展开'],
    // 环境变量注入 & 后台执行
    ['LD_PRELOAD=/tmp/evil.so ls', '环境变量'],
    ['ls -la &', '后台'],
    // 不安全管道
    ['ls -la | tee out.txt', '管道写文件'],
    ['cat script.sh | sh', '管道执行'],
    ['ls | xargs rm', '管道 xargs'],
    // 白名单命令危险参数
    ['sort -o out.txt README.md', 'sort -o'],
    ['sort --output=out.txt README.md', 'sort --output'],
    ['yq -i ".a = 1" config.yaml', 'yq -i'],
    ['fd -x rm {}', 'fd -x'],
    ['fd --exec sh -c "echo hi"', 'fd --exec'],
    ['rg --pre=sh pattern packages/', 'rg --pre'],
    ['tree -o out.txt packages/', 'tree -o'],
    ['git -c core.pager="sh -c id" log', 'git -c'],
    ['git --exec-path=/tmp status', 'git --exec-path'],
    ['sed -i "s/a/b/" a.txt', 'sed -i'],
    ['sed "1w leak.txt" README.md', 'sed w'],
    ['sed "s/foo/bar/e" README.md', 'sed e'],
    ['awk \'{system("id")}\' README.md', 'awk system'],
    ['awk \'{getline x < "/etc/passwd"; print x}\' README.md', 'awk getline'],
    ['find . -name "*.tmp" -delete', 'find -delete'],
    ['find . -exec rm {} ;', 'find -exec'],
    ['date -s "2026-01-01"', 'date -s'],
    ['hostname evil-host', 'hostname 改名'],
    ['jq --rawfile s .env "."', 'jq --rawfile'],
    // 敏感文件 & 普通/高危/拦截命令
    ['cat .env', '敏感文件'],
    ['cat ~/.ssh/id_rsa', '敏感文件'],
    ['pnpm test', '普通命令'],
    ['rm -rf /', '高危拦截'],
  ])('rejects non-closed or unsafe command (%s) [%s]', command => {
    const verdict = evaluateSafeReadAutoApprove(command, WORKSPACE_CTX)
    expect(verdict.allowed).toBe(false)
    expect(verdict.reason.length).toBeGreaterThan(0)
  })
})

describe('approvalPolicy store (global + project overrides)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('defaults to enabled and supports global toggle + project override + reset', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-policy-'))
    dirs.push(root)

    // 默认开启
    expect(readApprovalPolicySync(root)).toEqual({
      safeReadAutoApprove: true,
      projectOverrides: {},
    })
    expect(resolveSafeReadAutoApproveForRoot(root, '/repo/app')).toEqual({
      enabled: true,
      source: 'global',
      projectPath: '/repo/app',
    })

    // 全局一键关闭
    const afterGlobalOff = updateApprovalPolicySync(root, { safeReadAutoApprove: false })
    expect(afterGlobalOff.safeReadAutoApprove).toBe(false)
    expect(resolveSafeReadAutoApproveForRoot(root, '/repo/app').enabled).toBe(false)

    // 项目级单独开启（路径末尾斜杠规范化）
    const afterProjectOn = updateApprovalPolicySync(root, {
      projectPath: '/repo/app/',
      projectSafeReadAutoApprove: true,
    })
    expect(afterProjectOn.effective).toEqual({
      projectPath: '/repo/app',
      safeReadAutoApprove: true,
      source: 'project',
    })
    expect(resolveSafeReadAutoApproveForRoot(root, '/repo/app')).toEqual({
      enabled: true,
      source: 'project',
      projectPath: '/repo/app',
    })
    expect(resolveSafeReadAutoApproveForRoot(root, '/repo/other')).toEqual({
      enabled: false,
      source: 'global',
      projectPath: '/repo/other',
    })

    // 清除项目覆盖回退全局
    const afterClear = updateApprovalPolicySync(root, {
      projectPath: '/repo/app',
      projectSafeReadAutoApprove: null,
    })
    expect(afterClear.projectOverrides).toEqual({})
    expect(afterClear.effective).toEqual({
      projectPath: '/repo/app',
      safeReadAutoApprove: false,
      source: 'global',
    })
  })
})

describe('HostInteractionController safe_read auto-approve & digest-bound batch approval', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function createHarness(opts?: { root?: string; failAnswer?: boolean }) {
    const root = opts?.root ?? mkdtempSync(join(tmpdir(), 'starhive-host-approval-'))
    if (opts?.root === undefined) dirs.push(root)

    const recorded: ChatStreamEvent[] = []
    const infoLogs: string[] = []
    const warnLogs: string[] = []
    const answered: Array<{
      nativeRef: string
      decision: ChatApprovalDecision
      extra?: { editedText?: string; message?: string }
    }> = []

    const logger: Logger = {
      debug: () => {},
      info: msg => infoLogs.push(msg),
      warn: msg => warnLogs.push(msg),
      error: () => {},
    }

    const adapter = {
      answer: vi.fn(
        async (
          nativeRef: string,
          decision: ChatApprovalDecision,
          extra?: { editedText?: string; message?: string },
        ) => {
          if (opts?.failAnswer) throw new Error('adapter unavailable')
          answered.push({ nativeRef, decision, ...(extra !== undefined ? { extra } : {}) })
        },
      ),
    } as unknown as EngineAdapter

    const meta = {
      chatId: 'chatbatch001',
      engine: 'claude',
      cwd: '/workspace/starhive',
      projectPath: '/workspace/starhive',
      mode: 'default',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      pendingNativeConfirms: [],
      hostInstances: [],
    } as unknown as ChatMeta
    const state = { mode: 'default' } as unknown as ReconstructedChat

    const controller = new HostInteractionController({
      logger,
      getInstance: () => 'hosttest',
      getMeta: () => meta,
      getState: () => state,
      getAdapter: () => adapter,
      persistMetaInBarrier: async () => {},
      record: async event => {
        const resolved = typeof event === 'function' ? event(recorded.length + 1) : event
        recorded.push(resolved)
      },
      putBlobToChat: async () => {
        throw new Error('unused')
      },
      resolveSafeReadAutoApprove: projectPath =>
        resolveSafeReadAutoApproveForRoot(root, projectPath),
    })

    return { root, controller, recorded, answered, infoLogs, warnLogs }
  }

  it('auto-approves closed safe_read commands by default and records audit log', async () => {
    const { controller, recorded, answered, infoLogs } = createHarness()

    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-read-1',
      kind: 'command',
      tool: 'Bash',
      summary: '运行命令 git status',
      command: 'git status',
      choices: ['once', 'session', 'reject'],
    })

    expect(answered).toEqual([{ nativeRef: 'native-read-1', decision: 'once' }])
    expect(recorded.map(e => e.type)).toEqual(['approval_req', 'approval_res'])
    const req = recorded[0] as ChatApprovalRequestEventV3
    const res = recorded[1] as Extract<ChatStreamEvent, { type: 'approval_res' }>
    expect(req.reason).toContain('safe_read 自动放行')
    expect(res.status).toBe('decided')
    expect(res.decision).toBe('once')
    expect(res.by).toBe('host')
    expect(res.note).toContain('safe_read 自动放行')
    expect(controller.getApprovalBatch().count).toBe(0)
    expect(infoLogs.some(line => line.includes('safe_read auto-approved'))).toBe(true)
  })

  it('respects global and project policy switch-off and leaves safe_read pending', async () => {
    const { root, controller, recorded, answered, infoLogs } = createHarness()
    updateApprovalPolicySync(root, { safeReadAutoApprove: false })

    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-read-off',
      kind: 'command',
      tool: 'Bash',
      summary: '运行命令 ls -la',
      command: 'ls -la',
      choices: ['once', 'session', 'reject'],
    })

    expect(answered).toHaveLength(0)
    expect(recorded).toHaveLength(1)
    expect(controller.getApprovalBatch().count).toBe(1)
    expect(infoLogs.some(line => line.includes('disabled by global policy'))).toBe(true)

    // 项目级重新开启后立即对后续审批生效
    updateApprovalPolicySync(root, {
      projectPath: '/workspace/starhive',
      projectSafeReadAutoApprove: true,
    })
    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-read-proj-on',
      kind: 'command',
      tool: 'Bash',
      summary: '运行命令 pwd',
      command: 'pwd',
      choices: ['once', 'reject'],
    })
    expect(answered).toEqual([{ nativeRef: 'native-read-proj-on', decision: 'once' }])
    expect(controller.getApprovalBatch().count).toBe(1)
  })

  it('falls back to manual pending when safe_read auto-approve adapter answer fails', async () => {
    const { controller, recorded, warnLogs } = createHarness({ failAnswer: true })

    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-read-fail',
      kind: 'command',
      tool: 'Bash',
      summary: '运行命令 ls -la',
      command: 'ls -la',
      choices: ['once', 'reject'],
    })

    expect(recorded.map(e => e.type)).toEqual(['approval_req'])
    expect(controller.getApprovalBatch().count).toBe(1)
    expect(warnLogs.some(line => line.includes('safe_read auto-approve fallback'))).toBe(true)
  })

  it('computes deterministic order-independent batch digest and changes on any mutation', () => {
    const reqA: ChatApprovalRequestEventV3 = {
      type: 'approval_req',
      requestId: 'hosttest-1',
      kind: 'command',
      tool: 'Bash',
      summary: 'run test',
      command: 'pnpm test',
      choices: ['once', 'session', 'reject'],
    }
    const reqB: ChatApprovalRequestEventV3 = {
      type: 'approval_req',
      requestId: 'hosttest-2',
      kind: 'command',
      tool: 'Bash',
      summary: 'run build',
      command: 'pnpm build',
      choices: ['once', 'reject'],
    }

    const d1 = computeApprovalBatchDigest([reqA, reqB])
    const d2 = computeApprovalBatchDigest([reqB, reqA])
    expect(d1).toBe(d2)
    expect(d1).toMatch(/^[0-9a-f]{64}$/)

    const summary = buildApprovalBatchSummary([reqB, reqA])
    expect(summary.digest).toBe(d1)
    expect(summary.requestIds).toEqual(['hosttest-1', 'hosttest-2'])

    // 命令改动导致摘要变化
    const dChanged = computeApprovalBatchDigest([{ ...reqA, command: 'pnpm verify' }, reqB])
    expect(dChanged).not.toBe(d1)
  })

  it('executes digest-bound batch approve/reject and rejects stale digest with latest digest', async () => {
    const { controller, answered } = createHarness()

    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-1',
      kind: 'command',
      tool: 'Bash',
      summary: '运行 pnpm test',
      command: 'pnpm test',
      choices: ['once', 'session', 'reject'],
    })
    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-2',
      kind: 'command',
      tool: 'Bash',
      summary: '运行 pnpm build',
      command: 'pnpm build',
      choices: ['once', 'session', 'reject'],
    })

    const batch1 = controller.getApprovalBatch()
    expect(batch1.count).toBe(2)

    // 期间新增一条待审批项 -> 旧 digest 必须被安全拒绝并返回最新摘要
    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-3',
      kind: 'command',
      tool: 'Bash',
      summary: '运行 mkdir -p dist',
      command: 'mkdir -p dist',
      choices: ['once', 'session', 'reject'],
    })

    const batch2 = controller.getApprovalBatch()
    expect(batch2.count).toBe(3)
    expect(batch2.digest).not.toBe(batch1.digest)

    const mismatchRes = await controller.opApproveBatch({
      expectDigest: batch1.digest,
      decision: 'once',
    })
    expect(mismatchRes).toEqual({
      applied: false,
      reason: 'digest_mismatch',
      expectedDigest: batch1.digest,
      currentDigest: batch2.digest,
      pendingCount: 3,
      pendingRequestIds: batch2.requestIds,
      decidedRequestIds: [],
      failed: [],
    })
    expect(answered).toHaveLength(0)

    // 使用最新摘要批量批准子集（前两项）
    const subsetIds = batch2.requestIds.slice(0, 2)
    const subsetDigest = computeApprovalBatchDigest(
      batch2.items
        .filter(item => subsetIds.includes(item.requestId))
        .map(item => ({ type: 'approval_req' as const, ...item })),
    )
    const subsetRes = await controller.opApproveBatch({
      expectDigest: subsetDigest,
      decision: 'once',
      requestIds: subsetIds,
    })
    expect(subsetRes.applied).toBe(true)
    expect(subsetRes.decidedRequestIds).toEqual(subsetIds)
    expect(subsetRes.pendingCount).toBe(1)
    expect(subsetRes.pendingRequestIds).toEqual([batch2.requestIds[2]])

    // 使用剩余最新摘要批量驳回最后一项
    const rejectRes = await controller.opApproveBatch({
      expectDigest: subsetRes.currentDigest,
      decision: 'reject',
      message: '暂不执行',
    })
    expect(rejectRes.applied).toBe(true)
    expect(rejectRes.decidedRequestIds).toEqual([batch2.requestIds[2]])
    expect(rejectRes.pendingCount).toBe(0)
    expect(answered[2]).toEqual({
      nativeRef: 'native-3',
      decision: 'reject',
      extra: { message: '暂不执行' },
    })

    // 空批次返回 empty_batch
    const emptyRes = await controller.opApproveBatch({
      expectDigest: rejectRes.currentDigest,
      decision: 'once',
    })
    expect(emptyRes.applied).toBe(false)
    expect(emptyRes.reason).toBe('empty_batch')
  })

  it('rejects batch without partial mutation when decision is not offered by a high-risk item', async () => {
    const { controller, answered } = createHarness()

    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-normal',
      kind: 'command',
      tool: 'Bash',
      summary: '运行 pnpm test',
      command: 'pnpm test',
      choices: ['once', 'session', 'reject'],
    })
    await controller.handleAdapterApproval({
      type: 'approval',
      nativeRef: 'native-high-risk',
      kind: 'command',
      tool: 'Bash',
      summary: '运行 git push --force origin feat/demo',
      command: 'git push --force origin feat/demo',
      choices: ['once', 'session', 'reject'],
    })

    const batch = controller.getApprovalBatch()
    expect(batch.count).toBe(2)

    // high_risk 项已被 PR-2 剥离 session 选项，整批提交 session 必须零副作用拒绝
    const res = await controller.opApproveBatch({
      expectDigest: batch.digest,
      decision: 'session',
    })
    expect(res.applied).toBe(false)
    expect(res.reason).toBe('decision_not_offered')
    expect(res.pendingCount).toBe(2)
    expect(res.decidedRequestIds).toEqual([])
    expect(answered).toHaveLength(0)
  })
})

describe('ChatManager RPC integration: approvalPolicy & approveBatch', () => {
  const harness = useChatV3Harness('starhive-pr7-')

  it('routes chat.approvalPolicyGet/Set and chat.approvalBatchGet/approveBatch end-to-end', async () => {
    const root = await harness.newRoot()
    const frames: ChatV3Frame[] = []
    const answered: Array<{ nativeRef: string; decision: ChatApprovalDecision }> = []

    const launcher = new harness.RealLauncher(() => {
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'claude',
        async start() {},
        events: () => queue.iterator(),
        async send() {
          queue.push({ type: 'turn_started', turnId: 't-rpc' })
          queue.push({
            type: 'approval',
            nativeRef: 'n-read',
            kind: 'command',
            tool: 'Bash',
            summary: '运行 git status',
            command: 'git status',
            choices: ['once', 'session', 'reject'],
          })
          queue.push({
            type: 'approval',
            nativeRef: 'n-write-1',
            kind: 'command',
            tool: 'Bash',
            summary: '运行 pnpm test',
            command: 'pnpm test',
            choices: ['once', 'session', 'reject'],
          })
          queue.push({
            type: 'approval',
            nativeRef: 'n-write-2',
            kind: 'command',
            tool: 'Bash',
            summary: '运行 pnpm build',
            command: 'pnpm build',
            choices: ['once', 'session', 'reject'],
          })
        },
        async interrupt() {},
        async setMode() {},
        async answer(nativeRef, decision) {
          answered.push({ nativeRef, decision })
        },
        async close() {
          queue.close()
        },
      } satisfies EngineAdapter
    })

    const manager = harness.makeManager(root, launcher, frames)

    // 1. 查询默认策略（默认开启）并切换项目级覆盖
    const initialPolicy = (await manager.dispatch('chat.approvalPolicyGet', {
      projectPath: root,
    })) as ChatApprovalPolicyResponse
    expect(initialPolicy.safeReadAutoApprove).toBe(true)
    expect(initialPolicy.effective?.safeReadAutoApprove).toBe(true)

    const updatedPolicy = (await manager.dispatch('chat.approvalPolicySet', {
      safeReadAutoApprove: true,
      projectPath: root,
      projectSafeReadAutoApprove: true,
    })) as ChatApprovalPolicyResponse
    expect(updatedPolicy.effective?.source).toBe('project')

    // 2. 启动对话发送消息：git status 自动放行，pnpm test + pnpm build 留在 pending
    const chatId = await createChat(manager, root)
    await manager.dispatch('chat.subscribe', { chatId, fromSeq: 0 })
    await manager.dispatch('chat.send', { chatId, text: 'run checks' })

    // 等待两条手动审批入列
    const deadline = Date.now() + 3000
    let batch = (await manager.dispatch('chat.approvalBatchGet', {
      chatId,
    })) as ChatApprovalBatchGetResponse
    while (batch.count < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
      batch = (await manager.dispatch('chat.approvalBatchGet', {
        chatId,
      })) as ChatApprovalBatchGetResponse
    }

    expect(answered).toEqual([{ nativeRef: 'n-read', decision: 'once' }])
    expect(batch.count).toBe(2)

    // 3. 错误摘要必须安全拒绝并返回最新摘要
    const wrongDigest = '0'.repeat(64)
    const rejected = (await manager.dispatch('chat.approveBatch', {
      chatId,
      expectDigest: wrongDigest,
      decision: 'once',
    })) as ChatApproveBatchResponse
    expect(rejected.applied).toBe(false)
    expect(rejected.reason).toBe('digest_mismatch')
    expect(rejected.currentDigest).toBe(batch.digest)

    // 4. 正确摘要一次性批量放行
    const applied = (await manager.dispatch('chat.approveBatch', {
      chatId,
      expectDigest: batch.digest,
      decision: 'once',
    })) as ChatApproveBatchResponse
    expect(applied.applied).toBe(true)
    expect(applied.decidedRequestIds).toEqual(batch.requestIds)
    expect(applied.pendingCount).toBe(0)
    expect(answered.map(item => item.nativeRef)).toEqual(['n-read', 'n-write-1', 'n-write-2'])
  })
})
