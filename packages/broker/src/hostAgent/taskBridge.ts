import { randomUUID } from 'node:crypto'

import type {
  BrokerEvtBody,
  ChatApprovalDecision,
  EngineName,
  HostAgentPendingDecision,
  HostAgentProjectOverview,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentTaskDigest,
  HostProposal,
  TaskArchiveResponse,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { listChatMetas, loadChatState, readChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import { readTaskDeliveryState } from '../scm/deliveryStore.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import type { HostControlEvent } from './eventBus.js'
import type { ProposalStore } from './proposalStore.js'
import { hostIdForScope, normalizeProjectPath, safeSliceChars } from './store.js'

const MAX_REMOTE_SIGNATURE_ENTRIES = 1_000

export interface HostTaskBridgeDeps {
  brokerRoot: string
  getChat: () => ChatManager | null
  getGit?: () => GitManager | undefined
  listManagedProjects: () => string[]
  proposals: ProposalStore
  countEnabledCrons: (scope: HostAgentScope) => number
  isIgnoredChat?: (chatId: string) => boolean
  now?: () => Date
}

function taskProjectOf(meta: ChatMeta): string {
  return normalizeProjectPath(meta.projectPath ?? meta.cwd)
}

function matchesScope(meta: ChatMeta, scope: HostAgentScope): boolean {
  if (scope.kind === 'device') return true
  return taskProjectOf(meta) === normalizeProjectPath(scope.projectPath)
}

export function normalizeApprovalDecision(raw?: string): ChatApprovalDecision {
  if (raw === 'once' || raw === 'session' || raw === 'reject') return raw
  throw new Error(
    `非法或缺失审批决策值 "${String(raw ?? '')}"，必须显式指定 once / session / reject`,
  )
}

async function detectBaseRef(git: GitManager | undefined, projectPath: string): Promise<string> {
  if (git === undefined) return 'main'
  try {
    const info = await git.branches({ root: projectPath })
    if (info.current && info.current.trim().length > 0) return info.current.trim()
    const preferred = info.branches.find(b => b.name === 'main' || b.name === 'master')
    if (preferred !== undefined) return preferred.name
  } catch {
    // 非 git 或查询失败回退 HEAD
  }
  return 'HEAD'
}

export class HostTaskBridge {
  private readonly now: () => Date
  private readonly lastRemoteSignature = new Map<string, string>()
  private readonly activeDecisionRequests = new Map<string, Set<string>>()

  constructor(private readonly deps: HostTaskBridgeDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  private markDecisionPending(chatId: string, requestId: string): void {
    let set = this.activeDecisionRequests.get(chatId)
    if (set === undefined) {
      set = new Set<string>()
      this.activeDecisionRequests.set(chatId, set)
    }
    set.add(requestId)
  }

  private clearDecisionPending(chatId: string, requestId?: string): void {
    if (requestId === undefined) {
      this.activeDecisionRequests.delete(chatId)
      return
    }
    const set = this.activeDecisionRequests.get(chatId)
    if (set === undefined) return
    set.delete(requestId)
    if (set.size === 0) this.activeDecisionRequests.delete(chatId)
  }

  async buildStateBoard(scope: HostAgentScope): Promise<HostAgentStateBoard> {
    const nowIso = this.now().toISOString()
    const metas = await listChatMetas(this.deps.brokerRoot)
    const activeTasks: HostAgentTaskDigest[] = []
    const pendingDecisions: HostAgentPendingDecision[] = []
    const perProject = new Map<string, { activeTasks: number; blockedDecisions: number }>()

    for (const project of this.deps.listManagedProjects()) {
      const norm = normalizeProjectPath(project)
      if (!perProject.has(norm)) {
        perProject.set(norm, { activeTasks: 0, blockedDecisions: 0 })
      }
    }

    for (const meta of metas) {
      if (meta.archived === true || meta.closedAt !== undefined) continue
      if (this.deps.isIgnoredChat?.(meta.chatId) === true) continue
      const proj = taskProjectOf(meta)
      const bucket = perProject.get(proj) ?? { activeTasks: 0, blockedDecisions: 0 }
      bucket.activeTasks += 1
      perProject.set(proj, bucket)

      if (!matchesScope(meta, scope)) continue

      const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
      const state = loaded?.state ?? null
      const remote = await readTaskRemoteStatus(this.deps.brokerRoot, meta.chatId).catch(() => null)
      const delivery = await readTaskDeliveryState(this.deps.brokerRoot, meta.chatId).catch(() => null)

      let blockedKind: 'question' | 'approval' | undefined
      let blockedSummary: string | undefined

      if (state !== null) {
        for (const [reqId, q] of state.questions) {
          bucket.blockedDecisions += 1
          const firstQ = q.questions[0]
          const summary = firstQ?.question ?? '等待回答提问'
          const options = firstQ?.options.map(o => o.label)
          const questionOptions = firstQ?.options.map(o => ({
            label: o.label,
            value: o.value,
            ...(o.description !== undefined ? { description: o.description.slice(0, 500) } : {}),
          }))
          const questions = q.questions.slice(0, 8).map(item => ({
            key: item.key.slice(0, 128),
            ...(item.header !== undefined ? { header: item.header.slice(0, 200) } : {}),
            question: item.question.slice(0, 2000),
            options: item.options.slice(0, 16).map(o => ({
              label: o.label.slice(0, 500),
              value: o.value.slice(0, 500),
              ...(o.description !== undefined ? { description: o.description.slice(0, 500) } : {}),
            })),
            ...(item.multiSelect !== undefined ? { multiSelect: item.multiSelect } : {}),
            ...(item.allowOther !== undefined ? { allowOther: item.allowOther } : {}),
            ...(item.required !== undefined ? { required: item.required } : {}),
          }))
          if (blockedKind === undefined) {
            blockedKind = 'question'
            blockedSummary = summary.slice(0, 500)
          }
          pendingDecisions.push({
            chatId: meta.chatId,
            taskTitle: safeSliceChars(meta.title ?? meta.chatId, 200),
            projectPath: proj,
            kind: 'question',
            requestId: reqId,
            summary: summary.slice(0, 2000),
            ...(options !== undefined && options.length > 0 ? { options: options.slice(0, 16) } : {}),
            ...(firstQ?.key !== undefined ? { questionKey: firstQ.key } : {}),
            ...(questionOptions !== undefined && questionOptions.length > 0
              ? { questionOptions: questionOptions.slice(0, 16) }
              : {}),
            ...(firstQ?.allowOther !== undefined ? { allowOther: firstQ.allowOther } : {}),
            ...(q.questions.length > 1 ? { multiQuestion: true } : {}),
            ...(questions.length > 0 ? { questions } : {}),
            createdAt: meta.updatedAt,
          })
        }
        for (const [reqId, ap] of state.pending) {
          bucket.blockedDecisions += 1
          const summary = `${ap.tool}: ${ap.summary ?? '等待审批'}`
          if (blockedKind === undefined) {
            blockedKind = 'approval'
            blockedSummary = summary.slice(0, 500)
          }
          pendingDecisions.push({
            chatId: meta.chatId,
            taskTitle: safeSliceChars(meta.title ?? meta.chatId, 200),
            projectPath: proj,
            kind: 'approval',
            requestId: reqId,
            summary: summary.slice(0, 2000),
            options: ['once', 'session', 'reject'],
            createdAt: meta.updatedAt,
          })
        }
      }

      activeTasks.push({
        chatId: meta.chatId,
        title: safeSliceChars(meta.title ?? meta.chatId, 200),
        engine: meta.engine,
        projectPath: proj,
        turnState: state?.turnState ?? 'idle',
        ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
        ...(remote?.pr?.number !== undefined ? { prNumber: remote.pr.number } : {}),
        ...(remote?.pr?.state !== undefined ? { prState: remote.pr.state } : {}),
        ...(remote?.ci?.state !== undefined ? { ciState: remote.ci.state } : {}),
        ...(delivery?.phase !== undefined ? { deliveryPhase: delivery.phase } : {}),
        ...(blockedKind !== undefined ? { blockedKind } : {}),
        ...(blockedSummary !== undefined ? { blockedSummary } : {}),
        updatedAt: meta.updatedAt,
      })
    }

    activeTasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

    const hostId = hostIdForScope(scope)
    const pendingProposalsCount = this.deps.proposals.list(hostId, 'pending').length
    const enabledCronsCount = this.deps.countEnabledCrons(scope)

    let projectOverviews: HostAgentProjectOverview[] | undefined
    if (scope.kind === 'device') {
      projectOverviews = [...perProject.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([projectPath, stats]) => {
          const pScope: HostAgentScope = { kind: 'project', projectPath }
          const pHostId = hostIdForScope(pScope)
          return {
            projectPath,
            hostId: pHostId,
            activeTasks: stats.activeTasks,
            blockedDecisions: stats.blockedDecisions,
            pendingProposals: this.deps.proposals.list(pHostId, 'pending').length,
            enabledCrons: this.deps.countEnabledCrons(pScope),
          }
        })
    }

    return {
      generatedAt: nowIso,
      scope,
      activeTasks: activeTasks.slice(0, 200),
      pendingDecisions: pendingDecisions.slice(0, 100),
      pendingProposalsCount,
      enabledCronsCount,
      ...(projectOverviews !== undefined ? { projectOverviews: projectOverviews.slice(0, 200) } : {}),
    }
  }

  async getTaskDetail(chatId: string, scope: HostAgentScope): Promise<Record<string, unknown>> {
    const meta = await readChatMeta(this.deps.brokerRoot, chatId)
    if (meta === null || !matchesScope(meta, scope)) {
      throw new Error(`任务不存在或不属于当前作用域：${chatId}`)
    }
    const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
    const state = loaded?.state ?? null
    const remote = await readTaskRemoteStatus(this.deps.brokerRoot, chatId).catch(() => null)
    const delivery = await readTaskDeliveryState(this.deps.brokerRoot, chatId).catch(() => null)
    const lastAssistant = state?.messages.filter(m => m.role === 'assistant').slice(-1)[0]
    return {
      chatId: meta.chatId,
      title: meta.title ?? meta.chatId,
      engine: meta.engine,
      projectPath: taskProjectOf(meta),
      worktree: meta.worktree,
      turnState: state?.turnState ?? 'idle',
      lastAssistantText: lastAssistant?.text?.slice(-2000) ?? '',
      plan: state?.plan,
      remoteStatus: remote,
      delivery,
      pendingQuestions: state ? [...state.questions.values()] : [],
      pendingApprovals: state ? [...state.pending.values()] : [],
      archived: meta.archived === true,
      closedAt: meta.closedAt,
    }
  }

  async createTask(input: {
    projectPath: string
    title: string
    prompt: string
    engine?: EngineName
    model?: string
    branch?: string
    baseRef?: string
  }): Promise<{ chatId: string; branch?: string }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const normalizedProj = normalizeProjectPath(input.projectPath)
    const baseRef = input.baseRef ?? (await detectBaseRef(this.deps.getGit?.(), normalizedProj))
    const engine: EngineName = input.engine ?? 'claude'
    const trimmedModel = input.model?.trim()
    const initialText = `# ${input.title}\n\n${input.prompt}`
    if (trimmedModel !== undefined && trimmedModel.length > 0) {
      const res = (await chat.dispatch('task.create', {
        opId: `host-${randomUUID().slice(0, 12)}`,
        projectPath: normalizedProj,
        engine,
        baseRef,
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        clientProto: 3,
      })) as { chatId: string; worktree?: { branch?: string } }
      await chat
        .dispatch('chat.setModel', {
          chatId: res.chatId,
          model: trimmedModel,
          clientProto: 3,
        })
        .catch(() => undefined)
      await chat.dispatch('chat.send', {
        chatId: res.chatId,
        clientMessageId: `host-msg-${randomUUID().slice(0, 12)}`,
        input: { kind: 'prompt', text: initialText },
        clientProto: 3,
      })
      return {
        chatId: res.chatId,
        ...(res.worktree?.branch !== undefined ? { branch: res.worktree.branch } : {}),
      }
    }
    const res = (await chat.dispatch('task.create', {
      opId: `host-${randomUUID().slice(0, 12)}`,
      projectPath: normalizedProj,
      engine,
      baseRef,
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      initialInput: {
        clientMessageId: `host-msg-${randomUUID().slice(0, 12)}`,
        text: initialText,
      },
      clientProto: 3,
    })) as { chatId: string; worktree?: { branch?: string } }
    return {
      chatId: res.chatId,
      ...(res.worktree?.branch !== undefined ? { branch: res.worktree.branch } : {}),
    }
  }

  async dispatchApprovedProposal(
    proposal: HostProposal,
    options: { userNote?: string; engine?: EngineName; model?: string } = {},
  ): Promise<{ chatId: string; branch?: string }> {
    if (proposal.scope.kind !== 'project') {
      throw new Error('仅项目级提案支持派发隔离 Worktree Task')
    }
    const promptParts = [
      `## 背景与诊断上下文\n${proposal.context}`,
      `## 已确认修改方案\n${proposal.proposedPlan}`,
      proposal.affectedFiles.length > 0
        ? `## 预计涉及文件\n${proposal.affectedFiles.map(f => `- ${f}`).join('\n')}`
        : '',
      proposal.verificationPlan ? `## 验证计划\n${proposal.verificationPlan}` : '',
      options.userNote && options.userNote.trim().length > 0
        ? `## 用户确认附言与补充约束\n${options.userNote.trim()}`
        : '',
      '## 交付要求\n请严格按上述已确认方案在当前独立 Worktree 中实现并完成本地测试验证。',
    ].filter(Boolean)

    return this.createTask({
      projectPath: proposal.scope.projectPath,
      title: proposal.title,
      prompt: promptParts.join('\n\n'),
      engine: options.engine ?? proposal.suggestedEngine ?? 'claude',
      ...(options.model !== undefined ? { model: options.model } : {}),
    })
  }

  async sendToTask(input: {
    chatId: string
    scope: HostAgentScope
    text: string
    delivery?: 'queue' | 'steer' | 'interrupt'
  }): Promise<{ ok: boolean }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, input.chatId)
    if (meta === null || !matchesScope(meta, input.scope)) {
      throw new Error(`任务不存在或越界：${input.chatId}`)
    }
    if (input.delivery === 'interrupt') {
      await chat.dispatch('chat.interrupt', { chatId: input.chatId }).catch(() => undefined)
    }
    await chat.dispatch('chat.send', {
      chatId: input.chatId,
      clientMessageId: `host-send-${randomUUID().slice(0, 12)}`,
      input: { kind: 'prompt', text: input.text },
      ...(input.delivery === 'steer' || input.delivery === 'queue'
        ? { delivery: input.delivery }
        : {}),
      clientProto: 3,
    })
    return { ok: true }
  }

  async stopTask(chatId: string, scope: HostAgentScope): Promise<{ ok: boolean }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, chatId)
    if (meta === null || !matchesScope(meta, scope)) {
      throw new Error(`任务不存在或越界：${chatId}`)
    }
    await chat.dispatch('chat.interrupt', { chatId })
    return { ok: true }
  }

  async archiveTask(
    chatId: string,
    scope: HostAgentScope,
    force: boolean,
    origin: 'user' | 'event' = 'user',
  ): Promise<{ ok: boolean; reason?: string }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, chatId)
    if (meta === null || !matchesScope(meta, scope)) {
      throw new Error(`任务不存在或越界：${chatId}`)
    }
    if (meta.kind === 'task') {
      const res = (await chat.dispatch('task.archive', {
        chatId,
        force,
        clientProto: 3,
      })) as TaskArchiveResponse | undefined
      if (res !== undefined && res.archived === false) {
        return {
          ok: false,
          reason: res.blocked?.reason ?? '归档门禁拦截（尚未合并）',
        }
      }
      this.lastRemoteSignature.delete(chatId)
      this.clearDecisionPending(chatId)
      return { ok: true }
    }
    if (origin === 'event' || !force) {
      return {
        ok: false,
        reason: '非隔离 Task 普通会话不允许自动回收，请由用户显式确认或强制归档',
      }
    }
    await chat.dispatch('chat.close', { chatId }).catch(() => undefined)
    await chat.dispatch('chat.archive', { chatId, archived: true, clientProto: 3 })
    this.lastRemoteSignature.delete(chatId)
    this.clearDecisionPending(chatId)
    return { ok: true }
  }

  async answerDecision(input: {
    chatId: string
    scope: HostAgentScope
    kind: 'question' | 'approval'
    requestId: string
    decision?: string
    answers?: Record<string, string | string[]>
    note?: string
  }): Promise<{ ok: boolean }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, input.chatId)
    if (meta === null || !matchesScope(meta, input.scope)) {
      throw new Error(`任务不存在或越界：${input.chatId}`)
    }
    if (input.kind === 'approval') {
      await chat.dispatch('chat.approve', {
        chatId: input.chatId,
        requestId: input.requestId,
        decision: normalizeApprovalDecision(input.decision),
        ...(input.note !== undefined ? { message: input.note } : {}),
        clientProto: 3,
      })
      this.clearDecisionPending(input.chatId, input.requestId)
      return { ok: true }
    }
    const formattedAnswers: Record<string, string[]> = {}
    if (
      input.answers === undefined ||
      input.answers === null ||
      typeof input.answers !== 'object' ||
      Array.isArray(input.answers)
    ) {
      throw new Error('回答问题时 answers 必须为非空对象')
    }
    const entries = Object.entries(input.answers)
    if (entries.length === 0) {
      throw new Error('回答问题时 answers 不能为空对象')
    }
    for (const [key, value] of entries) {
      if (typeof value === 'string') {
        formattedAnswers[key] = [value]
      } else if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every(item => typeof item === 'string')
      ) {
        formattedAnswers[key] = value
      } else {
        throw new Error(`问题答案 "${key}" 必须为字符串或非空字符串数组`)
      }
    }
    await chat.dispatch('chat.answer', {
      chatId: input.chatId,
      requestId: input.requestId,
      answers: formattedAnswers,
      clientProto: 3,
    })
    this.clearDecisionPending(input.chatId, input.requestId)
    return { ok: true }
  }

  /** 将 ChatManager 的实时流事件翻译为高信号 HostControlEvent（跳过历史回放帧）。 */
  async translateChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<HostControlEvent | null> {
    // 严格忽略客户端订阅历史回放帧与内部 Cron 只读调研会话，防止洪泛唤醒 LLM
    if (body.subscriptionId !== undefined) return null
    if (this.deps.isIgnoredChat?.(body.chatId) === true) return null

    const ev = body.event
    if (ev.type === 'question_res' || ev.type === 'approval_res') {
      this.clearDecisionPending(body.chatId, ev.requestId)
      return null
    }
    if (
      ev.type !== 'turn_state' &&
      ev.type !== 'error' &&
      ev.type !== 'question_req' &&
      ev.type !== 'approval_req'
    ) {
      return null
    }
    if (ev.type === 'turn_state' && ev.state !== 'idle' && ev.state !== 'interrupted') {
      return null
    }
    const meta = await readChatMeta(this.deps.brokerRoot, body.chatId).catch(() => null)
    if (meta === null || meta.archived === true) return null
    const scope: HostAgentScope = { kind: 'project', projectPath: taskProjectOf(meta) }
    const title = meta.title ?? meta.chatId
    const at = this.now().toISOString()

    if (ev.type === 'question_req') {
      this.markDecisionPending(body.chatId, ev.requestId)
      const qText = ev.questions[0]?.question ?? '子任务提出了一个问题'
      const multiSuffix = ev.questions.length > 1 ? `（共 ${ev.questions.length} 题）` : ''
      return {
        scope,
        source: 'task.decision_needed',
        summary: `任务「${title}」(${meta.chatId}) 需要你决策${multiSuffix}：${qText.slice(0, 240)}`,
        dedupeKey: `q:${meta.chatId}:${ev.requestId}`,
        at,
      }
    }
    if (ev.type === 'approval_req') {
      this.markDecisionPending(body.chatId, ev.requestId)
      return {
        scope,
        source: 'task.decision_needed',
        summary: `任务「${title}」(${meta.chatId}) 等待审批：${ev.tool} ${ev.summary ?? ''}`.slice(0, 300),
        dedupeKey: `ap:${meta.chatId}:${ev.requestId}`,
        at,
      }
    }
    if (ev.type === 'error') {
      return {
        scope,
        source: 'task.error',
        summary: `任务「${title}」(${meta.chatId}) 发生错误：${ev.message.slice(0, 240)}`,
        dedupeKey: `err:${meta.chatId}:${body.seq}`,
        at,
      }
    }
    if (ev.state === 'idle') {
      if (this.activeDecisionRequests.has(body.chatId)) return null
      const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
      if (loaded !== null && (loaded.state.questions.size > 0 || loaded.state.pending.size > 0)) {
        return null
      }
    }
    const stateDesc =
      ev.state === 'idle'
        ? ev.reason === undefined
          ? '已完成本轮执行'
          : `已进入空闲（${ev.reason}）`
        : `已中断（${ev.reason ?? 'interrupted'}）`
    return {
      scope,
      source: 'task.completed',
      summary: `任务「${title}」(${meta.chatId}) ${stateDesc}`,
      dedupeKey: `end:${meta.chatId}:${body.seq}`,
      at,
    }
  }

  /** 将远端 PR/CI/Autopilot 状态变化翻译为高信号事件（带状态指纹去重）。 */
  async translateRemoteStatus(
    chatId: string,
    status: TaskRemoteStatus,
  ): Promise<HostControlEvent | null> {
    if (this.deps.isIgnoredChat?.(chatId) === true) return null
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || meta.archived === true) {
      this.lastRemoteSignature.delete(chatId)
      return null
    }
    const prState = status.pr?.state ?? 'none'
    const ciState = status.ci?.state ?? 'none'
    const deliveryPhase = status.delivery?.phase ?? 'none'
    const signature = `${prState}|${ciState}|${deliveryPhase}`
    if (this.lastRemoteSignature.get(chatId) === signature) return null
    this.lastRemoteSignature.delete(chatId)
    this.lastRemoteSignature.set(chatId, signature)
    if (this.lastRemoteSignature.size > MAX_REMOTE_SIGNATURE_ENTRIES) {
      const oldestKey = this.lastRemoteSignature.keys().next().value
      if (oldestKey !== undefined) this.lastRemoteSignature.delete(oldestKey)
    }

    const scope: HostAgentScope = { kind: 'project', projectPath: taskProjectOf(meta) }
    const title = meta.title ?? meta.chatId
    const at = this.now().toISOString()

    if (prState === 'merged') {
      return {
        scope,
        source: 'task.pr_merged',
        summary: `任务「${title}」(${chatId}) PR#${status.pr?.number ?? '?'} 已合并，可按规则安全归档回收 Worktree`,
        dedupeKey: `merged:${chatId}`,
        at,
      }
    }
    if (deliveryPhase === 'paused') {
      const reason = status.delivery?.pausedReason ?? '需要人工介入'
      return {
        scope,
        source: 'task.delivery_paused',
        summary: `任务「${title}」(${chatId}) 自动交付已暂停：${reason}`,
        dedupeKey: `paused:${chatId}:${reason}`,
        at,
      }
    }
    if (ciState === 'failed') {
      return {
        scope,
        source: 'task.ci_failed',
        summary: `任务「${title}」(${chatId}) PR#${status.pr?.number ?? '?'} CI 检查失败`,
        dedupeKey: `ci_fail:${chatId}:${status.headSha ?? status.syncedAt}`,
        at,
      }
    }
    return null
  }
}
