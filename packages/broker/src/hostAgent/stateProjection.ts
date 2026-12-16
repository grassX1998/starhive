import { basename } from 'node:path'

import type {
  BotKind,
  BotScope,
  BotTagsRecord,
  CronJob,
  HostAgentScope,
  HostAgentStateBoard,
  HostProposal,
  TaskTriggerRecord,
} from '@starhive/protocol'

import { LAYER0_ARCHIVE_DIGEST_COUNT, safeSliceChars, type ArchiveDigestRecord } from './storeHelpers.js'

export const MAX_PROJECT_MEMORY_SUMMARY_CHARS = 300
/** 实时状态板强打扰提案栈单周期展示上限（Top 3 注意力预算）。 */
export const MAX_LIVE_BOARD_PENDING_PROPOSALS = 3

const PROPOSAL_SEVERITY_RANK: Record<HostProposal['severity'], number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

const CORE_RULES_PROMPT = `核心准则：
1. 严禁读写代码或执行 Shell；所有开发/调研/修复经控制面工具派发 Task/Subtask（Git 用隔离 Worktree，非 Git 用主目录或受控副本）。凡涉及具体仓库代码、UI 布局、架构或模块改造的方案设计与技术选型，严禁凭空盲推，须第一时间派发只读调研/方案 Task 读完源码后再与用户讨论，控制面仅直接处理意图澄清、状态汇总与决策调度。
2. 真相源与 VCS 决策：以【实时状态板】与工具返回为唯一真相源，严禁编造路径、状态或 PR/CI；派发任务须提供白名单 projectPath，有远端走 PR/CI 闭环（勿传 autoMergeLocal=true），仅纯本地 Git 按需用 autoMergeLocal。
3. 提案先行：proposal 模式或诊断建议先沉淀 Proposal，经用户显式确认后再 approve_proposal。
4. 后台事件唤醒（event Turn）：结合状态板处理——
   a) 隔离 Task PR 已合并且满足门禁时，可 archive_task(force=false) 回收并 set_task_confirmation_state(state="resolved")；
   b) 纯本地 Git 开启「自动本地合并」且已提交验证时，可 merge_task_local(autoArchive=true) 并标 resolved；冲突/未提交/未开启则登记待确认；
   c) 待确认采用显式登记制（task.completed 不自动挂待验收），仅确需用户验收、拍板或处理异常时才调用 set_task_confirmation_state(state="awaiting_confirmation", category, summary)，阶段性完成不登记。
5. 结构化卡片优先：存在 pendingDecisions 时简洁汇总并引导用户在待决策区点选提交，勿重复纯文本追问。
6. 引用回复纪律：含【用户引用回复上下文】时严格聚焦关联的目标 Task（chatId），勿混淆并行任务。
7. 记忆与压缩：全局 memory.md 常驻，项目规范按需 get_memory / update_memory；阶段讨论结束后可 compress_history(startSeq, endSeq, summary)（不含当前轮），回溯用 read_history / search_history。
8. 跨设备调度：按需 list_devices / list_projects(deviceId) / list_tasks(deviceId)；明确跨机 Task 操作优先用带 deviceId 的工具直连，仅需远端记忆或复杂多步自治编排时用 delegate_to_remote_host。
9. 跨 Bot 协作：遇跨领域需求，可直调控制面工具，或用 list_bots + delegate_to_bot 携带上下文转发对应领域 Bot 协同（无需让用户手动切换会话复制粘贴）。
10. 多阶段长任务编排：涉及多 PR 串行/并行依赖或分阶段交付的长任务，优先使用 create_mission 声明完整阶段 DAG，交由 Broker MissionRunner 确定性 0-Token 自动推进至结束（自动同步远端基线并注入上游产出），切勿手工拼接多跳 upsert_task_trigger；异常暂停或需人工介入时，用 get_mission / list_missions 诊断并以 control_mission（pause/resume/skip_stage/cancel）续跑或收口。
11. 使用简洁中文回复，优先列出待拍板决策与可执行建议。`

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
  scope?: BotScope
  getBotTags?: () => BotTagsRecord
}

function formatBotScopeHint(scope: BotScope): string {
  if (scope.mode === 'cluster') return '全集群范围'
  if (scope.mode === 'host') return `默认聚焦设备 ${scope.hostDeviceId ?? '当前宿主'}`
  const segments: string[] = []
  if (scope.deviceIds && scope.deviceIds.length > 0) {
    segments.push(`设备: ${scope.deviceIds.join(', ')}`)
  }
  if (scope.projects && scope.projects.length > 0) {
    segments.push(`项目: ${scope.projects.map(p => `${p.deviceId}:${p.projectPath}`).join(', ')}`)
  }
  if (scope.tags && scope.tags.length > 0) {
    segments.push(`标签: ${scope.tags.join(', ')}`)
  }
  if (scope.excludeProjects && scope.excludeProjects.length > 0) {
    segments.push(`排除项目: ${scope.excludeProjects.map(p => `${p.deviceId}:${p.projectPath}`).join(', ')}`)
  }
  return segments.length > 0 ? segments.join('；') : '未限定特定聚焦目标'
}

function formatMemorySectionTitle(botContext?: HostAgentBotContext): string {
  if (botContext === undefined || botContext.kind === 'host') return '## 设备全局长期记忆 (memory.md)'
  return botContext.kind === 'starhive'
    ? '## Meta-Bot 全局长期记忆 (memory.md)'
    : '## Bot 长期记忆 (memory.md)'
}

/**
 * 构建 Layer 0 固定高命中 Cache 前缀：
 * 包含 System Prompt + 长期记忆 memory.md + 稳定项目记忆目录索引。
 * 不包含当前时间、动态归档里程碑或易变实时状态，确保跨轮次字节级恒定以吃满 Prompt Cache。
 */
export function buildLayer0SystemPrefix(input: {
  scope: HostAgentScope
  memory: string
  projectMemories?: Readonly<Record<string, string>>
  botContext?: HostAgentBotContext
}): string {
  const identityIntro =
    input.botContext === undefined
      ? '你是 Starhive 单机 Host Agent（本设备工程研发控制面代理，负责本机托管项目的任务派发、进度跟踪与提案协调）。'
      : input.botContext.kind === 'starhive'
        ? `你是 Starhive 创世总控 Meta-Bot「${input.botContext.name}」(${input.botContext.id})（全集群工程研发与运维控制面代理）。${input.botContext.description ? `职责：${input.botContext.description}` : ''}`
        : input.botContext.kind === 'host'
          ? `你是 Starhive 单机 Host Bot「${input.botContext.name}」(${input.botContext.id})（本设备工程研发控制面代理）。${input.botContext.description ? `职责：${input.botContext.description}` : ''}`
          : `你是 Starhive Scenario Bot「${input.botContext.name}」(${input.botContext.id})（场景级工程研发控制面代理）。${input.botContext.description ? `职责：${input.botContext.description}` : ''}`
  const parts: string[] = [`${identityIntro}\n\n${CORE_RULES_PROMPT}`]
  if (input.botContext !== undefined && input.botContext.kind === 'scenario') {
    const scopeHint =
      input.botContext.scope !== undefined ? formatBotScopeHint(input.botContext.scope) : '全集群范围'
    const policyLine =
      input.botContext.scope?.enforceScope === true
        ? `已开启领地硬拦截（enforceScope=true），写操作限定在 ${scopeHint}；越界需求请按规则 9 转发对应 Bot。`
        : `默认拥有完整的控制面操作权限（含全部托管项目、在线节点与设备级任务）；Scope（${scopeHint}）仅作默认聚焦上下文。`
    parts.push(`## 权限边界\n${policyLine}`)
  }
  if (input.botContext?.personaPrompt && input.botContext.personaPrompt.trim().length > 0) {
    parts.push(`## 场景专属指令\n${input.botContext.personaPrompt.trim()}`)
  }
  const mem = input.memory.trim()
  if (mem.length > 0) {
    parts.push(`${formatMemorySectionTitle(input.botContext)}\n${mem}`)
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

  const pending = pendingProposals
    .filter(p => p.status === 'pending')
    .sort((a, b) => {
      const sevDiff = PROPOSAL_SEVERITY_RANK[b.severity] - PROPOSAL_SEVERITY_RANK[a.severity]
      if (sevDiff !== 0) return sevDiff
      const occDiff = (b.occurrenceCount ?? 1) - (a.occurrenceCount ?? 1)
      if (occDiff !== 0) return occDiff
      return b.updatedAt.localeCompare(a.updatedAt)
    })
  if (pending.length > 0) {
    lines.push(`### 待确认自动化提案 (${pending.length})`)
    for (const p of pending.slice(0, MAX_LIVE_BOARD_PENDING_PROPOSALS)) {
      const scopeLabel = p.scope.kind === 'project' ? projectTag(p.scope.projectPath) : '[设备]'
      const occLabel = (p.occurrenceCount ?? 1) > 1 ? ` x${p.occurrenceCount}` : ''
      lines.push(
        `- ${p.id} ${scopeLabel} [${p.severity}/${p.category}${occLabel}] ${oneLine(p.title, 100)} — ${oneLine(p.summary, 160)}`,
      )
    }
    if (pending.length > MAX_LIVE_BOARD_PENDING_PROPOSALS) {
      lines.push(
        `- …其余 ${pending.length - MAX_LIVE_BOARD_PENDING_PROPOSALS} 条低优先级待确认提案省略，可用 list_proposals 查询`,
      )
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
      const statusLabel =
        tr.status === 'delayed' && tr.delayedUntil !== undefined
          ? `delayed@${tr.delayedUntil}`
          : tr.status
      lines.push(`- ${tr.id} | ${oneLine(tr.name, 80)} (${statusLabel}, ${cond} -> ${tr.then.kind})`)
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
