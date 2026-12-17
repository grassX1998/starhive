import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  hasInplaceBranchDrift,
  type ChatMessage,
  type InplaceBranchHealth,
  type TaskDeliveryMode,
  type TaskIntent,
  type TaskPromoteTargetMode,
  type TaskWorkspaceMode,
} from '@starhive/protocol'

import { chatPaths, type ChatMeta } from '../log.js'

export const MAX_HANDOFF_PLAN_CHARS = 6_000
export const MAX_HANDOFF_SUMMARY_CHARS = 4_000
const MAX_HANDOFF_RECENT_TURNS = 3

async function readTextExcerpt(filePath: string, maxChars: number): Promise<string | null> {
  try {
    const raw = (await readFile(filePath, 'utf8')).trim()
    if (raw.length === 0) return null
    if (raw.length <= maxChars) return raw
    return `${raw.slice(0, maxChars)}\n...（内容已截断，完整正文请直接读取 ${filePath}）`
  } catch {
    return null
  }
}

function describeDeliveryModeForHandoff(
  deliveryMode: TaskDeliveryMode,
  effectiveDeliveryMode: 'autopilot' | 'prompt' | 'manual' | 'none',
  targetMode: TaskPromoteTargetMode,
): string {
  if (deliveryMode === 'pr') {
    switch (effectiveDeliveryMode) {
      case 'autopilot':
        return 'PR 自动托管交付（autopilot：完成开发与本地验证后可直接 commit、starhive-task push 与 starhive-task pr create）'
      case 'prompt':
        return 'PR 确认交付（prompt：完成开发与本地验证后请先使用原生问题卡向用户确认交付方式，再 push 与创建 PR）'
      case 'manual':
        return 'PR 手动交付（manual：完成本地开发、提交与验证后汇报结果，不主动 push 或创建 PR）'
      case 'none':
        return '无远端 PR 交付（none）'
    }
  }
  if (deliveryMode === 'local-merge') {
    return '纯本地 Git Worktree 交付（local-merge：完成开发与本地验证后直接汇报，由用户决定是否合并回基准分支）'
  }
  if (deliveryMode === 'inplace-direct' || targetMode === 'inplace-write') {
    return '原地可写交付（inplace-direct：已升级独占写锁并采集非 Git 基线快照，完成开发与验证后汇报，支持审阅 Diff 或按快照回滚）'
  }
  return '副本隔离交付（apply-copy：完成开发与验证后汇报，由用户或受控策略决定是否回写主目录）'
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars <= 4) return text.slice(0, maxChars)
  return `${text.slice(0, maxChars - 4)}\n...`
}

/**
 * 提取晋升前最近 2–3 轮关键对话（用户拍板指令 + assistant 核心结论），按总预算裁剪：
 * - 从消息末尾向前按轮次（user + assistant）最多收集 3 轮；
 * - 总长度超过 `maxChars` 时优先保障最后一轮（尤其是最后一条 assistant 结论），其余轮次均分剩余预算。
 */
export function buildRecentConversationSummary(
  messages: readonly ChatMessage[] | undefined,
  maxChars = MAX_HANDOFF_SUMMARY_CHARS,
): string | null {
  if (messages === undefined || messages.length === 0) return null
  const nonEmpty = messages
    .map(m => ({ role: m.role, text: m.text.trim() }))
    .filter(m => m.text.length > 0)
  if (nonEmpty.length === 0) return null

  const selected: Array<{ role: 'user' | 'assistant'; text: string }> = []
  let turnCount = 0
  let seenAssistantInTurn = false
  for (let idx = nonEmpty.length - 1; idx >= 0; idx -= 1) {
    const item = nonEmpty[idx]!
    if (item.role === 'assistant') {
      if (selected.length === 0 || !seenAssistantInTurn) {
        selected.unshift(item)
        seenAssistantInTurn = true
      } else {
        turnCount += 1
        if (turnCount >= MAX_HANDOFF_RECENT_TURNS) break
        selected.unshift(item)
        seenAssistantInTurn = true
      }
    } else {
      selected.unshift(item)
      turnCount += 1
      seenAssistantInTurn = false
      if (turnCount >= MAX_HANDOFF_RECENT_TURNS) break
    }
  }

  if (selected.length === 0) return null

  const formatEntry = (entry: { role: 'user' | 'assistant'; text: string }, body: string): string =>
    `${entry.role === 'user' ? '【用户】' : '【助手】'}\n${body}`

  const fullText = selected.map(item => formatEntry(item, item.text)).join('\n\n')
  if (fullText.length <= maxChars) return fullText

  const overhead = selected.reduce(
    (sum, item, idx) => sum + (item.role === 'user' ? 5 : 5) + (idx > 0 ? 2 : 0),
    0,
  )
  const contentBudget = Math.max(200, maxChars - overhead)

  // 找出最后一条 assistant（若无则取最后一条消息），赋予至少 55% 预算确保核心结论完整
  let primaryIdx = selected.length - 1
  for (let idx = selected.length - 1; idx >= 0; idx -= 1) {
    if (selected[idx]?.role === 'assistant') {
      primaryIdx = idx
      break
    }
  }

  const othersCount = selected.length - 1
  const primaryMin = othersCount === 0 ? contentBudget : Math.floor(contentBudget * 0.55)
  const primaryRawLen = selected[primaryIdx]!.text.length
  const primaryAlloc =
    othersCount === 0
      ? contentBudget
      : Math.min(primaryRawLen, Math.max(primaryMin, contentBudget - othersCount * 240))
  const remaining = Math.max(0, contentBudget - primaryAlloc)
  const otherRawTotal = selected.reduce(
    (sum, item, idx) => (idx === primaryIdx ? sum : sum + item.text.length),
    0,
  )

  const parts = selected.map((item, idx) => {
    if (idx === primaryIdx) {
      return formatEntry(item, truncateText(item.text, primaryAlloc))
    }
    const share =
      otherRawTotal <= remaining
        ? item.text.length
        : Math.max(80, Math.floor((remaining * item.text.length) / Math.max(1, otherRawTotal)))
    return formatEntry(item, truncateText(item.text, share))
  })

  return parts.join('\n\n')
}

function buildBranchDriftWarning(
  health: InplaceBranchHealth | undefined,
  baseBranch: string | undefined,
): string | null {
  if (!hasInplaceBranchDrift(health) || health === undefined) return null
  const location =
    health.isDetached === true ? 'detached HEAD' : `分支 \`${health.currentBranch ?? 'HEAD'}\``
  const reasons: string[] = []
  if (health.isDetached === true) {
    if (health.defaultBranch !== undefined) {
      reasons.push(`偏离默认分支 \`${health.defaultBranch}\``)
    }
  } else if (
    health.currentBranch !== undefined &&
    health.defaultBranch !== undefined &&
    health.currentBranch !== health.defaultBranch
  ) {
    reasons.push(`偏离默认分支 \`${health.defaultBranch}\``)
  }
  if ((health.behindDefaultBranch ?? 0) > 0) {
    reasons.push(`落后默认分支 ${health.behindDefaultBranch} commits`)
  }
  const reasonText = reasons.length > 0 ? `（${reasons.join(' / ')}）` : ''
  const targetBase = baseBranch ?? health.defaultBranch ?? '默认分支'
  return `⚠️ 分支基准警示：晋升前主目录处于 ${location}${reasonText}，新 Worktree 已基于最新默认分支（${targetBase}）创建；旧会话中引用的行号或代码片段可能与最新代码存在差异，所有代码修改前须以当前 Worktree 实际代码为准。`
}

export interface BuildHandoffPromptArgs {
  root: string
  meta: ChatMeta
  previousIntent: TaskIntent
  fromMode?: TaskWorkspaceMode
  isDetachedReadonly?: boolean
  nextCwd: string
  targetMode: TaskPromoteTargetMode
  branch?: string
  baseBranch?: string
  deliveryMode: TaskDeliveryMode
  effectiveDeliveryMode: 'autopilot' | 'prompt' | 'manual' | 'none'
  carriedUncommitted: boolean
  handoffNotes?: string
  messages?: readonly ChatMessage[]
  prePromoteBranchHealth?: InplaceBranchHealth
  userMessage?: string
}

export async function buildHandoffPrompt(args: BuildHandoffPromptArgs): Promise<string> {
  const {
    root,
    meta,
    previousIntent,
    fromMode,
    isDetachedReadonly,
    nextCwd,
    targetMode,
    branch,
    baseBranch,
    deliveryMode,
    effectiveDeliveryMode,
    carriedUncommitted,
    handoffNotes,
    messages,
    prePromoteBranchHealth,
    userMessage,
  } = args

  const paths = chatPaths(root, meta.chatId)
  const planPath = join(paths.planDir, 'plan.md')
  let planExcerpt = await readTextExcerpt(planPath, MAX_HANDOFF_PLAN_CHARS)
  let primaryPlanPath: string | undefined = planExcerpt !== null ? planPath : undefined

  const nativePlanFiles = meta.planFiles ?? []
  if (planExcerpt === null) {
    for (let idx = nativePlanFiles.length - 1; idx >= 0; idx -= 1) {
      const candidate = nativePlanFiles[idx]
      if (candidate === undefined) continue
      const excerpt = await readTextExcerpt(candidate, MAX_HANDOFF_PLAN_CHARS)
      if (excerpt !== null) {
        planExcerpt = excerpt
        primaryPlanPath = candidate
        break
      }
    }
  }

  const fromLabel = isDetachedReadonly === true ? 'worktree (readonly)' : (fromMode ?? 'inplace')
  const lines: string[] = [
    `[Starhive 工作区已晋升：${fromLabel} → ${targetMode}，意图 ${previousIntent} → execute]`,
  ]

  const trimmedHandoffNotes = handoffNotes?.trim() ?? ''
  if (trimmedHandoffNotes.length > 0) {
    lines.push('', '### 已拍板方案与约束', trimmedHandoffNotes)
  }

  if (targetMode === 'worktree') {
    const branchWarn = buildBranchDriftWarning(
      prePromoteBranchHealth ?? meta.workspace?.inplaceBranchHealth,
      baseBranch,
    )
    if (branchWarn !== null) {
      lines.push('', branchWarn)
    }
  }

  lines.push(
    '',
    targetMode === 'inplace-write'
      ? '当前会话已在主目录原地升级为可写模式并承接此前的方案设计上下文（底层会话已刷新以解除只读限制）：'
      : '当前会话已在新隔离工作区重启并承接此前的方案设计上下文（底层会话已刷新以加载新工作目录与交付工具链）：',
    `- ${targetMode === 'inplace-write' ? '工作目录' : '新工作目录'}（cwd）：${nextCwd}`,
  )
  if (branch !== undefined) lines.push(`- 隔离分支：${branch}`)
  if (baseBranch !== undefined) lines.push(`- 基准分支：${baseBranch}`)
  lines.push(
    `- 交付模式：${describeDeliveryModeForHandoff(deliveryMode, effectiveDeliveryMode, targetMode)}`,
  )
  if (carriedUncommitted) {
    lines.push('- 未提交改动迁移：已通过 patch 将主目录未提交改动完整迁移至当前新 Worktree（主目录已恢复干净 HEAD）。')
  }
  if (primaryPlanPath !== undefined) {
    lines.push(`- 方案文档路径：${primaryPlanPath}`)
  }
  if (nativePlanFiles.length > 0) {
    const extraPaths = nativePlanFiles.filter(p => p !== primaryPlanPath)
    if (extraPaths.length > 0) {
      lines.push(`- 其他关联计划/Artifact 路径：${extraPaths.join(', ')}`)
    }
  }
  lines.push(
    `- 旧会话完整记录回溯（只读按需查阅）：事件日志 \`${paths.eventsPath}\`，共享计划目录 \`${paths.planDir}\``,
  )

  if (planExcerpt !== null) {
    lines.push('', '### 承接方案摘要', planExcerpt)
  } else {
    const conversationSummary = buildRecentConversationSummary(messages, MAX_HANDOFF_SUMMARY_CHARS)
    if (conversationSummary !== null) {
      lines.push('', '### 晋升前最近对话与结论摘要', conversationSummary)
    }
  }

  const trimmedUser = userMessage?.trim() ?? ''
  if (trimmedUser.length > 0) {
    lines.push('', '### 用户补充指令', trimmedUser)
  } else {
    lines.push(
      '',
      targetMode === 'inplace-write'
        ? '请基于上述已确认方案在当前主目录可写工作区中直接开始实施，完成后执行本地验证并汇报结果。'
        : '请基于上述已确认方案在当前隔离工作区中直接开始实施，完成后执行本地验证并按交付策略收口。',
    )
  }

  return lines.join('\n')
}
