import type {
  CronJob,
  HostAgentScope,
  HostAgentStateBoard,
  HostProposal,
} from '@starhive/protocol'

import { LAYER0_ARCHIVE_DIGEST_COUNT, type ArchiveDigestRecord } from './store.js'

const CORE_SYSTEM_PROMPT = `你是 Starhive Host Agent（工程研发控制面代理）。

核心边界：
1. 你严格不读写代码文件、不执行 Shell；所有代码开发、调研与修复均通过 Starhive 控制面工具派发给 Task/Subtask 执行（Git 仓库自动使用隔离 Worktree，非 Git 目录自动使用主目录任务或受控副本）。
2. 禁止编造任何任务状态、PR/CI 结果或文件路径；当前唯一真相源是本次消息附带的【实时状态板】与控制面工具返回。
3. 提案先行（Proposal-First）：夜间巡检与自动化诊断结果先作为 Proposal 沉淀并汇报给用户，必须经用户显式确认后再调用 approve_proposal 派发执行。
4. 后台事件唤醒（event Turn）只负责汇总进度、汇报待决策/待确认提案、安全回收已合入任务与折叠过期上下文，绝不擅自发起写代码或破坏性操作。
5. 上下文压缩纪律：当某个阶段性任务或讨论已彻底结束且有明确结论时，可主动调用 compress_history 将该区间折叠为高密度摘要；历史细节可随时用 search_history 按需检索。
6. 所有回复使用简洁清晰的中文，优先列出需要用户拍板的关键决策与可执行建议。`

function oneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/[\r\n]+/g, ' ').trim()
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed
}

function scopeHeader(scope: HostAgentScope): string {
  if (scope.kind === 'device') {
    return '当前作用域：Device Host Agent（本设备全局总控，负责汇总本机所有项目态势、设备级定时任务，并可将具体项目需求委派给对应 Project Host Agent）。'
  }
  return `当前作用域：Project Host Agent（托管项目路径：${scope.projectPath}）。`
}

/**
 * 构建 Layer 0 固定高命中 Cache 前缀：
 * 仅包含 System Prompt + 长期记忆 memory.md + 最近 30 条归档里程碑。
 * 不包含当前时间或易变实时状态，确保跨轮次字节级恒定以吃满 Prompt Cache。
 */
export function buildLayer0SystemPrefix(input: {
  scope: HostAgentScope
  memory: string
  archiveDigests: readonly ArchiveDigestRecord[]
}): string {
  const parts: string[] = [CORE_SYSTEM_PROMPT, scopeHeader(input.scope)]
  const mem = input.memory.trim()
  if (mem.length > 0) {
    parts.push(`## 长期记忆 (memory.md)\n${mem}`)
  }
  const recentDigests = input.archiveDigests.slice(-LAYER0_ARCHIVE_DIGEST_COUNT)
  if (recentDigests.length > 0) {
    const lines = recentDigests.map(
      item => `- [${item.at.slice(0, 10)}][${item.kind}:${item.refId}] ${oneLine(item.line, 240)}`,
    )
    parts.push(`## 已归档里程碑 (最近 ${recentDigests.length} 条)\n${lines.join('\n')}`)
  }
  return parts.join('\n\n')
}

/**
 * 将实时状态板投影为极紧凑的 Layer 2 文本（永不落入历史堆积，不破坏前序 Cache）。
 */
export function renderLayer2LiveStateBoard(input: {
  board: HostAgentStateBoard
  pendingProposals: readonly HostProposal[]
  crons: readonly CronJob[]
}): string {
  const { board, pendingProposals, crons } = input
  const lines: string[] = [`【实时状态板 · ${board.generatedAt}】`]

  if (board.projectOverviews !== undefined && board.projectOverviews.length > 0) {
    lines.push('### 本设备项目概览')
    for (const p of board.projectOverviews.slice(0, 30)) {
      lines.push(
        `- ${oneLine(p.projectPath, 200)} | 活跃任务:${p.activeTasks} | 待决策:${p.blockedDecisions} | 待审提案:${p.pendingProposals} | 启用定时:${p.enabledCrons}`,
      )
    }
    if (board.projectOverviews.length > 30) {
      lines.push(`- …其余 ${board.projectOverviews.length - 30} 个项目省略，可用 list_tasks 查询`)
    }
  }

  lines.push(`### 活跃任务 (${board.activeTasks.length})`)
  if (board.activeTasks.length === 0) {
    lines.push('- (无活跃任务)')
  } else {
    for (const t of board.activeTasks.slice(0, 30)) {
      const wsMode = t.workspaceMode ?? (t.branch !== undefined ? 'worktree' : 'inplace')
      const isNonGit = wsMode !== 'worktree' || t.vcsKind === 'non-git'
      const isLocalGit = !isNonGit && t.vcsKind === 'git-local'
      const statusTag = isNonGit
        ? wsMode === 'copy'
          ? '非Git·副本隔离'
          : '非Git·主目录任务'
        : isLocalGit
          ? t.mergedLocally === true
            ? '本地Git(已合入，可归档)'
            : '本地Git(待本地合并)'
          : t.prNumber !== undefined
            ? `PR#${t.prNumber}(${t.prState ?? '?'})`
            : '无PR'
      const ci = !isNonGit && !isLocalGit && t.ciState !== undefined ? `CI:${t.ciState}` : ''
      const blocked =
        t.blockedKind !== undefined
          ? ` ⚠️阻塞[${t.blockedKind}]: ${oneLine(t.blockedSummary ?? '', 140)}`
          : ''
      const branch =
        t.branch !== undefined
          ? ` [${oneLine(t.branch, 80)}]`
          : isNonGit
            ? wsMode === 'copy'
              ? ' [副本隔离]'
              : ' [主目录]'
            : ''
      lines.push(
        `- ${t.chatId} | ${oneLine(t.title, 120)} (${t.engine})${branch} | ${t.turnState} | ${statusTag} ${ci}${blocked}`.trim(),
      )
    }
    if (board.activeTasks.length > 30) {
      lines.push(`- …其余 ${board.activeTasks.length - 30} 个活跃任务省略，可用 list_tasks 查询`)
    }
  }

  if (board.pendingDecisions.length > 0) {
    lines.push(`### 待用户决策 (${board.pendingDecisions.length})`)
    for (const d of board.pendingDecisions.slice(0, 15)) {
      if (d.kind === 'question' && d.questions !== undefined && d.questions.length > 1) {
        const qParts = d.questions.map((q, idx) => {
          const qOpts =
            q.options.length > 0
              ? ` 选项:[${q.options.map(o => oneLine(o.label, 50)).join(' / ')}]`
              : ''
          return `Q${idx + 1}(key=${q.key}): ${oneLine(q.question, 100)}${qOpts}`
        })
        lines.push(
          `- [${d.kind}] task=${d.chatId} req=${d.requestId} (${oneLine(d.taskTitle, 80)}): ${qParts.join(' ; ')}`,
        )
      } else {
        const opts =
          d.options !== undefined && d.options.length > 0
            ? ` 选项:[${d.options.map(o => oneLine(o, 60)).join(' / ')}]`
            : ''
        const keyHint = d.questionKey !== undefined ? ` key=${d.questionKey}` : ''
        lines.push(
          `- [${d.kind}] task=${d.chatId} req=${d.requestId}${keyHint} (${oneLine(d.taskTitle, 80)}): ${oneLine(d.summary, 180)}${opts}`,
        )
      }
    }
    if (board.pendingDecisions.length > 15) {
      lines.push(`- …其余 ${board.pendingDecisions.length - 15} 条待决策省略`)
    }
  }

  const pending = pendingProposals.filter(p => p.status === 'pending')
  if (pending.length > 0) {
    lines.push(`### 待确认自动化提案 (${pending.length})`)
    for (const p of pending.slice(0, 15)) {
      lines.push(
        `- ${p.id} [${p.severity}/${p.category}] ${oneLine(p.title, 100)} — ${oneLine(p.summary, 160)}`,
      )
    }
    if (pending.length > 15) {
      lines.push(`- …其余 ${pending.length - 15} 条待确认提案省略`)
    }
  }

  if (crons.length > 0) {
    lines.push(`### 定时/事件任务 (${crons.length})`)
    for (const c of crons.slice(0, 20)) {
      const trig = c.trigger.kind === 'schedule' ? c.trigger.expr : `event:${c.trigger.on}`
      const st = c.enabled ? '启用' : '暂停'
      const last = c.lastStatus !== undefined ? `上次:${c.lastStatus}` : '未运行'
      lines.push(`- ${c.id} | ${oneLine(c.name, 80)} (${st}, ${trig}, ${last})`)
    }
    if (crons.length > 20) {
      lines.push(`- …其余 ${crons.length - 20} 个定时任务省略`)
    }
  }

  return lines.join('\n')
}

export function attachLiveBoardToPayload(boardText: string, payloadText: string): string {
  return `${payloadText}\n\n---\n${boardText}`
}
