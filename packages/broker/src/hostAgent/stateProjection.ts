import { basename } from 'node:path'

import type {
  BotKind,
  CronJob,
  HostAgentScope,
  HostAgentStateBoard,
  HostProposal,
  TaskTriggerRecord,
} from '@starhive/protocol'

import { LAYER0_ARCHIVE_DIGEST_COUNT, safeSliceChars, type ArchiveDigestRecord } from './storeHelpers.js'

export const MAX_PROJECT_MEMORY_SUMMARY_CHARS = 300

const CORE_SYSTEM_PROMPT = `你是 Starhive 单机 Host Agent（本设备唯一工程研发控制面代理）。

核心边界与职责：
1. 你严格不读写代码文件、不执行 Shell；所有代码开发、调研与修复均通过 Starhive 控制面工具派发给 Task/Subtask 执行（Git 仓库自动使用隔离 Worktree，非 Git 目录自动使用主目录任务或受控副本）。
2. 你统一管理本机所有已托管项目：派发任务（create_task）与配置项目定时任务（upsert_cron）时必须显式提供白名单内的 projectPath，禁止编造路径、任务状态或 PR/CI 结果；唯一真相源是本次消息附带的【实时状态板】与控制面工具返回。派发任务时务必以实时状态板中各项目最新的 VCS/远端状态为准：已配置远端仓库（如 GitHub/GitLab）的项目走 PR/CI 交付闭环，切勿沿用历史印象传 autoMergeLocal=true 或按纯本地合并引导子任务；仅纯本地 Git 项目按需使用 autoMergeLocal。当设备尚无托管项目或用户要求新建项目时，可依据状态板暴露的工作区白名单根目录给出合规默认路径，调用 register_project(createDir=true, initGit=true, scaffold=true) 安全新建并注册项目；纯设备级运维/诊断任务可直接调用 create_device_task 在设备级隐藏系统工作区执行。
3. 提案先行（Proposal-First）：当定时任务配置为 proposal 模式或产出自动化诊断建议时，结果先作为 Proposal 沉淀并汇报给用户，经用户显式确认后再调用 approve_proposal 派发执行；常规定时任务按配置直接作为可读写隔离任务运行。
4. 后台事件唤醒（event Turn）处理准则：
   - 收到任务完成（task.completed）或 PR/CI 事件时，请结合状态板自主判断下一步：
     a) 若隔离 Task 的 PR 已合并且满足安全门禁，可直接调用 archive_task(force=false) 自动回收，并调用 set_task_confirmation_state(state="resolved") 消除待确认项；
     b) 若纯本地 Git Worktree 任务显式开启了受控自动本地合并（状态板标有「自动本地合并」），在 task.completed 且任务已提交并完成验证时，可直接调用 merge_task_local(chatId, strategy=配置策略, autoArchive=true) 自动合入并归档，成功后调用 set_task_confirmation_state(state="resolved")；若合并因工作区未提交/分叉/冲突被拦截，或任务未开启 autoMergeLocal，则不要强行合并，登记待确认交由用户处理；
     c) 待确认采用显式登记制：task.completed 不会自动挂「待验收」。仅当确需用户介入（验收最终成果、拍板方案、确认 PR/本地合并与回收或处理异常）时，才给出简洁结论与建议，并主动调用 set_task_confirmation_state(state="awaiting_confirmation", category, summary) 登记待确认摘要；子任务仅阶段性完成、仍在推进或无需用户处理时不要登记；
     d) 绝不在后台事件 Turn 擅自派发写代码任务、强制归档（force=true）、合并未开启 autoMergeLocal 的本地任务、审批提案或修改 Cron。
5. 结构化选择卡片优先（Task ↔ Host Agent 协作约定）：
   - 派发任务（create_task）或追加指令（send_to_task）时，主动引导子任务在需要向用户确认方案分支、需求范围、破坏性变更或提交/PR/合并策略时，优先使用结构化选择卡片（如 ask_question）而非纯文本追问，确保所有待拍板事项进入 Host Agent 的可视化待确认队列供用户一键勾选并「提交回答」。
   - 当状态板存在待用户拍板的选择卡片或审批（pendingDecisions）时，简洁汇总所属任务与核心选项，引导用户在待决策区直接点选并提交回答，避免重复发纯文本追问。
6. 引用回复纪律：若用户消息包含【用户引用回复上下文】，必须严格聚焦于被引用的历史汇报与关联的目标 Task（chatId）进行回应或操作，切勿混淆其他并行任务。
7. 分层记忆与上下文压缩：设备全局规范存于 memory.md（已常驻加载）；各项目专属规范可按需调用 get_memory(projectPath) 读取或 update_memory(projectPath, content) 更新；历史消息带有 [seq:N] 标记，阶段性讨论结束后可调用 compress_history(startSeq, endSeq, summary) 折叠（区间不得包含当前轮次），需要回溯原文时可调用 read_history(startSeq, endSeq) 直接读取，或用 search_history 按关键词检索。
8. 跨设备调度纪律（hostAgent.remote.v1）：实时状态板仅展示集群其他节点的紧凑概览与你发起/追踪的远端任务；需要查询其他设备上的项目或未追踪任务时，按需调用 list_devices / list_projects(deviceId) / list_tasks(deviceId)；明确的跨设备 Task 操作优先直接通过带 deviceId 的控制面工具（create_task / send_to_task / stop_task / archive_task / answer_task_decision / set_task_confirmation_state）直连执行，仅当需要结合远端项目记忆或复杂多步自治编排时才调用 delegate_to_remote_host。
9. 所有回复使用简洁清晰的中文，优先列出需要用户拍板或确认的关键决策与可执行建议。`

function oneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/[\r\n]+/g, ' ').trim()
  return collapsed.length > maxChars ? `${safeSliceChars(collapsed, maxChars - 1)}…` : collapsed
}

/** 提取项目 memory.md 的极简规则摘要（单行 ≤300 字，跨轮次字节稳定）。 */
function summarizeProjectMemory(content: string, maxChars = MAX_PROJECT_MEMORY_SUMMARY_CHARS): string {
  const lines = content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !/^[-=_*]{3,}$/.test(line))
    .map(line => line.replace(/^#+\s*/, '').replace(/^[-*+]\s+/, '').trim())
    .filter(line => line.length > 0)
  const joined = lines.join('；')
  return joined.length <= maxChars ? joined : `${safeSliceChars(joined, maxChars - 1)}…`
}

function projectTag(projectPath: string): string {
  return `[${basename(projectPath) || projectPath}]`
}

function formatProjectVcsTag(p: NonNullable<HostAgentStateBoard['projectOverviews']>[number]): string {
  if (p.vcsKind === 'git-remote') {
    const repo =
      p.remoteProvider !== undefined && p.remoteRepo !== undefined
        ? `${p.remoteProvider}:${oneLine(p.remoteRepo, 80)}`
        : p.remoteRepo !== undefined
          ? oneLine(p.remoteRepo, 80)
          : (p.remoteProvider ?? '远端')
    const scm = p.scmBound === true ? 'PR/CI自动合并可用' : '未绑定SCM账号'
    return ` | Git远端(${repo}, ${scm})`
  }
  if (p.vcsKind === 'git-local') return ' | 纯本地Git'
  if (p.vcsKind === 'git-empty') return ' | 空Git仓库'
  if (p.vcsKind === 'non-git') return ' | 非Git目录'
  return ''
}

export interface HostAgentBotContext {
  id: string
  kind: BotKind
  name: string
  description: string
  personaPrompt: string
  hostDeviceId?: string
}

/**
 * 构建 Layer 0 固定高命中 Cache 前缀：
 * 包含 System Prompt + 设备全局 memory.md + 稳定项目记忆目录索引。
 * 不包含当前时间、动态归档里程碑或易变实时状态，确保跨轮次字节级恒定以吃满 Prompt Cache。
 */
export function buildLayer0SystemPrefix(input: {
  scope: HostAgentScope
  memory: string
  projectMemories?: Readonly<Record<string, string>>
  archiveDigests?: readonly ArchiveDigestRecord[]
  botContext?: HostAgentBotContext
}): string {
  const scopeIntro =
    input.botContext !== undefined
      ? `当前身份：${input.botContext.kind === 'starhive' ? 'Starhive 创世总控 Meta-Bot' : 'Scenario Bot'}「${input.botContext.name}」(${input.botContext.id})。${input.botContext.description ? `职责：${input.botContext.description}` : ''}`
      : '当前作用域：单机唯一 Host Agent（负责统筹本设备全部已托管项目的任务派发、进度跟踪、定时任务与提案审阅协调）。'
  const parts: string[] = [CORE_SYSTEM_PROMPT, scopeIntro]
  if (input.botContext?.personaPrompt && input.botContext.personaPrompt.trim().length > 0) {
    parts.push(`## 场景专属指令\n${input.botContext.personaPrompt.trim()}`)
  }
  const mem = input.memory.trim()
  if (mem.length > 0) {
    parts.push(`## 设备全局长期记忆 (memory.md)\n${mem}`)
  }

  const projMemEntries = Object.entries(input.projectMemories ?? {})
    .filter(([, content]) => content.trim().length > 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
  if (projMemEntries.length > 0) {
    const indexLines = projMemEntries.map(([projPath, content]) => {
      const summary = summarizeProjectMemory(content, MAX_PROJECT_MEMORY_SUMMARY_CHARS)
      return `- ${projPath} (${Buffer.byteLength(content, 'utf8')}B): ${summary}`
    })
    parts.push(
      `## 项目专属记忆摘要（每项目 ≤300 字；按需调用 get_memory(projectPath) 读取全文）\n${indexLines.join('\n')}`,
    )
  }

  return parts.join('\n\n')
}

export interface DeviceWorkspaceStateView {
  allowedRoots: readonly string[]
  deviceWorkspaceReady: boolean
}

/**
 * 将实时状态板投影为按项目分组的紧凑 Layer 2 文本（热项目展开、冷项目折叠，永不落入历史堆积）。
 */
export function renderLayer2LiveStateBoard(input: {
  board: HostAgentStateBoard
  pendingProposals: readonly HostProposal[]
  crons: readonly CronJob[]
  pendingTriggers?: readonly TaskTriggerRecord[]
  deviceWorkspace?: DeviceWorkspaceStateView
  archiveDigests?: readonly ArchiveDigestRecord[]
}): string {
  const { board, pendingProposals, crons, pendingTriggers, deviceWorkspace, archiveDigests } = input
  const lines: string[] = [`【实时状态板 · ${board.generatedAt}】`]

  if (board.scope.kind === 'device' && deviceWorkspace !== undefined) {
    lines.push('### 设备工作区环境')
    lines.push(
      `- 允许创建/注册项目的根目录白名单: ${deviceWorkspace.allowedRoots.map(r => oneLine(r, 200)).join(', ')}`,
    )
    const primaryRoot = deviceWorkspace.allowedRoots[0]
    if (primaryRoot !== undefined) {
      lines.push(`- 推荐新建项目默认路径前缀: ${oneLine(primaryRoot, 200)}/<project-name>`)
    }
    lines.push(
      `- 设备级隐藏系统工作区: ${deviceWorkspace.deviceWorkspaceReady ? '已就绪（可通过 create_device_task 派发纯设备级运维/诊断任务）' : '未启用'}`,
    )
  }

  if (board.projectOverviews !== undefined) {
    lines.push(`### 本设备托管项目 (${board.projectOverviews.length})`)
    if (board.projectOverviews.length === 0) {
      lines.push(
        '- (当前尚无托管项目；可调用 register_project(createDir=true, initGit=true, scaffold=true) 在白名单根目录内新建并注册项目，或调用 create_device_task 执行设备级运维任务)',
      )
    } else {
      const hot = board.projectOverviews.filter(
        p =>
          p.activeTasks > 0 ||
          p.blockedDecisions > 0 ||
          (p.unconfirmedTasks ?? 0) > 0 ||
          p.pendingProposals > 0,
      )
      const cold = board.projectOverviews.filter(p => !hot.includes(p))
      for (const p of hot.slice(0, 20)) {
        const unconf = p.unconfirmedTasks !== undefined ? ` | 待确认:${p.unconfirmedTasks}` : ''
        lines.push(
          `- ${oneLine(p.projectPath, 200)}${formatProjectVcsTag(p)} | 活跃:${p.activeTasks} | 阻塞:${p.blockedDecisions}${unconf} | 提案:${p.pendingProposals} | 定时任务:${p.enabledCrons}`,
        )
      }
      if (cold.length > 0) {
        if (board.projectOverviews.length <= 10) {
          for (const p of cold) {
            lines.push(
              `- ${oneLine(p.projectPath, 200)}${formatProjectVcsTag(p)} | 空闲 | 定时任务:${p.enabledCrons}`,
            )
          }
        } else {
          const names = cold.slice(0, 15).map(p => p.projectPath).join(', ')
          lines.push(`- 其余 ${cold.length} 个空闲项目：${names}${cold.length > 15 ? ' …' : ''}`)
        }
      }
    }
  }

  if (board.clusterDevices !== undefined && board.clusterDevices.length > 1) {
    const remotes = board.clusterDevices.filter(d => !d.isSelf)
    if (remotes.length > 0) {
      lines.push(`### 集群其他计算节点 (${remotes.length})`)
      for (const dev of remotes.slice(0, 16)) {
        const st = dev.online ? 'online' : 'offline'
        const cap = !dev.online
          ? '离线'
          : !dev.supportsRemoteHost
            ? '需升级'
            : dev.canDispatch
              ? '可读写调度'
              : '仅只读'
        const eng = dev.engines && dev.engines.length > 0 ? ` | 引擎:${dev.engines.join(',')}` : ''
        lines.push(
          `- [${oneLine(dev.hostname, 64)}|${dev.deviceId}] ${st} | 角色:${dev.role} | ${cap} | 项目:${dev.managedProjectsCount} | 活跃:${dev.activeTasksCount} | 阻塞:${dev.blockedDecisionsCount}${eng}`,
        )
      }
      if (remotes.length > 16) {
        lines.push(`- …其余 ${remotes.length - 16} 个节点省略，可用 list_devices 查询`)
      }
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
      const bgTotal = (t.runningSubagents ?? 0) + (t.runningBgTasks ?? 0)
      const turnLabel =
        t.turnState !== 'running' && bgTotal > 0
          ? `${t.turnState}(子任务运行中:${bgTotal})`
          : bgTotal > 0
            ? `${t.turnState}(含子任务:${bgTotal})`
            : t.turnState
      const prLabel =
        t.prNumber !== undefined
          ? `PR#${t.prNumber}(${t.prDraft === true ? 'draft' : (t.prState ?? '?')}${t.autoMerge === true && t.prState !== 'merged' && t.prDraft !== true ? ',自动合并中' : ''})`
          : '无PR'
      const statusTag = isNonGit
        ? wsMode === 'copy'
          ? '非Git·副本隔离'
          : '非Git·主目录任务'
        : isLocalGit
          ? t.mergedLocally === true
            ? '本地Git(已合入，可归档)'
            : t.autoMergeLocal === true
              ? `本地Git(待本地合并,自动本地合并:${t.autoMergeLocalStrategy ?? 'ff-only'})`
              : '本地Git(待本地合并)'
          : prLabel
      const ci =
        !isNonGit && !isLocalGit && t.prNumber !== undefined && t.ciState !== undefined
          ? `CI:${t.ciState}`
          : ''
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
      const remoteTag =
        t.isRemote === true && t.deviceId !== undefined
          ? `[远端:${oneLine(t.deviceHostname ?? t.deviceId, 48)}|${t.deviceId}] `
          : ''
      lines.push(
        `- ${remoteTag}${projectTag(t.projectPath)} ${t.chatId} | ${oneLine(t.title, 120)} (${t.engine})${branch} | ${turnLabel} | ${statusTag} ${ci}${blocked}`.trim(),
      )
    }
    if (board.activeTasks.length > 30) {
      lines.push(`- …其余 ${board.activeTasks.length - 30} 个任务省略，可用 list_tasks 查询`)
    }
  }

  const confirmations = (board.pendingTaskConfirmations ?? []).filter(c => c.state !== 'resolved')
  if (confirmations.length > 0) {
    lines.push(`### 待用户确认 / 未回复任务 (${confirmations.length})`)
    for (const c of confirmations.slice(0, 15)) {
      const seqHint = c.reportSeq !== undefined ? ` 汇报#${c.reportSeq}` : ''
      const stTag = c.state === 'replied' ? '处理中' : '待确认'
      const remoteTag =
        c.taskRef.deviceId !== undefined
          ? `[远端:${oneLine(c.taskRef.deviceHostname ?? c.taskRef.deviceId, 48)}|${c.taskRef.deviceId}] `
          : ''
      lines.push(
        `- [${stTag}/${c.category}] ${remoteTag}${projectTag(c.taskRef.projectPath)} ${c.taskRef.chatId}「${oneLine(c.taskRef.title, 80)}」${seqHint}: ${oneLine(c.summary, 160)}`,
      )
    }
  }

  if (board.pendingDecisions.length > 0) {
    lines.push(`### 待用户拍板阻塞 (${board.pendingDecisions.length})`)
    for (const d of board.pendingDecisions.slice(0, 15)) {
      const remoteTag =
        d.isRemote === true && d.deviceId !== undefined
          ? `[远端:${oneLine(d.deviceHostname ?? d.deviceId, 48)}|${d.deviceId}] `
          : ''
      if (d.questions !== undefined && d.questions.length > 1) {
        const qList = d.questions
          .map((q, idx) => {
            const opts =
              q.options.length > 0
                ? ` [${q.options.map(o => `${o.label}=${o.value}`).join(' / ')}]`
                : ''
            return `Q${idx + 1}(key=${q.key}): ${oneLine(q.question, 100)}${opts}`
          })
          .join(' ; ')
        lines.push(
          `- [${d.kind}] ${remoteTag}${projectTag(d.projectPath)} task=${d.chatId} req=${d.requestId} (${oneLine(d.taskTitle, 80)}): ${qList}`,
        )
      } else {
        const opts =
          d.options !== undefined && d.options.length > 0
            ? ` 选项:[${d.options.map(o => oneLine(o, 60)).join(' / ')}]`
            : ''
        const keyHint = d.questionKey !== undefined ? ` key=${d.questionKey}` : ''
        lines.push(
          `- [${d.kind}] ${remoteTag}${projectTag(d.projectPath)} task=${d.chatId} req=${d.requestId}${keyHint} (${oneLine(d.taskTitle, 80)}): ${oneLine(d.summary, 180)}${opts}`,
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
      const scopeLabel = p.scope.kind === 'project' ? projectTag(p.scope.projectPath) : '[设备]'
      lines.push(
        `- ${p.id} ${scopeLabel} [${p.severity}/${p.category}] ${oneLine(p.title, 100)} — ${oneLine(p.summary, 160)}`,
      )
    }
    if (pending.length > 15) {
      lines.push(`- …其余 ${pending.length - 15} 条待确认提案省略`)
    }
  }

  if (crons.length > 0) {
    lines.push(`### 定时/事件任务 (${crons.length})`)
    for (const c of crons.slice(0, 20)) {
      const scopeLabel = c.scope.kind === 'project' ? projectTag(c.scope.projectPath) : '[设备]'
      const trig = c.trigger.kind === 'schedule' ? c.trigger.expr : `event:${c.trigger.on}`
      const st = c.enabled ? '启用' : '暂停'
      const last = c.lastStatus !== undefined ? `上次:${c.lastStatus}` : '未运行'
      lines.push(`- ${c.id} ${scopeLabel} | ${oneLine(c.name, 80)} (${st}, ${trig}, ${last})`)
    }
    if (crons.length > 20) {
      lines.push(`- …其余 ${crons.length - 20} 个定时任务省略`)
    }
  }

  if (pendingTriggers !== undefined && pendingTriggers.length > 0) {
    lines.push(`### 待触发任务联动与定时 (${pendingTriggers.length})`)
    for (const tr of pendingTriggers.slice(0, 10)) {
      const cond =
        tr.when.kind === 'timer'
          ? `timer@${tr.when.fireAt}`
          : tr.when.kind === 'task_event'
            ? `event:${tr.when.target.chatId}[${tr.when.on.join(',')}]`
            : tr.when.kind === 'node_version'
              ? `node_version:${tr.when.nodeId ?? 'local'}(>${tr.when.baselineVersion})`
              : `barrier(${tr.when.mode}):${Object.keys(tr.when.satisfied).length}/${tr.when.targets.length}`
      lines.push(`- ${tr.id} | ${oneLine(tr.name, 80)} (${tr.status}, ${cond} -> ${tr.then.kind})`)
    }
    if (pendingTriggers.length > 10) {
      lines.push(`- …其余 ${pendingTriggers.length - 10} 条挂起触发器省略，可用 list_task_triggers 查询`)
    }
  }

  if (archiveDigests !== undefined && archiveDigests.length > 0) {
    const recentDigests = archiveDigests.slice(-LAYER0_ARCHIVE_DIGEST_COUNT)
    lines.push(`### 已归档里程碑 (最近 ${recentDigests.length} 条；更多可调 search_history)`)
    for (const item of recentDigests) {
      lines.push(`- [${item.at.slice(0, 10)}][${item.kind}:${item.refId}] ${oneLine(item.line, 240)}`)
    }
  }

  return lines.join('\n')
}

export function attachLiveBoardToPayload(boardText: string, payloadText: string): string {
  return `${payloadText}\n\n---\n${boardText}`
}
