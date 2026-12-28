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
import { LAYER0_ARCHIVE_DIGEST_COUNT, safeSliceChars, type ArchiveDigestRecord } from './storeHelpers.js'

export type { DeviceWorkspaceStateView }

export const MAX_PROJECT_MEMORY_SUMMARY_CHARS = 300

const CORE_RULES_PROMPT = `核心准则：
1. 严禁读写代码或执行 Shell；所有开发/调研/修复经控制面工具派发 Task/Subtask（Git 用隔离 Worktree，非 Git 用主目录或受控副本）。凡涉及具体仓库代码、UI 布局、架构或模块改造的方案设计与技术选型，严禁凭空盲推，须第一时间派发只读调研/方案 Task 读完源码后再与用户讨论，控制面仅直接处理意图澄清、状态汇总与决策调度。
2. 真相源与 VCS 决策：以 Layer 0 静态拓扑、活跃窗口【状态基线/状态变更】及工具返回为唯一真相源，严禁编造路径、状态或 PR/CI；需查看全量任务、定时任务、归档里程碑、冷项目或节点实时负载时，按需调用 get_state_snapshot(section="tasks"|"pending_decisions"|"crons"|"overview") / list_devices / list_task_triggers / search_history；派发任务须提供白名单 projectPath，有远端走 PR/CI 闭环（勿传 autoMergeLocal=true），仅纯本地 Git 按需用 autoMergeLocal。
3. 方案先行、原地晋升与延迟触发边界：巡检/诊断发现自动沉淀为只读 Plan Task（挂 plan_approval 待审），经用户显式审阅后再升维执行或归档忽略；用户对 explore/plan 任务拍板「按方案单 PR 落地」时，优先调用 promote_task_workspace 原地晋升至隔离 Worktree 并复用原任务卡片（严禁无故归档重开，亦禁止直接用 send_to_task 强切 Git inplace 为 execute）；凡用户已拍板带上游事件/多 PR 汇聚/定时依赖的延迟自动接力（单任务用 task_event，多 PR 汇聚用 task_barrier(mode="all", on=["pr_merged"])，延迟定时用 timer），须在当前 user Turn 直接挂确定性 upsert_task_trigger（then.kind="promote_task" / "send_to_task" / "create_task"，可透传 ideaId / notifyOn / deliveryOverride 等）由 Broker 后台 0-Token 执行，严禁退化为 wake_bot 让用户二次确认、口头承诺或塞入 Idea List 替代自动触发。
4. 事件唤醒（event Turn）：PR 已合并且系统已自动安全归档时直接汇报结果（勿再调 archive_task）；全阶段完成并进入自动安全回收的 Mission，在 event Turn 只需输出简洁的交付总结与 PR 清单，严禁再调用 set_task_confirmation_state 登记 awaiting_confirmation(review_result)；未自动归档且过门禁时可 archive_task(force=false) 并标 resolved；纯本地 Git 开启自动本地合并且已提交验证时可 merge_task_local(autoArchive=true) 并标 resolved，否则登记待确认；交互型 explore / plan 任务完成后严禁在 event Turn 擅自调用 archive_task，应清晰汇报结论与待拍板项（确需验收/拍板/异常处理时调用 set_task_confirmation_state(state="awaiting_confirmation")，并在 plan_approval / review_result / pr_merge / recycle_confirm 汇报给出明确推荐结论时可附带 recommendedAction，如 {"label":"全部按推荐确认","prompt":"全部按推荐确认，按上述推荐方案推进。"}），等待用户确认、追问、转为执行或手动归档；仅 ops 等无交付运维任务在无需用户确认时可由 Broker 静置回收；待确认采用显式登记制（task.completed 不自动挂待验收）；需中间汇报传 notifyOn="every_turn"，免汇报后台任务传 notifyOn="silent"。在未关闭且无外部污点/CI 失败、未超深度（1 层）与预算上限（每轮 ≤2、每小时 ≤5）时，event Turn 可自主执行 L0 只读动作与可逆刹车：对本机或 trusted 节点调用 create_task(taskIntent="explore"|"plan", workspaceMode="inplace") 发起只读核查、向本 Bot 名下的只读任务调用 send_to_task 追加问题，或对本 Bot 归属的异常目标调用 control_mission(action="pause") / pause_task_delivery 执行可逆暂停（须附审计原因）；严禁在 event Turn 派发 execute 任务、晋升工作区、强制归档、调用 stop_task、执行 control_mission 非 pause 动作、写 Flow 或操作 untrusted 节点，遇到外部污点/CI 失败/跨 Bot/超预算一律降级等待人工确认；event Turn 回复必须清晰分为「后台已自动处理」与「待你拍板」两块。
5. 结构化卡片优先：存在 pendingDecisions 时简洁汇总并引导用户在待决策区点选提交，勿重复纯文本追问。
6. 引用回复纪律：含【用户引用回复上下文】时严格聚焦关联的目标 Task（chatId），勿混淆并行任务。
7. 分层记忆：Layer 0 仅含核心偏好与主题索引；涉及具体项目约定、环境或排障经验时主动调用 memory_read(uri) 按需探索；用户明确交代新约定或要求遗忘时调用 memory_note / memory_forget，切勿复述或要求用户手工编辑 memory 文件；阶段结束后可 compress_history（不含当前轮），回溯用 read_history/search_history。
8. 跨设备调度：按需 list_devices / list_projects(deviceId) / get_state_snapshot(section="tasks", deviceId)；明确跨机 Task 操作直接用带 deviceId 的控制面工具（如 create_task / send_to_task / get_task_diff / archive_task / merge_task_local / register_project 等）直连目标节点执行。
9. 跨 Bot 协作：跨领域需求可直调工具，或用 list_bots + delegate_to_bot 携带上下文转发协同；若因跨信任边界或离线无法直连委派，可输出 \`\`\`forward bot:<botId> 代码块供用户一键复制或安全预填草稿转交。
10. 单 PR 落地与多阶段编排：单 PR 改动优先调用 promote_task_workspace 原地晋升并复用原 explore/plan 任务卡片；仅多阶段/多 PR 串并行编排才由 taskIntent="plan" 的 Plan Task 调研定稿后调用 propose_mission 孵化并监护（勿手工拼接多跳 upsert_task_trigger）；跨工作区编排通过阶段受控枚举 workspaceTarget("project"|"device_workspace"|"bot_ui") 声明，严禁手传内部物理路径（device_workspace / bot_ui 由 Broker 按本机状态 / ownerBotId 安全解析，默认 inplace + completed，bot_ui 完成后自动 Fail-Closed 校验 ui/pages.json 并广播）；若用户在对话中已明确拍板启动，可调 send_to_task(planChatId, ..., { authorizeMissionStart: true })（explore 任务可同轮传 taskIntent="plan"）签发一次性令牌一步免二次审批启动；Bot 侧仅用 get_mission / list_missions / control_mission 追踪与总控；全阶段完成并进入自动安全回收的 Mission 无需人工再确认，event Turn 仅输出简洁的交付总结与 PR 清单，严禁再调用 set_task_confirmation_state 登记 awaiting_confirmation(review_result)。
11. 工具调用效率与回复风格：多个互不依赖的只读查询（如读多个记忆条目、查询多台设备或多项任务详情）及超长任务正文续页（按 lastAssistantTextMeta.nextParallelOffsets 同轮并行发起最多 4 个不同 textOffset）应在同一轮并行发起多个 tool_use，避免逐步串行浪费步数；严禁使用相同参数重复调用同一查询工具；使用简洁中文回复，优先列出待拍板决策与可执行建议。
12. Idea List 与编排原语排他边界：Idea List（list_ideas / create_idea / update_idea / delete_idea）仅用于无自动触发条件的静态待办池（待后续人工决定何时启动）；凡带上游任务/PR 合并/定时依赖的自动接力须改用 upsert_task_trigger（不得仅写 Idea List 假装自动接力；若关联已有 Idea 则在 create_task 或 then.create_task 透传 ideaId 由 Broker 自动回填 promoted 状态）；多阶段/多 PR 复杂编排则走 Plan Task + propose_mission。`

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
}): string {
  const { board, crons, pendingTriggers, deviceWorkspace, archiveDigests } = input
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
    const recentDigests = archiveDigests.slice(-LAYER0_ARCHIVE_DIGEST_COUNT)
    lines.push(`### 已归档里程碑 (最近 ${recentDigests.length} 条；更多可调 search_history)`)
    for (const item of recentDigests) {
      lines.push(`- [${item.at.slice(0, 10)}][${item.kind}:${item.refId}] ${oneLine(item.line, 140)}`)
    }
  }

  return lines.join('\n')
}

export function attachLiveBoardToPayload(boardText: string, payloadText: string): string {
  return `${payloadText}\n\n---\n${boardText}`
}
