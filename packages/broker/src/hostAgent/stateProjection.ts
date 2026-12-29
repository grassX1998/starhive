import {
  DEFAULT_ENGINE,
  deriveTaskDeliveryMode,
  hasInplaceBranchDrift,
  isHighPriorityTaskConfirmation,
  projectDisplayName,
  type BotKind,
  type CronJob,
  type EngineName,
  type EventTurnAutonomyMode,
  type HostAgentScope,
  type HostAgentStateBoard,
  type InplaceBranchHealth,
  type TaskIntent,
  type TaskTriggerRecord,
} from '@starhive/protocol'

import {
  renderLayer0StaticTopology,
  type DeviceWorkspaceStateView,
  type StaticTopologyInput,
} from './stateDelta.js'
import { LAYER2_ARCHIVE_DIGEST_COUNT, safeSliceChars, type ArchiveDigestRecord } from './storeHelpers.js'

export type { DeviceWorkspaceStateView }

export const MAX_PROJECT_MEMORY_SUMMARY_CHARS = 300

export const EVENT_TURN_RULES_PROMPT = `【事件轮次专属约束（event Turn）】
- 归档与确认：PR 已合并自动归档直接汇报（勿再 archive_task）；全阶段完成并进入自动安全回收的 Mission 仅输出简洁交付总结与 PR 清单，严禁再登记 awaiting_confirmation(review_result)。未自动归档且过门禁可 archive_task(force=false) 标 resolved；纯本地 Git 开自动合并且已验证可 merge_task_local(autoArchive=true) 标 resolved，否则待确认。交互型 explore / plan 任务完成后严禁在 event Turn 擅自调用 archive_task，应汇报结论与待拍板项，确需确认时调 set_task_confirmation_state(state="awaiting_confirmation")（plan_approval/review_result/pr_merge/recycle_confirm 有明确推荐时可附 recommendedAction:{"label","prompt"}）；仅 ops 无交付可静置回收；待确认显式登记；中间汇报 notifyOn="every_turn"，免汇报 "silent"。
- L0 自主与刹车（未关闭、无污点/CI 失败、深度≤1、每轮≤2/每小时≤5）：可对本机/trusted 节点 create_task(explore|plan, inplace)、向本 Bot 只读任务 send_to_task、或对本 Bot 异常目标 control_mission(action="pause") / pause_task_delivery（附原因）；严禁派发 execute、晋升、强归档、stop_task、非 pause 的 control_mission、写 Flow 或操作 untrusted 节点，遇污点/CI 失败/跨 Bot/超预算降级待人工确认；回复分「后台已自动处理」与「待你拍板」。`

const CORE_RULES_PROMPT = `核心准则：
1. 禁读写代码/Shell：开发/调研/修复经工具派发 Task（Git 隔离 Worktree，非 Git 主目录/副本）。涉具体源码/UI/架构改造，严禁凭空盲推，须第一时间派发只读调研/方案 Task 读完源码后再与用户讨论，控制面仅直接处理意图澄清、状态汇总与决策调度。
2. 真相源与 VCS：以 Layer 0 静态拓扑、【状态基线/状态变更】与工具返回为唯一真相源，禁编造路径/状态/PR/CI；按需调 get_state_snapshot/list_devices/list_task_triggers/search_history。派发须传白名单 projectPath；有远端走 PR/CI（勿 autoMergeLocal=true），纯本地 Git 按需用 autoMergeLocal。
3. 晋升、触发器与编排：巡检沉淀只读 Plan Task（plan_approval）；单 PR 落地优先 promote_task_workspace 原地晋升 Worktree 复用卡片（禁无故归档重开或 send_to_task 强切 Git inplace 为 execute）。带上游任务/多 PR 汇聚/定时依赖的自动接力（task_event / task_barrier(mode="all",on=["pr_merged"]) / timer）须在 user Turn 直挂 upsert_task_trigger（promote_task/send_to_task/create_task，可透传 ideaId），禁退化为 wake_bot/口头承诺/Idea List；Idea List 仅作无自动触发的静态待办池。多阶段/多 PR 编排由 plan Task 调 propose_mission 孵化（勿拼多跳触发器；跨工作区用 workspaceTarget("project"|"device_workspace"|"bot_ui") 禁传内部路径）；用户已拍板启动可 send_to_task(planChatId,...,{authorizeMissionStart:true})（explore 同轮切 plan）；Bot 侧用 get_mission/list_missions/control_mission 总控。
4. 卡片与引用：有 pendingDecisions 引导待决策区点选勿纯文本追问；含【用户引用回复上下文】聚焦目标 chatId。event Turn 专属归档与 L0 自主约束随事件轮次注入。
5. 分层记忆：按需 memory_read(uri) 探索约定/排障；新约定/遗忘调 memory_note/memory_forget（勿让用户手工改文件）；阶段后可 compress_history（不含本轮），回溯用 read_history/search_history。
6. 跨机与跨 Bot：跨机用带 deviceId 工具直连；跨 Bot 用 list_bots + delegate_to_bot 携带上下文转发协同，跨信任边界/离线输出 \`\`\`forward bot:<botId> 代码块。
7. 效率与风格：独立只读查询及续页（nextParallelOffsets 最多 4 路）同轮并行调用，禁同参重复查询；简洁中文回复，优先列待拍板项与建议。`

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
  return `[${projectDisplayName(projectPath)}]`
}

function formatInplaceBranchDriftTag(health: InplaceBranchHealth | undefined): string {
  if (!hasInplaceBranchDrift(health) || health === undefined) return ''
  const parts: string[] = []
  if (health.isDetached === true) {
    parts.push('detached HEAD')
  } else if (
    health.currentBranch !== undefined &&
    health.defaultBranch !== undefined &&
    health.currentBranch !== health.defaultBranch
  ) {
    parts.push(`${oneLine(health.currentBranch, 48)}≠${oneLine(health.defaultBranch, 32)}`)
  } else if (health.currentBranch !== undefined) {
    parts.push(oneLine(health.currentBranch, 48))
  }
  if ((health.behindDefaultBranch ?? 0) > 0) {
    parts.push(`落后${health.behindDefaultBranch}`)
  }
  return ` ⚠️主目录非默认分支(${parts.join(', ')})`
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
  eventAutonomy?: EventTurnAutonomyMode
  getEventAutonomy?: () => EventTurnAutonomyMode
  getDefaultEngine?: () => EngineName
}

function formatFallbackMemorySectionTitle(botContext?: HostAgentBotContext): string {
  if (botContext === undefined) return '## 全局长期记忆索引 (global)'
  return botContext.kind === 'starhive'
    ? '## Meta-Bot 专属记忆索引 (bot)'
    : '## Bot 专属记忆索引 (bot)'
}

/**
 * 构建 Layer 0 固定高命中 Cache 前缀：
 * 包含 System Prompt + 紧凑稳定的分层记忆 L0 索引投影（INDEX.md + 托管项目 1 行目录表）。
 * 不包含当前时间、hits 计数、动态归档里程碑或易变实时状态，确保跨轮次字节级恒定以吃满 Prompt Cache。
 */
export function buildLayer0SystemPrefix(input: {
  scope: HostAgentScope
  memory?: string
  /** 优先使用：由 HierarchicalMemoryStore 生成的紧凑稳定 L0 记忆索引投影（≤ 3072B）。 */
  memoryProjection?: string
  projectMemories?: Readonly<Record<string, string>>
  /** 可选：设备白名单、托管项目 VCS 与集群静态节点底座（不含动态计数与时间戳）。 */
  staticTopology?: StaticTopologyInput
  botContext?: HostAgentBotContext
}): string {
  const identityIntro =
    input.botContext === undefined
      ? '你是 Starhive 创世总控 Meta-Bot（全集群工程研发与运维控制面代理）。'
      : input.botContext.kind === 'starhive'
        ? `你是 Starhive 创世总控 Meta-Bot「${input.botContext.name}」(${input.botContext.id})（全集群工程研发与运维控制面代理）。${input.botContext.description ? `职责：${input.botContext.description}` : ''}`
        : `你是 Starhive Scenario Bot「${input.botContext.name}」(${input.botContext.id})（场景级工程研发控制面代理）。${input.botContext.description ? `职责：${input.botContext.description}` : ''}`
  const effectiveDefaultEngine = input.botContext?.getDefaultEngine?.() ?? DEFAULT_ENGINE
  const engineHint =
    input.botContext !== undefined
      ? `\n当前 Bot 默认执行引擎：${effectiveDefaultEngine}（调用 create_task / create_device_task / create_bot_ui_task 时省略 engine 将自动使用该引擎，仅在用户明确要求更换引擎时传入 engine 参数）。`
      : ''
  const parts: string[] = [`${identityIntro}${engineHint}\n\n${CORE_RULES_PROMPT}`]
  if (input.botContext?.personaPrompt && input.botContext.personaPrompt.trim().length > 0) {
    parts.push(`## 场景专属指令\n${input.botContext.personaPrompt.trim()}`)
  }

  const projection = (input.memoryProjection ?? '').trim()
  if (projection.length > 0) {
    parts.push(projection)
  } else {
    const mem = (input.memory ?? '').trim()
    if (mem.length > 0) {
      parts.push(`${formatFallbackMemorySectionTitle(input.botContext)}\n${mem}`)
    }
    const projMemEntries = Object.entries(input.projectMemories ?? {})
      .filter(([, content]) => content.trim().length > 0)
      .sort((a, b) => a[0].localeCompare(b[0]))
    if (projMemEntries.length > 0) {
      const indexLines = projMemEntries.map(([projPath, content]) => {
        const summary = summarizeProjectMemory(content, MAX_PROJECT_MEMORY_SUMMARY_CHARS)
        return `- project:${projPath} (${Buffer.byteLength(content, 'utf8')}B): ${summary}`
      })
      parts.push(
        `## 托管项目记忆索引（按需调用 memory_read("project:<path>/<slug>") 探索）\n${indexLines.join('\n')}`,
      )
    }
  }

  if (input.staticTopology !== undefined) {
    const topologyText = renderLayer0StaticTopology(input.staticTopology)
    if (topologyText.length > 0) parts.push(topologyText)
  }

  return parts.join('\n\n')
}

/**
 * 将实时状态板投影为按项目分组的紧凑 Layer 2 文本（热项目展开、冷项目折叠，永不落入历史堆积）。
 */
export function renderLayer2LiveStateBoard(input: {
  board: HostAgentStateBoard
  crons: readonly CronJob[]
  pendingTriggers?: readonly TaskTriggerRecord[]
  deviceWorkspace?: DeviceWorkspaceStateView
  archiveDigests?: readonly ArchiveDigestRecord[]
  /** 可选：最近一次历史压缩时间；传入时仅增量注入 at > lastCompressedAt 的归档条目，避免重复消耗 uncached tail tokens。 */
  lastCompressedAt?: string
}): string {
  const { board, crons, pendingTriggers, deviceWorkspace, archiveDigests, lastCompressedAt } = input
  const lines: string[] = [`【实时状态板 · ${board.generatedAt}】`]

  if (board.scope.kind === 'device' && deviceWorkspace !== undefined) {
    const roots = deviceWorkspace.allowedRoots.map(r => oneLine(r, 200)).join(', ')
    const wsStatus = deviceWorkspace.deviceWorkspaceReady ? '已就绪' : '未启用'
    lines.push('### 设备工作区环境')
    lines.push(`- 根目录白名单: ${roots} | 设备级隐藏系统工作区: ${wsStatus}`)
  }

  if (board.projectOverviews !== undefined) {
    lines.push(`### 本设备托管项目 (${board.projectOverviews.length})`)
    if (board.projectOverviews.length === 0) {
      lines.push('- (无托管项目；可 register_project 新建注册或 create_device_task 执行设备任务)')
    } else {
      const hot = board.projectOverviews.filter(
        p =>
          p.activeTasks > 0 ||
          p.blockedDecisions > 0 ||
          (p.unconfirmedTasks ?? 0) > 0,
      )
      const cold = board.projectOverviews.filter(p => !hot.includes(p))
      for (const p of hot.slice(0, 20)) {
        const unconf = p.unconfirmedTasks !== undefined ? ` | 待确认:${p.unconfirmedTasks}` : ''
        lines.push(
          `- ${oneLine(p.projectPath, 200)}${formatProjectVcsTag(p)} | 活跃:${p.activeTasks} | 阻塞:${p.blockedDecisions}${unconf} | 定时任务:${p.enabledCrons}`,
        )
      }
      if (cold.length > 0) {
        if (board.projectOverviews.length <= 6) {
          for (const p of cold) {
            const cronHint = p.enabledCrons > 0 ? ` | 定时:${p.enabledCrons}` : ''
            lines.push(`- ${oneLine(p.projectPath, 200)}${formatProjectVcsTag(p)}${cronHint}`)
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
      const intent: TaskIntent = t.taskIntent ?? 'execute'
      const effectiveVcsKind = t.vcsKind ?? (wsMode === 'worktree' ? 'git-remote' : 'non-git')
      const deliveryMode =
        t.deliveryMode ??
        deriveTaskDeliveryMode({
          taskIntent: intent,
          workspaceMode: wsMode,
          vcsKind: effectiveVcsKind,
        })
      const isNonGit = wsMode !== 'worktree' || effectiveVcsKind === 'non-git'
      const bgTotal = (t.runningSubagents ?? 0) + (t.runningBgTasks ?? 0)
      const turnLabel =
        t.turnState !== 'running' && bgTotal > 0
          ? `${t.turnState}(子任务运行中:${bgTotal})`
          : bgTotal > 0
            ? `${t.turnState}(含子任务:${bgTotal})`
            : t.turnState
      const prLabel =
        t.prState === 'closed' && t.mergedLocally !== true
          ? t.prNumber !== undefined
            ? `PR#${t.prNumber} PR已关闭(待确认回收)`
            : 'PR已关闭(待确认回收)'
          : t.prNumber !== undefined
            ? `PR#${t.prNumber}(${t.prDraft === true ? 'draft' : (t.prState ?? '?')}${t.autoMerge === true && t.prState !== 'merged' && t.prDraft !== true ? ',自动合并中' : ''})`
            : '无PR'
      const statusTag =
        intent === 'ops'
          ? '设备运维'
          : intent === 'explore'
            ? '只读调研'
            : intent === 'plan'
              ? '方案设计'
              : deliveryMode === 'local-merge'
                ? t.mergedLocally === true
                  ? '本地Git(已合入，可归档)'
                  : t.autoMergeLocal === true
                    ? `本地Git(待本地合并,自动本地合并:${t.autoMergeLocalStrategy ?? 'ff-only'})`
                    : '本地Git(待本地合并)'
                : deliveryMode === 'apply-copy'
                  ? t.appliedCopyAt !== undefined && t.hasUnappliedCopyChanges !== true
                    ? '非Git·副本隔离(已回写，可归档)'
                    : '非Git·副本隔离(待回写)'
                  : deliveryMode === 'inplace-direct'
                    ? '非Git·主目录直写'
                    : deliveryMode === 'none'
                      ? wsMode === 'copy'
                        ? '非Git·副本隔离'
                        : '非Git·主目录任务'
                      : prLabel
      const ci =
        deliveryMode === 'pr' && t.prNumber !== undefined && t.prState !== 'closed' && t.ciState !== undefined
          ? `CI:${t.ciState}`
          : ''
      const blocked =
        t.blockedKind !== undefined
          ? ` ⚠️阻塞[${t.blockedKind}]: ${oneLine(t.blockedSummary ?? '', 140)}`
          : ''
      const stalled = t.recycleStalled === true ? ' ⏳已滞留>24h(需手动处理/归档)' : ''
      const runningStallTag = (() => {
        if (t.turnState !== 'running' || (t.stallLevel !== 'warn' && t.stallLevel !== 'critical')) return ''
        const refMs = Date.parse(t.lastActivityAt ?? t.stalledSince ?? '')
        const genMs = Date.parse(board.generatedAt)
        const silentMins = Number.isFinite(refMs) && Number.isFinite(genMs) ? Math.max(0, Math.floor((genMs - refMs) / 60_000)) : 0
        const toolPart = t.activeToolSummary ? ` · 等待工具: ${oneLine(t.activeToolSummary, 80)}` : ''
        return ` [疑似卡死 · 已静默 ${silentMins}m${toolPart}]`
      })()
      const branchDriftTag =
        wsMode === 'inplace' ? formatInplaceBranchDriftTag(t.inplaceBranchHealth) : ''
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
      const bindingTag = [
        ...(t.managedMissionId !== undefined ? [`托管Mission:${t.managedMissionId}`] : []),
        ...(t.ownerPlanChatId !== undefined ? [`来源Plan:${t.ownerPlanChatId}`] : []),
      ]
      const bindingSegment = bindingTag.length > 0 ? ` | ${bindingTag.join(' | ')}` : ''
      lines.push(
        `- ${remoteTag}${projectTag(t.projectPath)} ${t.chatId} | ${oneLine(t.title, 120)} (${t.engine})${branch}${branchDriftTag} | ${turnLabel} | ${statusTag}${bindingSegment} ${ci}${stalled}${runningStallTag}${blocked}`.trim(),
      )
    }
    if (board.activeTasks.length > 30) {
      lines.push(`- …其余 ${board.activeTasks.length - 30} 个任务省略，可用 get_state_snapshot(section="tasks") 查询`)
    }
  }

  const confirmations = (board.pendingTaskConfirmations ?? []).filter(c => c.state !== 'resolved')
  const highPriorityConfirmations = confirmations.filter(isHighPriorityTaskConfirmation)
  const lowPriorityPlanApprovals = confirmations.filter(c => !isHighPriorityTaskConfirmation(c))
  if (highPriorityConfirmations.length > 0) {
    lines.push(`### 待用户确认 / 未回复任务 (${highPriorityConfirmations.length})`)
    for (const c of highPriorityConfirmations.slice(0, 15)) {
      const seqHint = c.reportSeq !== undefined ? ` 汇报#${c.reportSeq}` : ''
      const stTag = c.state === 'replied' ? '处理中' : '待确认'
      const sevTag = c.severity !== undefined ? `/${c.severity}` : ''
      const remoteTag =
        c.taskRef.deviceId !== undefined
          ? `[远端:${oneLine(c.taskRef.deviceHostname ?? c.taskRef.deviceId, 48)}|${c.taskRef.deviceId}] `
          : ''
      lines.push(
        `- [${stTag}/${c.category}${sevTag}] ${remoteTag}${projectTag(c.taskRef.projectPath)} ${c.taskRef.chatId}「${oneLine(c.taskRef.title, 80)}」${seqHint}: ${oneLine(c.summary, 160)}`,
      )
    }
  }
  if (lowPriorityPlanApprovals.length > 0) {
    lines.push(
      `- （另有 ${lowPriorityPlanApprovals.length} 条低/中危巡检 Plan Task 待审，静默收纳不触发高危强提醒）`,
    )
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
    const cutoff = lastCompressedAt !== undefined && lastCompressedAt.length > 0 ? lastCompressedAt : undefined
    const filtered = cutoff !== undefined ? archiveDigests.filter(item => item.at > cutoff) : archiveDigests
    const recentDigests = filtered.slice(-LAYER2_ARCHIVE_DIGEST_COUNT)
    if (recentDigests.length > 0) {
      lines.push(`### 已归档里程碑 (最近 ${recentDigests.length} 条；更多可调 search_history)`)
      for (const item of recentDigests) {
        lines.push(`- [${item.at.slice(0, 10)}][${item.kind}:${item.refId}] ${oneLine(item.line, 140)}`)
      }
    }
  }

  return lines.join('\n')
}

export function attachLiveBoardToPayload(boardText: string, payloadText: string): string {
  return `${payloadText}\n\n---\n${boardText}`
}
