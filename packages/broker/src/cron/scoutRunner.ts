import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'

import {
  CHAT_ENGINE_MODES,
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  PROPOSAL_APPLY_ACTIONS,
  STAGING_DRAFT_KINDS,
  getAgentPlugin,
  type ChatMode,
  type CronJob,
  type EngineName,
  type FlowStagingDraft,
  type ProposalApplyAction,
  type ProposalSeverity,
  type StagingDraftKind,
} from '@starhive/protocol'

import { loadChatState, patchChatMeta, readChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import type { CreateProposalInput, DismissedFingerprintRecord } from '../hostAgent/proposalStore.js'
import type { Logger } from '../log.js'
import { normalizeThreePartFingerprint } from '../sessionReview/digestStore.js'
import { fenceUntrustedContent } from '../shared/untrustedFence.js'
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
  occurrenceCount?: number
  evidenceRefs?: string[]
  applyAction?: ProposalApplyAction
  stagingDrafts?: FlowStagingDraft[]
}

export interface ScoutExecutionResult {
  scoutChatId: string
  summary: string
  proposals: ParsedScoutProposal[]
  timedOut: boolean
  aborted: boolean
}

export interface ScoutOrchestratorMeta {
  deviceId: string
  hostId: string
  botId: string
  botName: string
  hostname: string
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
  /** 可选归属 Scenario Bot 编排元信息，写入后所有任务事件与待决策自动回流该 Bot 会话。 */
  orchestrator?: ScoutOrchestratorMeta
  onScoutRegistered?: (chatId: string) => void
  onScoutCleaned?: (chatId: string, cleaned?: boolean) => void
}

const VALID_SEVERITIES = new Set<ProposalSeverity>(['low', 'medium', 'high', 'critical'])
const VALID_ENGINES = new Set<EngineName>(ENGINE_NAMES)
const VALID_APPLY_ACTIONS = new Set<ProposalApplyAction>(PROPOSAL_APPLY_ACTIONS)
const VALID_STAGING_DRAFT_KINDS = new Set<StagingDraftKind>(STAGING_DRAFT_KINDS)
/** Prompt 仅注入最近 15 条已忽略指纹作提示，全量永久去重由 ProposalStore 机械化兜底。 */
export const MAX_PROMPT_DISMISSED_FINGERPRINTS = 15
const SEVERITY_RANK: Record<ProposalSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 }

/** 按严重度与触发频次聚重排序，按周期最多推送 Top N 高 ROI 决策卡（默认 Top 3）。 */
export function selectTopRoiProposals(proposals: readonly ParsedScoutProposal[], maxCount = 3): ParsedScoutProposal[] {
  const byFp = new Map<string, ParsedScoutProposal>()
  for (const p of proposals) {
    const fp = normalizeThreePartFingerprint(p.fingerprint, p.category, p.affectedFiles[0] ?? 'general')
    const cur = byFp.get(fp)
    if (cur === undefined) {
      byFp.set(fp, { ...p, fingerprint: fp })
    } else {
      const refs = [...new Set([...(cur.evidenceRefs ?? []), ...(p.evidenceRefs ?? [])])].slice(0, 50)
      byFp.set(fp, {
        ...cur,
        severity: SEVERITY_RANK[p.severity] > SEVERITY_RANK[cur.severity] ? p.severity : cur.severity,
        occurrenceCount: (cur.occurrenceCount ?? 1) + (p.occurrenceCount ?? 1),
        affectedFiles: [...new Set([...cur.affectedFiles, ...p.affectedFiles])].slice(0, 100),
        ...(refs.length > 0 ? { evidenceRefs: refs } : {}),
      })
    }
  }
  return [...byFp.values()]
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || (b.occurrenceCount ?? 1) - (a.occurrenceCount ?? 1))
    .slice(0, Math.max(0, Math.floor(maxCount)))
}

/** SessionReviewer 准入门禁：拦截机械单会话模板与空 affectedFiles 缺陷提案，聚重并限流 Top 3。 */
export function filterActionableSessionReviewProposals(proposals: readonly ParsedScoutProposal[], maxCount = 3): ParsedScoutProposal[] {
  return selectTopRoiProposals(
    proposals.filter(p => !/^review:chat:/i.test(p.fingerprint.trim()) && (p.applyAction === 'append_memory' || p.affectedFiles.length > 0)),
    maxCount,
  )
}

export function defaultModeForEngine(engine: EngineName): ChatMode {
  const entry = CHAT_ENGINE_MODES[engine]
  if (entry === undefined) {
    throw new Error(`引擎 "${String(engine)}" 未配置默认执行模式，已拒绝启动定时任务`)
  }
  return entry.default
}

export function buildScoutPrompt(input: {
  job: CronJob
  gate: GateCheckResult
  memory: string
  dismissed: readonly DismissedFingerprintRecord[]
}): string {
  const { job, gate, memory, dismissed } = input
  const questionToolName = getAgentPlugin(job.action.engine).builtinSkillAdapter.questionToolName
  const questionToolLabel =
    questionToolName !== undefined ? `结构化提问工具（\`${questionToolName}\`）` : '引擎原生问题卡'
  const sections: string[] = [
    `# Starhive 定时任务：${job.name}`,
    `## 执行约定`,
    `1. 本次任务以常规可读写任务权限在独立工作区运行；如在执行过程中需要向用户确认方案分支、需求范围、破坏性变更或提交/PR/合并策略，请优先调用${questionToolLabel}给出清晰选项卡片。`,
    ...(job.action.mode === 'proposal'
      ? [
          `2. 仅针对确凿的问题、架构缺陷或高价值改进提出可执行方案；若当前无值得提出的问题，返回空数组 []，切勿凑数。`,
          `3. 严禁重复提出下方「已忽略指纹清单」中已被用户驳回的同类问题。`,
        ]
      : []),
    `## 任务目标\n${job.action.promptTemplate}`,
  ]

  if (memory.trim().length > 0) {
    sections.push(`## 项目长期约束 (memory.md)\n${memory.trim()}`)
  }
  if (gate.recentChanges !== undefined && gate.recentChanges.length > 0) {
    const fencedDiff = fenceUntrustedContent(gate.recentChanges, {
      source: 'diff',
      label: 'git log --stat',
      maxChars: 8_000,
    })
    sections.push(`## 最近代码变更范围 (git log --stat)\n${fencedDiff}`)
  }
  if (gate.gateCommandOutput !== undefined && gate.gateCommandOutput.length > 0) {
    const fencedGateOut = fenceUntrustedContent(gate.gateCommandOutput, {
      source: 'ci_log',
      label: 'gate command output',
      maxChars: 8_000,
      truncateFrom: 'start',
    })
    sections.push(`## 预检命令输出\n${fencedGateOut}`)
  }
  if (gate.sessionReviewContext !== undefined && gate.sessionReviewContext.length > 0) {
    const fencedTelemetry = fenceUntrustedContent(gate.sessionReviewContext, {
      source: 'flow_output',
      label: 'session_review_telemetry',
      maxChars: 12_000,
    })
    sections.push(
      `## SessionReviewer 增量高信号遥测与效果闭环\n${fencedTelemetry}`,
      `## SessionReviewer 归因与输出约束\n` +
        `1. 仅按以下四类归因：\`prompt_skill\` | \`dcp_memory\` | \`engine_adapter\` | \`ux_attention\`。\n` +
        `2. 强制三段式去重指纹 \`<category>:<signalKind>:<targetKey>\`（严禁包含 chatId / seq / \`review:chat:*\`）。\n` +
        `3. 分层出口：规则/协作偏好沉淀选 \`applyAction: "append_memory"\`；代码/Prompt 缺陷选 \`applyAction: "dispatch_task"\` 且必须定位精确 \`affectedFiles\` 与行号，严禁产出空 \`affectedFiles\` 的机械模板。\n` +
        `4. 每条提案必须填写 \`evidenceRefs\`（引用上方 \`chat:...\` / \`host:...\` / \`cron:...\` / \`flow:...\`），每周期最多输出 Top 3 高 ROI 提案，宁缺毋滥。`,
    )
  }
  if (dismissed.length > 0) {
    const lines = dismissed
      .slice(-MAX_PROMPT_DISMISSED_FINGERPRINTS)
      .map(d => `- ${d.fingerprint} (${d.title})${d.reason ? ` — 驳回原因: ${d.reason}` : ''}`)
    sections.push(`## 已忽略指纹清单（最近 ${Math.min(dismissed.length, MAX_PROMPT_DISMISSED_FINGERPRINTS)} 条，禁止重复提）\n${lines.join('\n')}`)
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
  } else if (job.action.mode === 'task') {
    sections.push(`## 输出要求\n请直接完成任务目标并给出精简清晰的执行摘要与验证结果。`)
  } else {
    sections.push(`## 输出要求\n请给出精简清晰的执行结论摘要，无需输出提案 JSON。`)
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
  const rawAction = str(obj.applyAction) as ProposalApplyAction
  const evidenceRefs = Array.isArray(obj.evidenceRefs)
    ? obj.evidenceRefs
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .map(r => r.trim())
        .slice(0, 50)
    : []
  const rawOcc =
    typeof obj.occurrenceCount === 'number' && Number.isFinite(obj.occurrenceCount)
      ? Math.max(1, Math.min(10_000, Math.floor(obj.occurrenceCount)))
      : undefined
  const stagingDrafts: FlowStagingDraft[] = []
  if (Array.isArray(obj.stagingDrafts)) {
    for (const [idx, rawDraft] of obj.stagingDrafts.slice(0, 20).entries()) {
      if (rawDraft === null || typeof rawDraft !== 'object' || Array.isArray(rawDraft)) continue
      const d = rawDraft as Record<string, unknown>
      const kind = str(d.kind) as StagingDraftKind
      const targetRef = str(d.targetRef)
      if (!VALID_STAGING_DRAFT_KINDS.has(kind) || targetRef.length === 0) continue
      const body = str(d.body)
      const labels = Array.isArray(d.labels)
        ? d.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0).map(l => l.trim()).slice(0, 20)
        : []
      const platform = str(d.platform) === 'gitlab' ? 'gitlab' : 'github'
      stagingDrafts.push({
        id: str(d.id) || `draft_${String(idx + 1)}`,
        kind,
        platform,
        targetRef: targetRef.slice(0, 256),
        ...(body.length > 0 ? { body: body.slice(0, 8_000) } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        status: 'staged',
      })
    }
  }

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
    ...(rawOcc !== undefined ? { occurrenceCount: rawOcc } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(VALID_APPLY_ACTIONS.has(rawAction) ? { applyAction: rawAction } : {}),
    ...(stagingDrafts.length > 0 ? { stagingDrafts } : {}),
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

export async function detectBaseRef(
  git: GitManager | undefined,
  projectPath: string,
): Promise<string> {
  if (git === undefined) return 'HEAD'
  try {
    if (typeof git.remoteInfo === 'function') {
      const remote = await git.remoteInfo({ root: projectPath })
      if (remote.defaultBranch && remote.defaultBranch.trim().length > 0) {
        return remote.defaultBranch.trim()
      }
    }
  } catch {
    // ignore and fall back to branches inspection
  }
  try {
    const info = await git.branches({ root: projectPath })
    const localNames = new Set(info.branches.filter(b => b.remote !== true).map(b => b.name))
    for (const candidate of ['main', 'master']) {
      if (localNames.has(candidate)) return candidate
    }
    const remoteNames = new Set(info.branches.filter(b => b.remote === true).map(b => b.name))
    for (const candidate of ['main', 'master']) {
      if (remoteNames.has(`origin/${candidate}`)) return candidate
    }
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

export interface WaitForTaskCompletionResult {
  finalAssistantText: string
  timedOut: boolean
  aborted: boolean
  errorMessage?: string
}

/**
 * 轮询等待本地 Task/Chat 会话收敛（非 running 且无挂起审批/提问），并返回最终助手回复文本。
 * 供 `cron/scoutRunner` 与 `UnifiedFlowEngine` 的 `dispatch_task (awaitCompletion: true)` 共享复用。
 */
export async function waitForTaskCompletion(input: {
  brokerRoot: string
  chatId: string
  timeoutMs: number
  pollIntervalMs?: number
  signal?: AbortSignal
}): Promise<WaitForTaskCompletionResult> {
  const { brokerRoot, chatId, signal } = input
  const pollIntervalMs = input.pollIntervalMs ?? 2_000
  const deadline = Date.now() + input.timeoutMs

  let sawStartedOrMessages = false
  let finalAssistantText = ''
  let timedOut = false
  let aborted = false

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
    const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
    if (meta === null) {
      return { finalAssistantText, timedOut: false, aborted: false, errorMessage: `定时任务会话元数据意外丢失：${chatId}` }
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
      sawStartedOrMessages = true
      continue
    }
    if (meta.closedAt !== undefined) break
    if (sawStartedOrMessages && state.turnState !== 'running') {
      if (hasErrorEvent && assistantMsgs.length === 0) {
        const lastErr = [...loaded.log.events].reverse().find(e => e.event.type === 'error')
        const errMsg = lastErr?.event.type === 'error' ? lastErr.event.message : '未知错误'
        return { finalAssistantText, timedOut: false, aborted: false, errorMessage: `定时任务会话发生错误：${errMsg}` }
      }
      break
    }
  }

  if (!aborted && Date.now() >= deadline) {
    const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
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
      if (
        loaded.state.turnState === 'running' ||
        loaded.state.pending.size > 0 ||
        loaded.state.questions.size > 0 ||
        (!sawStartedOrMessages && meta?.closedAt === undefined)
      ) {
        timedOut = true
      } else if (hasErrorEvent && assistantMsgs.length === 0) {
        const lastErr = [...loaded.log.events].reverse().find(e => e.event.type === 'error')
        const errMsg = lastErr?.event.type === 'error' ? lastErr.event.message : '未知错误'
        return { finalAssistantText, timedOut: false, aborted: false, errorMessage: `定时任务会话发生错误：${errMsg}` }
      }
    }
  }

  return { finalAssistantText, timedOut, aborted }
}

/**
 * 复用现有 Coding 引擎按默认可读写权限派发定时任务 → 先设模型再发提示词 → 等待完成 → 按模式解析结果（不强制自动归档回收）。
 */
export async function runScoutSubtask(input: RunScoutSubtaskInput): Promise<ScoutExecutionResult> {
  const { brokerRoot, job, gate, memory, dismissed, chat, git, signal, logger } = input
  const pollIntervalMs = input.pollIntervalMs ?? 2_000
  const prompt = buildScoutPrompt({ job, gate, memory, dismissed })
  const engineMode = defaultModeForEngine(job.action.engine)
  const createOpId = `cron-task-${randomUUID().slice(0, 12)}`

  const onAbortDuringCreate = (): void => {
    if (job.scope.kind === 'project') {
      void chat.dispatch('task.cancelSetup', { opId: createOpId }).catch(() => undefined)
    }
  }
  signal?.addEventListener('abort', onAbortDuringCreate, { once: true })

  let scoutChatId: string | null = null
  let timedOut = false
  let aborted = false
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
        mode: engineMode,
        workspaceMode: useWorktree ? 'worktree' : 'inplace',
        ...(baseRef !== undefined ? { baseRef } : {}),
        cronScout: true,
        cronActionMode: job.action.mode,
        clientProto: 3,
      })) as { chatId: string }
      scoutChatId = created.chatId
    } else {
      const created = (await chat.dispatch('chat.create', {
        engine: job.action.engine,
        mode: engineMode,
        cwd: input.homeDir ?? homedir(),
        title: `[定时任务] ${job.name}`,
        cronScout: true,
        clientProto: 3,
      })) as { chatId: string }
      scoutChatId = created.chatId
    }
    signal?.removeEventListener('abort', onAbortDuringCreate)
    if (input.orchestrator !== undefined) {
      await patchChatMeta(brokerRoot, scoutChatId, {
        orchestrator: {
          ...input.orchestrator,
          boundAt: new Date().toISOString(),
        },
      }).catch(error => {
        logger?.warn(`cron task patch orchestrator failed (${scoutChatId}): ${String(error)}`)
      })
    }
    input.onScoutRegistered?.(scoutChatId)

    if (signal?.aborted) {
      aborted = true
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
          logger?.warn(`cron task setModel failed (${scoutChatId}): ${String(error)}`)
        })
    }

    await chat.dispatch('chat.send', {
      chatId: scoutChatId,
      clientMessageId: `cron-msg-${randomUUID().slice(0, 12)}`,
      input: { kind: 'prompt', text: prompt },
      clientProto: 3,
    })

    const waited = await waitForTaskCompletion({
      brokerRoot,
      chatId: scoutChatId,
      timeoutMs: job.guardrails.timeoutMs,
      pollIntervalMs,
      ...(signal !== undefined ? { signal } : {}),
    })
    aborted = waited.aborted
    timedOut = waited.timedOut
    if (waited.errorMessage !== undefined) {
      throw new Error(waited.errorMessage)
    }
    const finalAssistantText = waited.finalAssistantText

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
    if (scoutChatId !== null && (aborted || timedOut)) {
      await chat.dispatch('chat.interrupt', { chatId: scoutChatId }).catch(() => undefined)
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
    ...(parsed.occurrenceCount !== undefined ? { occurrenceCount: parsed.occurrenceCount } : {}),
    ...(parsed.evidenceRefs !== undefined && parsed.evidenceRefs.length > 0
      ? { evidenceRefs: parsed.evidenceRefs }
      : {}),
    ...(parsed.applyAction !== undefined ? { applyAction: parsed.applyAction } : {}),
  }
}
