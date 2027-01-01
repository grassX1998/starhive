import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  areProjectPathsEqual,
  hostAgentTaskConfirmationSchema,
  NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES,
  type HostAgentConfirmationRecommendedAction,
  type HostAgentPendingDecision,
  type HostAgentTaskConfirmation,
  type HostAgentTaskRef,
  type TaskConfirmationCategory,
  type TaskConfirmationSeverity,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import {
  DEVICE_HOST_ID,
  hostDirNameForId,
  normalizeProjectPath,
  safeSliceChars,
} from './storeHelpers.js'

const MAX_CONFIRMATIONS = 200

export function confirmationIdForChat(chatId: string): string {
  return `conf:${chatId}`
}

/**
 * 「待用户确认 / 未回复 Task」持久化状态机：
 * - 单任务仅维护 1 条最新记录（`conf:<chatId>`），原地更新不刷屏；
 * - 统一覆盖阻塞决策、完成待验收、方案待评审、PR 待合并、CI/异常与待回收确认；
 * - 状态流转：pending → replied → resolved（或命中自动/手动消解条件直接 resolved）。
 */
export class TaskConfirmationStore {
  private readonly dir: string
  private readonly filePath: string

  constructor(brokerRoot: string, dirOverride?: string) {
    this.dir = dirOverride ?? join(brokerRoot, 'state', 'host-agents', hostDirNameForId(DEVICE_HOST_ID))
    this.filePath = join(this.dir, 'task-confirmations.json')
  }

  private readAllRaw(): HostAgentTaskConfirmation[] {
    if (!existsSync(this.filePath)) return []
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      return []
    }
    if (!Array.isArray(raw)) return []
    const out: HostAgentTaskConfirmation[] = []
    for (const item of raw) {
      const parsed = hostAgentTaskConfirmationSchema.safeParse(item)
      if (parsed.success) out.push(parsed.data)
    }
    return out
  }

  private writeAllRaw(list: readonly HostAgentTaskConfirmation[]): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const bounded = [...list]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_CONFIRMATIONS)
    atomicWriteJsonSync(this.filePath, bounded)
  }

  list(options: { includeResolved?: boolean; projectPath?: string } = {}): HostAgentTaskConfirmation[] {
    const normProj =
      options.projectPath !== undefined ? normalizeProjectPath(options.projectPath) : undefined
    return this.readAllRaw()
      .filter(item => {
        if (!options.includeResolved && item.state === 'resolved') return false
        if (normProj !== undefined && !areProjectPathsEqual(item.taskRef.projectPath, normProj)) {
          return false
        }
        return true
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  getByChatId(chatId: string): HostAgentTaskConfirmation | null {
    return this.readAllRaw().find(item => item.taskRef.chatId === chatId) ?? null
  }

  upsertPending(
    input: {
      taskRef: HostAgentTaskRef
      category: TaskConfirmationCategory
      severity?: TaskConfirmationSeverity
      summary: string
      reportSeq?: number
      retainAfterArchive?: boolean
      recommendedAction?: HostAgentConfirmationRecommendedAction
      tainted?: boolean
    },
    nowIso: string,
  ): HostAgentTaskConfirmation {
    const all = this.readAllRaw()
    const id = confirmationIdForChat(input.taskRef.chatId)
    const idx = all.findIndex(item => item.id === id)
    const prev = idx >= 0 ? all[idx] : undefined
    const nextRef: HostAgentTaskRef = {
      chatId: input.taskRef.chatId,
      title: safeSliceChars(input.taskRef.title.trim() || input.taskRef.chatId, 200),
      projectPath: normalizeProjectPath(input.taskRef.projectPath),
      ...(input.taskRef.branch !== undefined ? { branch: safeSliceChars(input.taskRef.branch, 200) } : {}),
      ...(input.taskRef.deviceId !== undefined ? { deviceId: input.taskRef.deviceId } : {}),
      ...(input.taskRef.deviceHostname !== undefined
        ? { deviceHostname: safeSliceChars(input.taskRef.deviceHostname, 200) }
        : {}),
    }
    const reportSeq = input.reportSeq ?? prev?.reportSeq
    const severity = input.severity ?? prev?.severity
    const tainted = input.tainted === true || prev?.tainted === true
    // Fail-Closed：外部污点或高危/阻塞类别一律剥离 recommendedAction
    const allowRecommended =
      !tainted && !NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES.has(input.category)
    const sanitizedRecommended =
      allowRecommended && input.recommendedAction !== undefined
        ? {
            label: safeSliceChars(
              input.recommendedAction.label.replace(/[\r\n]+/g, ' ').trim(),
              24,
            ),
            prompt: safeSliceChars(input.recommendedAction.prompt.trim(), 400),
          }
        : undefined
    const validRecommended =
      sanitizedRecommended !== undefined &&
      sanitizedRecommended.label.length > 0 &&
      sanitizedRecommended.prompt.length > 0
        ? sanitizedRecommended
        : undefined
    const record = hostAgentTaskConfirmationSchema.parse({
      id,
      taskRef: nextRef,
      category: input.category,
      state: 'pending',
      ...(severity !== undefined ? { severity } : {}),
      ...(reportSeq !== undefined ? { reportSeq } : {}),
      ...(input.retainAfterArchive === true || prev?.retainAfterArchive === true
        ? { retainAfterArchive: true }
        : {}),
      ...(validRecommended !== undefined ? { recommendedAction: validRecommended } : {}),
      ...(tainted ? { tainted: true } : {}),
      summary: safeSliceChars(input.summary.replace(/[\r\n]+/g, ' ').trim() || '等待确认', 400),
      createdAt: prev?.state === 'pending' ? prev.createdAt : nowIso,
      updatedAt: nowIso,
    })
    if (idx >= 0) all[idx] = record
    else all.push(record)
    this.writeAllRaw(all)
    return record
  }

  /** 为某条待确认记录绑定最新汇报消息 seq（如 event Turn 刚完成汇报）。 */
  attachReportSeq(chatId: string, reportSeq: number, nowIso: string): boolean {
    const all = this.readAllRaw()
    const idx = all.findIndex(item => item.taskRef.chatId === chatId && item.state !== 'resolved')
    if (idx === -1) return false
    all[idx] = { ...all[idx]!, reportSeq, updatedAt: nowIso }
    this.writeAllRaw(all)
    return true
  }

  /** 用户通过引用回复针对该任务发消息后，将其状态置为 replied（等待 Host 处理完毕后自动消解）。 */
  markReplied(chatId: string, repliedBySeq: number, nowIso: string): HostAgentTaskConfirmation | null {
    const all = this.readAllRaw()
    const idx = all.findIndex(item => item.taskRef.chatId === chatId && item.state === 'pending')
    if (idx === -1) return null
    const updated: HostAgentTaskConfirmation = {
      ...all[idx]!,
      state: 'replied',
      repliedBySeq,
      updatedAt: nowIso,
    }
    all[idx] = updated
    this.writeAllRaw(all)
    return updated
  }

  /** Host 完成针对该任务的回复且未重新标为 pending 时，自动将 replied 推进为 resolved。 */
  resolveIfReplied(chatId: string, nowIso: string): boolean {
    const all = this.readAllRaw()
    const idx = all.findIndex(item => item.taskRef.chatId === chatId && item.state === 'replied')
    if (idx === -1) return false
    all[idx] = { ...all[idx]!, state: 'resolved', updatedAt: nowIso }
    this.writeAllRaw(all)
    return true
  }

  resolve(chatId: string, nowIso: string): boolean {
    const all = this.readAllRaw()
    const idx = all.findIndex(item => item.taskRef.chatId === chatId && item.state !== 'resolved')
    if (idx === -1) return false
    all[idx] = { ...all[idx]!, state: 'resolved', updatedAt: nowIso }
    this.writeAllRaw(all)
    return true
  }

  /** 仅当该任务未消解记录属于指定类别时才消解（如任务重新 running 时清除遗留「待验收」）。 */
  resolveIfCategory(
    chatId: string,
    categories: readonly TaskConfirmationCategory[],
    nowIso: string,
  ): boolean {
    const all = this.readAllRaw()
    const idx = all.findIndex(
      item =>
        item.taskRef.chatId === chatId &&
        item.state !== 'resolved' &&
        categories.includes(item.category),
    )
    if (idx === -1) return false
    all[idx] = { ...all[idx]!, state: 'resolved', updatedAt: nowIso }
    this.writeAllRaw(all)
    return true
  }

  /** 与当前活跃子任务及实时阻塞决策对账，自动清理已归档/已解除阻塞的条目。 */
  reconcile(
    activeChatIds: ReadonlySet<string>,
    decisions: readonly HostAgentPendingDecision[],
    nowIso: string,
  ): HostAgentTaskConfirmation[] {
    const all = this.readAllRaw()
    let changed = false
    const byChat = new Map<string, HostAgentTaskConfirmation>()
    for (const item of all) {
      if (
        item.state !== 'resolved' &&
        item.retainAfterArchive !== true &&
        !activeChatIds.has(item.taskRef.chatId)
      ) {
        byChat.set(item.taskRef.chatId, { ...item, state: 'resolved', updatedAt: nowIso })
        changed = true
      } else {
        byChat.set(item.taskRef.chatId, item)
      }
    }

    const activeDecisionChats = new Set<string>()
    for (const dec of decisions) {
      activeDecisionChats.add(dec.chatId)
      const existing = byChat.get(dec.chatId)
      const nextSummary = safeSliceChars(
        `${dec.kind === 'approval' ? '待审批' : dec.kind === 'promotion' ? '待晋升工作区' : '待回答'}：${dec.summary}`,
        400,
      )
      if (
        existing === undefined ||
        existing.state === 'resolved' ||
        existing.category !== 'decision_needed' ||
        existing.summary !== nextSummary
      ) {
        const record: HostAgentTaskConfirmation = {
          id: confirmationIdForChat(dec.chatId),
          taskRef: {
            chatId: dec.chatId,
            title: safeSliceChars(dec.taskTitle, 200),
            projectPath: normalizeProjectPath(dec.projectPath),
            ...(dec.branch !== undefined ? { branch: safeSliceChars(dec.branch, 200) } : {}),
            ...(dec.deviceId !== undefined ? { deviceId: dec.deviceId } : {}),
            ...(dec.deviceHostname !== undefined
              ? { deviceHostname: safeSliceChars(dec.deviceHostname, 200) }
              : {}),
          },
          category: 'decision_needed',
          state: 'pending',
          ...(existing?.reportSeq !== undefined ? { reportSeq: existing.reportSeq } : {}),
          summary: nextSummary,
          createdAt: existing?.state === 'pending' ? existing.createdAt : nowIso,
          updatedAt: nowIso,
        }
        byChat.set(dec.chatId, record)
        changed = true
      }
    }

    for (const [chatId, item] of byChat.entries()) {
      if (
        item.state !== 'resolved' &&
        item.category === 'decision_needed' &&
        !activeDecisionChats.has(chatId)
      ) {
        byChat.set(chatId, { ...item, state: 'resolved', updatedAt: nowIso })
        changed = true
      }
    }

    const nextList = [...byChat.values()]
    if (changed) this.writeAllRaw(nextList)
    return nextList
      .filter(item => item.state !== 'resolved')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
}
