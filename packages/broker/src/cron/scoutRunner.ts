import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  type ChatMode,
  type CronJob,
  type EngineName,
  type ProposalSeverity,
} from '@starhive/protocol'

import { loadChatState, readChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import type { CreateProposalInput, DismissedFingerprintRecord } from '../hostAgent/proposalStore.js'
import type { Logger } from '../log.js'
import { evaluateAgyReadonlyApproval, loadAgyPermissions } from './agyReadonlyPolicy.js'
import type { GateCheckResult } from './gateRunner.js'

export interface ParsedScoutProposal {
  title: string
  category: string
  severity: ProposalSeverity
  fingerprint: string
  summary: string
  context: string
  proposedPlan: string
  affectedFiles: string[]
  verificationPlan?: string
  suggestedEngine?: EngineName
}

export interface ScoutExecutionResult {
  scoutChatId: string
  summary: string
  proposals: ParsedScoutProposal[]
  timedOut: boolean
  aborted: boolean
}

export interface RunScoutSubtaskInput {
  brokerRoot: string
  job: CronJob
  gate: GateCheckResult
  memory: string
  dismissed: readonly DismissedFingerprintRecord[]
  chat: ChatManager
  git?: GitManager
  homeDir?: string
  pollIntervalMs?: number
  signal?: AbortSignal
  logger?: Logger
  onScoutRegistered?: (chatId: string) => void
  onScoutCleaned?: (chatId: string, cleaned?: boolean) => void
}

const VALID_SEVERITIES = new Set<ProposalSeverity>(['low', 'medium', 'high', 'critical'])
const VALID_ENGINES = new Set<EngineName>(ENGINE_NAMES)

export function readOnlyModeForEngine(engine: EngineName): ChatMode {
  if (engine === 'codex') return 'read-only'
  if (engine === 'claude' || engine === 'opencode' || engine === 'agy') return 'plan'
  throw new Error(`引擎 "${String(engine)}" 不支持强制只读调研模式，已拒绝启动自动 Scout`)
}

export function buildScoutPrompt(input: {
  job: CronJob
  gate: GateCheckResult
  memory: string
  dismissed: readonly DismissedFingerprintRecord[]
}): string {
  const { job, gate, memory, dismissed } = input
  const sections: string[] = [
    `# Starhive 自动化只读调研任务：${job.name}`,
    `## 严格行为红线（必须遵守）`,
    `1. 本次任务为**纯只读调研与方案规划**，严禁修改任何代码、严禁 git commit、严禁 push、严禁创建 PR。`,
    `2. 仅针对确凿的问题、架构缺陷或高价值改进提出可执行方案；若当前无值得提出的问题，返回空数组 []，切勿凑数。`,
    `3. 严禁重复提出下方「已忽略指纹清单」中已被用户驳回的同类问题。`,
    ...(job.scope.kind === 'device'
      ? [
          `4. 当前为设备级只读调研（运行于隔离空只读临时目录），严禁修改 $HOME、系统配置或任何业务仓库文件。`,
        ]
      : []),
    `## 调研目标\n${job.action.promptTemplate}`,
  ]

  if (memory.trim().length > 0) {
    sections.push(`## 项目长期约束 (memory.md)\n${memory.trim()}`)
  }
  if (gate.recentChanges !== undefined && gate.recentChanges.length > 0) {
    sections.push(`## 最近代码变更范围 (git log --stat)\n\`\`\`\n${gate.recentChanges}\n\`\`\``)
  }
  if (gate.gateCommandOutput !== undefined && gate.gateCommandOutput.length > 0) {
    sections.push(`## 预检命令输出\n\`\`\`\n${gate.gateCommandOutput}\n\`\`\``)
  }
  if (dismissed.length > 0) {
    const lines = dismissed
      .slice(-50)
      .map(d => `- ${d.fingerprint} (${d.title})${d.reason ? ` — 驳回原因: ${d.reason}` : ''}`)
    sections.push(`## 已忽略指纹清单（禁止重复提）\n${lines.join('\n')}`)
  }

  if (job.action.mode === 'proposal') {
    sections.push(
      `## 结构化输出格式（必须在回复末尾包含以下 fenced JSON 块）`,
      '```json-proposals',
      '[',
      '  {',
      '    "title": "简短清晰的问题与方案标题",',
      '    "category": "bug | architecture | security | performance | test",',
      '    "severity": "low | medium | high | critical",',
      '    "fingerprint": "稳定去重指纹，例如 bug:auth-race:src/auth.ts",',
      '    "summary": "1-2 句话核心摘要",',
      '    "context": "完整的问题定位、代码路径、行号与根因分析（供后续执行 Agent 直接上手）",',
      '    "proposedPlan": "分步骤的具体修改方案",',
      '    "affectedFiles": ["relative/path/a.ts"],',
      '    "verificationPlan": "如何通过单测/集成测试验证修复",',
      `    "suggestedEngine": "${DEFAULT_ENGINE}"`,
      '  }',
      ']',
      '```',
    )
  } else {
    sections.push(`## 输出要求\n请给出精简清晰的巡检结论摘要，无需输出提案 JSON。`)
  }
  return sections.join('\n\n')
}

function normalizeProposalItem(raw: unknown): ParsedScoutProposal | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const title = str(obj.title)
  const summary = str(obj.summary)
  const context = str(obj.context) || summary
  const proposedPlan = str(obj.proposedPlan) || summary
  if (title.length === 0 || summary.length === 0) return null

  const rawSeverity = str(obj.severity).toLowerCase() as ProposalSeverity
  const severity: ProposalSeverity = VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : 'medium'
  const category = str(obj.category) || 'general'
  const affectedFiles = Array.isArray(obj.affectedFiles)
    ? obj.affectedFiles.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : []
  const fingerprint =
    str(obj.fingerprint) ||
    `${category}:${title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').slice(0, 64)}:${affectedFiles[0] ?? 'repo'}`
  const verificationPlan = str(obj.verificationPlan)
  const rawEngine = str(obj.suggestedEngine) as EngineName

  return {
    title,
    category,
    severity,
    fingerprint,
    summary,
    context,
    proposedPlan,
    affectedFiles,
    ...(verificationPlan.length > 0 ? { verificationPlan } : {}),
    ...(VALID_ENGINES.has(rawEngine) ? { suggestedEngine: rawEngine } : {}),
  }
}

/** 从调研 Subtask 的最后助手文本中解析结构化提案数组。 */
export function extractProposalsFromText(text: string): ParsedScoutProposal[] {
  const candidates: string[] = []
  const taggedRegex = /```json-proposals\s*([\s\S]*?)```/gi
  let match: RegExpExecArray | null = taggedRegex.exec(text)
  while (match !== null) {
    if (match[1]) candidates.push(match[1].trim())
    match = taggedRegex.exec(text)
  }
  if (candidates.length === 0) {
    const genericRegex = /```json\s*([\s\S]*?)```/gi
    let m2: RegExpExecArray | null = genericRegex.exec(text)
    while (m2 !== null) {
      if (m2[1]) candidates.push(m2[1].trim())
      m2 = genericRegex.exec(text)
    }
  }

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(candidates[i]!)
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed !== null &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { proposals?: unknown }).proposals)
          ? (parsed as { proposals: unknown[] }).proposals
          : null
      if (arr === null) continue
      const out: ParsedScoutProposal[] = []
      for (const item of arr) {
        const norm = normalizeProposalItem(item)
        if (norm !== null) out.push(norm)
      }
      return out.slice(0, 50)
    } catch {
      continue
    }
  }
  return []
}

async function detectBaseRef(git: GitManager | undefined, projectPath: string): Promise<string> {
  if (git === undefined) return 'HEAD'
  try {
    const info = await git.branches({ root: projectPath })
    if (info.current && info.current.trim().length > 0) return info.current.trim()
  } catch {
    // ignore
  }
  return 'HEAD'
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function cleanupScoutSession(
  chat: ChatManager,
  chatId: string,
  isProjectTask: boolean,
  logger?: Logger,
): Promise<boolean> {
  await chat.dispatch('chat.interrupt', { chatId }).catch(() => undefined)
  if (isProjectTask) {
    try {
      await chat.dispatch('task.archive', { chatId, force: true, clientProto: 3 })
      return true
    } catch (error) {
      logger?.warn(`cron scout task.archive failed (${chatId}): ${String(error)}`)
      await chat.dispatch('chat.close', { chatId }).catch(() => undefined)
      return false
    }
  }
  await chat.dispatch('chat.close', { chatId }).catch(() => undefined)
  try {
    await chat.dispatch('chat.archive', { chatId, archived: true, clientProto: 3 })
    return true
  } catch (error) {
    logger?.warn(`cron scout chat.archive failed (${chatId}): ${String(error)}`)
    return false
  }
}

/**
 * 复用现有 Coding 引擎派发只读调研 Subtask → 先设模型再发提示词 → 等待完成 → 解析 Proposal → 强制回收。
 */
export async function runScoutSubtask(input: RunScoutSubtaskInput): Promise<ScoutExecutionResult> {
  const { brokerRoot, job, gate, memory, dismissed, chat, git, signal, logger } = input
  const pollIntervalMs = input.pollIntervalMs ?? 2_000
  const prompt = buildScoutPrompt({ job, gate, memory, dismissed })
  const deadline = Date.now() + job.guardrails.timeoutMs
  const readOnlyMode = readOnlyModeForEngine(job.action.engine)
  const createOpId = `cron-scout-${randomUUID().slice(0, 12)}`

  const onAbortDuringCreate = (): void => {
    if (job.scope.kind === 'project') {
      void chat.dispatch('task.cancelSetup', { opId: createOpId }).catch(() => undefined)
    }
  }
  signal?.addEventListener('abort', onAbortDuringCreate, { once: true })

  let scoutChatId: string | null = null
  let deviceSandboxDir: string | null = null
  try {
    if (job.scope.kind === 'project') {
      const inspected =
        git?.inspectDirectory !== undefined
          ? await git.inspectDirectory(job.scope.projectPath).catch(() => null)
          : null
      const useWorktree = inspected === null ? true : inspected.isGitRepo && inspected.hasCommits
      const baseRef = useWorktree ? await detectBaseRef(git, job.scope.projectPath) : undefined
      const created = (await chat.dispatch('task.create', {
        opId: createOpId,
        projectPath: job.scope.projectPath,
        engine: job.action.engine,
        mode: readOnlyMode,
        workspaceMode: useWorktree ? 'worktree' : 'inplace',
        readonly: true,
        ...(baseRef !== undefined ? { baseRef } : {}),
        clientProto: 3,
      })) as { chatId: string }
      scoutChatId = created.chatId
    } else {
      deviceSandboxDir = mkdtempSync(join(tmpdir(), 'starhive-scout-device-'))
      if (process.platform !== 'win32') {
        try {
          chmodSync(deviceSandboxDir, 0o500)
        } catch {
          // ignore chmod error on restricted filesystems
        }
      }
      const created = (await chat.dispatch('chat.create', {
        engine: job.action.engine,
        mode: readOnlyMode,
        cwd: deviceSandboxDir,
        title: `[Cron调研] ${job.name}`,
        clientProto: 3,
      })) as { chatId: string }
      scoutChatId = created.chatId
    }
    signal?.removeEventListener('abort', onAbortDuringCreate)
    input.onScoutRegistered?.(scoutChatId)

    if (signal?.aborted) {
      return { scoutChatId, summary: '', proposals: [], timedOut: false, aborted: true }
    }

    if (job.action.model !== undefined && job.action.model.trim().length > 0) {
      await chat
        .dispatch('chat.setModel', {
          chatId: scoutChatId,
          model: job.action.model.trim(),
          clientProto: 3,
        })
        .catch(error => {
          logger?.warn(`cron scout setModel failed (${scoutChatId}): ${String(error)}`)
        })
    }

    await chat.dispatch('chat.send', {
      chatId: scoutChatId,
      clientMessageId: `cron-msg-${randomUUID().slice(0, 12)}`,
      input: { kind: 'prompt', text: prompt },
      clientProto: 3,
    })

    const agyPermissions =
      job.action.engine === 'agy' ? loadAgyPermissions(input.homeDir) : null
    const approvedRequestIds = new Set<string>()
    const approveFailures = new Map<string, number>()

    let timedOut = false
    let aborted = false
    let sawStartedOrMessages = false
    let finalAssistantText = ''

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        aborted = true
        break
      }
      await sleep(pollIntervalMs, signal)
      if (signal?.aborted) {
        aborted = true
        break
      }
      const meta = await readChatMeta(brokerRoot, scoutChatId).catch(() => null)
      if (meta === null) {
        throw new Error(`只读调研会话元数据意外丢失：${scoutChatId}`)
      }
      const loaded = await loadChatState(brokerRoot, meta).catch(() => null)
      const state = loaded?.state
      if (state === undefined || loaded === null) continue
      const hasErrorEvent = loaded.log.events.some(entry => entry.event.type === 'error')
      const assistantMsgs = state.messages.filter(m => m.role === 'assistant')
      if (
        state.turnState === 'running' ||
        assistantMsgs.length > 0 ||
        state.turnState === 'interrupted' ||
        hasErrorEvent
      ) {
        sawStartedOrMessages = true
      }
      if (assistantMsgs.length > 0) {
        finalAssistantText = assistantMsgs[assistantMsgs.length - 1]!.text
      }
      if (state.pending.size > 0 || state.questions.size > 0) {
        if (state.questions.size === 0 && agyPermissions !== null) {
          const blocked: Array<{ tool: string; reason: string }> = []
          for (const req of state.pending.values()) {
            const evalRes = evaluateAgyReadonlyApproval(req, agyPermissions, input.homeDir)
            if (!evalRes.allow) blocked.push({ tool: req.tool, reason: evalRes.reason })
          }
          if (blocked.length === 0) {
            let approvalDispatchFailed: string | null = null
            for (const [reqId, req] of state.pending) {
              if (approvedRequestIds.has(reqId)) continue
              approvedRequestIds.add(reqId)
              try {
                await chat.dispatch('chat.approve', {
                  chatId: scoutChatId,
                  requestId: reqId,
                  decision: 'once',
                  clientProto: 3,
                })
                logger?.info(
                  `cron scout auto-approved readonly agy request (${scoutChatId}, ${req.tool}): ${req.command ?? req.target ?? req.summary}`,
                )
              } catch (error) {
                approvedRequestIds.delete(reqId)
                const fails = (approveFailures.get(reqId) ?? 0) + 1
                approveFailures.set(reqId, fails)
                logger?.warn(
                  `cron scout auto-approve failed (${scoutChatId}, ${reqId}, attempt=${fails}): ${String(error)}`,
                )
                if (fails >= 3) {
                  approvalDispatchFailed = `自动放行只读审批失败（${req.tool}）：${error instanceof Error ? error.message : String(error)}`
                  break
                }
              }
            }
            if (approvalDispatchFailed === null) {
              sawStartedOrMessages = true
              continue
            }
            for (const [reqId] of state.pending) {
              await chat
                .dispatch('chat.approve', {
                  chatId: scoutChatId,
                  requestId: reqId,
                  decision: 'reject',
                  message: approvalDispatchFailed,
                  clientProto: 3,
                })
                .catch(() => undefined)
            }
            throw new Error(`只读调研触发审批阻塞（${approvalDispatchFailed}），已自动拒绝并中止回收`)
          }
          for (const [reqId] of state.pending) {
            await chat
              .dispatch('chat.approve', {
                chatId: scoutChatId,
                requestId: reqId,
                decision: 'reject',
                message: `自动化只读调研拦截未放行操作：${blocked.map(b => `${b.tool}(${b.reason})`).join('; ')}`,
                clientProto: 3,
              })
              .catch(() => undefined)
          }
          const detail = blocked.map(b => `${b.tool}：${b.reason}`).join('；')
          throw new Error(`只读调研触发审批阻塞（${detail}），已自动拒绝并中止回收`)
        }
        for (const [reqId] of state.pending) {
          await chat
            .dispatch('chat.approve', {
              chatId: scoutChatId,
              requestId: reqId,
              decision: 'reject',
              message: '自动化只读调研任务不支持交互审批，已自动拒绝并中止',
              clientProto: 3,
            })
            .catch(() => undefined)
        }
        const reason =
          state.pending.size > 0
            ? `只读调研触发审批阻塞（${[...state.pending.values()].map(p => p.tool).join(', ')}），已自动拒绝并中止回收`
            : '只读调研触发交互式提问阻塞，已自动中止回收'
        throw new Error(reason)
      }
      if (meta.closedAt !== undefined) break
      if (sawStartedOrMessages && state.turnState !== 'running') {
        if (hasErrorEvent && assistantMsgs.length === 0) {
          const lastErr = [...loaded.log.events].reverse().find(e => e.event.type === 'error')
          const errMsg = lastErr?.event.type === 'error' ? lastErr.event.message : '未知错误'
          throw new Error(`只读调研会话发生错误：${errMsg}`)
        }
        break
      }
    }

    if (!aborted && Date.now() >= deadline) {
      const meta = await readChatMeta(brokerRoot, scoutChatId).catch(() => null)
      const loaded = meta !== null ? await loadChatState(brokerRoot, meta).catch(() => null) : null
      if (loaded === null) {
        timedOut = true
      } else {
        const assistantMsgs = loaded.state.messages.filter(m => m.role === 'assistant')
        const hasErrorEvent = loaded.log.events.some(e => e.event.type === 'error')
        if (
          loaded.state.turnState === 'running' ||
          assistantMsgs.length > 0 ||
          hasErrorEvent ||
          meta?.closedAt !== undefined
        ) {
          sawStartedOrMessages = true
        }
        if (assistantMsgs.length > 0) {
          finalAssistantText = assistantMsgs[assistantMsgs.length - 1]!.text
        }
        if (loaded.state.turnState === 'running' || (!sawStartedOrMessages && meta?.closedAt === undefined)) {
          timedOut = true
        } else if (hasErrorEvent && assistantMsgs.length === 0) {
          const lastErr = [...loaded.log.events].reverse().find(e => e.event.type === 'error')
          const errMsg = lastErr?.event.type === 'error' ? lastErr.event.message : '未知错误'
          throw new Error(`只读调研会话发生错误：${errMsg}`)
        }
      }
    }

    const proposals =
      !aborted && !timedOut && job.action.mode === 'proposal'
        ? extractProposalsFromText(finalAssistantText)
        : []

    return {
      scoutChatId,
      summary: finalAssistantText.replace(/[\r\n]+/g, ' ').trim().slice(0, 600),
      proposals,
      timedOut,
      aborted,
    }
  } finally {
    signal?.removeEventListener('abort', onAbortDuringCreate)
    if (scoutChatId !== null) {
      const cleaned = await cleanupScoutSession(
        chat,
        scoutChatId,
        job.scope.kind === 'project',
        logger,
      )
      input.onScoutCleaned?.(scoutChatId, cleaned)
    }
    if (deviceSandboxDir !== null) {
      if (process.platform !== 'win32') {
        try {
          chmodSync(deviceSandboxDir, 0o700)
        } catch {
          // ignore
        }
      }
      try {
        rmSync(deviceSandboxDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }
}

export function toCreateProposalInput(
  job: CronJob,
  scoutChatId: string,
  parsed: ParsedScoutProposal,
): CreateProposalInput {
  return {
    scope: job.scope,
    title: parsed.title,
    category: parsed.category,
    severity: parsed.severity,
    fingerprint: parsed.fingerprint,
    summary: parsed.summary,
    context: parsed.context,
    proposedPlan: parsed.proposedPlan,
    affectedFiles: parsed.affectedFiles,
    ...(parsed.verificationPlan !== undefined ? { verificationPlan: parsed.verificationPlan } : {}),
    suggestedEngine: parsed.suggestedEngine ?? job.action.engine,
    sourceCronJobId: job.id,
    sourceScoutChatId: scoutChatId,
  }
}
