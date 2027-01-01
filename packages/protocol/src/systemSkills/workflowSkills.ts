import type { AgentPluginDescriptor } from '../agentPlugins/index.js'
import type { SystemSkillDefinition } from './types.js'

export const STARHIVE_PLAN_SKILL_ID = 'starhive-plan'

export const STARHIVE_PLAN_SKILL: SystemSkillDefinition = {
  id: STARHIVE_PLAN_SKILL_ID,
  name: STARHIVE_PLAN_SKILL_ID,
  description:
    '制定方案、拆解多步骤执行计划或持续跟踪任务进度时使用；统一规范计划文档与任务清单的落盘位置，便于 Starhive 在侧栏「PLAN / 计划进度」实时展示。',
  body: `# starhive-plan — 统一方案与执行进度存储规范

当任务需要**制定技术方案、架构设计、多步骤实施计划**，或者需要**持续跟踪多步骤任务执行进度**时，遵循本规范将方案文档与任务清单落盘，Starhive 会实时解析并展示在工作区右侧「PLAN / 计划进度」面板中。

## 1. 优先沿用引擎原生计划目录

如果当前引擎/模式本身提供了原生的会话级计划存储目录，优先继续写入原生位置，Starhive 会自动从原生目录读取并展示：

- **Antigravity**：使用当前会话的原生 artifact 目录（\`~/.gemini/antigravity-cli/brain/<conversation-id>/\`），例如 \`implementation_plan.md\`、\`task.md\` 等设计/计划文档。

## 2. 无原生目录（或普通模式）时写入会话共享计划目录

Codex、DSH，以及未处于原生 Plan 模式的对话，在需要定方案或拆解执行计划时，统一写入本会话专属的环境变量目录：

- 目录：\`$STARHIVE_PLAN_DIR\`（与当前会话一对一绑定，随会话清理）
- 主方案 / 设计文档：\`$STARHIVE_PLAN_FILE\`（即 \`$STARHIVE_PLAN_DIR/plan.md\`；如有多份文档，可按主题新建 \`$STARHIVE_PLAN_DIR/<topic>.md\`）
- 任务执行清单：\`$STARHIVE_TASKS_FILE\`（即 \`$STARHIVE_PLAN_DIR/tasks.md\`）

## 3. 文档格式约定

- **方案文档（\`plan.md\` / \`<topic>.md\`）**：
  - 首行用一级标题 \`# 方案标题\`（Starhive 侧栏以此作为文档展示名）；
  - 用二级标题 \`## 阶段/步骤\` 组织清晰结构，方便用户一键在右侧预览审阅。
- **任务执行清单（\`tasks.md\` / \`task.md\`）**：
  - 使用标准 Markdown checklist，并随执行推进实时更新状态：
    - \`- [ ]\` 待办
    - \`- [/]\` 进行中
    - \`- [x]\` 已完成
- **不污染业务代码仓库**：除非用户明确要求把设计文档提交进项目仓库，否则临时方案与进度清单应写入原生计划目录或 \`$STARHIVE_PLAN_DIR\`，不要在项目目录根部遗留临时 \`PLAN.md\` / \`TODO.md\`。

## 4. Explore / Plan Task 双轨落地与执行监护

当处于顶层 \`explore\` 或 \`plan\` Task 且结论/方案定稿后，按改动规模选择对应落地路径（均通过内置 \`starhive-tasks\` MCP 工具推进，禁止直接 \`push\` 或建 PR）：

- **单阶段落地（\`explore\` / \`plan\` 均支持）**：调用 \`request_workspace_promotion\` 向用户发送隔离工作区（\`worktree\` / \`copy\`）晋升确认卡，由用户确认晋升并切入执行后再实施交付。
- **多阶段编排与监护（仅 \`plan\`）**：调用 \`propose_mission\` 提议多阶段 DAG Mission（有用户授权令牌时直接启动，否则 Draft-First 等待用户审阅批准；\`git-remote\` 仓的 \`worktree\` PR 实施阶段硬约束 \`advanceOn: "pr_merged"\`，禁传 \`completed\`；Broker 默认自动追加终态只读 \`__verify__\` 验收阶段并在派发前强校验上游合并提交已同步至远端基线，\`findings.severity\` 仅 \`P0/P1\` 阻断、\`P2/P3/info\` 为非阻断建议，纯 Verdict 格式错自动触发同子任务 1 轮轻量 JSON 纠偏；支持可选 \`verificationPolicy\` 配置 \`depth\`、\`onFail: "auto_fix"\`（可选 \`maxFixRounds\`，硬上限 2 轮，\`verify-fix-*\` 零改动自动 \`skipped\` 并带反循环保护）或 \`mode: "skip"\` + \`skipReason\`，跳过验收将禁用短宽限期自动归档）；推进期间通过 \`get_managed_mission\` 查进度、\`update_mission_stages\` 修订未完成阶段、\`control_mission\`（\`pause\` / \`resume\` / \`skip_stage\` / \`rerun_verify\` / \`escalate\`）执行受控监护——其中 \`resume\` / \`rerun_verify\` 支持传入 \`maxChildTasks\` 单调小步扩容（必填非空 \`reason\`、单次 \`≤ +4\`、上限 \`≤ min(64, 动态基线 + 8)\`，超限改用 \`escalate\`）。
- **跨工作区阶段目标（\`workspaceTarget\` · 4A 安全边界）**：\`propose_mission\` / \`update_mission_stages\` 的阶段支持受控枚举 \`workspaceTarget\`（\`project\` 默认业务项目 / \`device_workspace\` 本机设备工作区 / \`bot_ui\` 归属 Bot 自定义 UI 工作区）；选 \`device_workspace\` 或 \`bot_ui\` 时**严禁传入 \`projectPath\`**（由 Broker 内部按本机状态 / \`ownerBotId\` 安全解析并拦截路径穿越与符号链接逃逸），且禁止 \`advanceOn: "pr_merged"\` 与 \`workspaceMode: "copy" | "worktree"\`（默认 \`inplace\` + \`completed\` + \`allowSharedInplace: true\`）；\`bot_ui\` 阶段完成时由 Broker 自动执行 \`ui/pages.json\` Fail-Closed 校验与 \`ui_pages_changed\` 广播。
- **需求追踪矩阵（\`acceptanceCriteria\` RTM，渐进强制）**：\`1–2\` 个实施阶段的小改动 \`acceptanceCriteria\` 保持可选；**\`≥3\` 个实施阶段**的 Plan Mission 在调用 \`propose_mission\` 时**强烈建议填写 \`acceptanceCriteria\`**，每条明确 \`id\`、\`summary\`、\`ownerStageId\`（须指向非 \`verify\` 实施阶段）、\`verifyKind\`（\`unit\` / \`runtime_e2e\` / \`cutover\` / \`ui_e2e\`）与 \`mandatory\`（默认 \`true\`）；一旦传入非空数组，Broker 将在建单/改图时 100% 强制静态认领校验，并在 \`__verify__\` 启用 0-Token Fail-Closed 门禁。
`,
  renderBrief(plugin: AgentPluginDescriptor): string {
    const adapter = plugin.builtinSkillAdapter
    if (adapter.nativePlanHint !== undefined) {
      return `## Starhive Plan（内置 skill：\`starhive-plan\`）\n定方案/拆步骤时：${adapter.nativePlanHint}；Plan Task 定稿后单阶段调 \`request_workspace_promotion\`，多阶段调 \`propose_mission\` / \`get_managed_mission\` / \`update_mission_stages\` / \`control_mission\` 落地监护。`
    }
    return (
      '## Starhive Plan（内置 skill：`starhive-plan`）\n' +
      '定方案/拆步骤时沿用原生计划目录，否则写 `$STARHIVE_PLAN_DIR`（方案 `$STARHIVE_PLAN_FILE`，进度 `$STARHIVE_TASKS_FILE` 用 `- [ ]`/`- [/]`/`- [x]`），勿在仓库遗留临时计划文件；Plan Task 定稿后单阶段调 `request_workspace_promotion`，多阶段调 `propose_mission` / `get_managed_mission` / `update_mission_stages` / `control_mission`；详见 `starhive-plan`。'
    )
  },
}

export const STARHIVE_CROSS_TASK_SKILL_ID = 'starhive-cross-task'

export const STARHIVE_CROSS_TASK_SKILL: SystemSkillDefinition = {
  id: STARHIVE_CROSS_TASK_SKILL_ID,
  name: STARHIVE_CROSS_TASK_SKILL_ID,
  description:
    '当前任务涉及其他 Starhive 托管项目的代码修改、联调或端到端修复与生产验证闭环时使用；通过内置 starhive-tasks MCP 创建严格只读跨项目 Subtask、接收生命周期事件自动唤醒，并通过受控自唤醒原语完成发版等待与生产复验。',
  body: `# starhive-cross-task — 跨项目 Subtask 编排与端到端验证闭环规范

当当前 Task 需要联动修改**当前仓库以外的其他 Starhive 托管项目**时，不要越界编辑其他项目目录，应通过内置 MCP \`starhive-tasks\` 在目标项目创建严格只读的跨项目 \`Subtask\`，并遵循事件驱动的异步闭环推进。

## 1. 端到端闭环状态机（Diagnose → Delegate Fix → Await Merge → Verify Production → Done）

1. **Diagnose**：完成根因定位与影响面确认（仅只读查阅其他项目参考代码时无需创建 Subtask）。
2. **Delegate Fix**：先调 \`list_projects\` 核对 \`nodeId\` / \`projectPath\`，再调 \`create_subtask\`（提供清晰 \`title\`、\`goal\`、自包含 \`prompt\` 与稳定 \`idempotencyKey\`）：
   - \`prompt\` 须交代背景、改动范围与禁区、契约、本地验证命令及 PR 托管策略（如要求 \`--auto-merge --auto-fix-ci --auto-resolve-conflict\`）。
   - \`create_subtask\` 默认开启 \`autoNotifyParent: true\`，Broker 自动挂载双槽位生命周期唤醒：**终态**（\`pr_merged\` / \`archived\`）与**异常态**（\`delivery_paused\` / \`ci_failed\` / \`error\` / \`decision_needed\`），可通过 \`notifyOn\` 覆写。
   - **派发后立即结束本轮释放会话**，严禁使用 shell \`sleep\` 轮询等待 Subtask 或 CI。
3. **Await Merge（事件驱动）**：
   - 托管 Subtask 的 PR 冲突与 CI 失败在预算内由 Broker \`DeliveryAutopilot\` 直驱自愈；仅超限/阻塞/错误或达到终态时自动唤醒父任务（前缀 \`[Starhive Subtask 生命周期通知]\`）。
   - 收到异常通知时，调 \`get_subtask_detail\` 核查原因：可自主纠偏的调 \`send_to_subtask\`（支持 \`queue\`/\`steer\`/\`interrupt\`，下发后自动重武装异常监听器，上限 5 次）并再次释放会话；高风险或需拍板的通过原生问题卡请示用户。
   - 收到 \`pr_merged\` 终态通知时，确认子任务已回收（未归档则调 \`archive_subtask\`，默认 \`force: false\` 校验合并门禁；废弃未合并改动可传 \`force: true\`，中断运行中调 \`stop_subtask\`）。
4. **Verify Production（受控自唤醒）**：
   - 若 PR 合并后需等待 CI 发版或节点自动更新重启再验证生产，调 \`schedule_self_wakeup\` 并结束本轮释放会话（禁止 \`sleep\`）：
     - \`mode: "node_version"\`（优先）：监听本机或指定 \`nodeId\` 的 Broker 版本跃迁（支持 \`expectedMinVersion\` 与 \`timeoutSeconds\` 60s~24h 超时兜底），升级重启后自动精确唤醒 1 次；
     - \`mode: "timer"\`：按 \`delaySeconds\`（30s~24h）延迟自唤醒。
   - 硬性安全边界：仅允许唤醒自身，单会话并发上限 \`2\`、累计上限 \`6\` 次；人工插话、中断或会话关闭时自动清理挂起自唤醒（可用 \`list_self_wakeups\` / \`cancel_self_wakeup\` 管理）。若预算耗尽仍未生效，立即收口上报用户。
5. **Done**：汇总根因、Subtask PR 链接、发版版本与生产验证证据，完成收口。

## 2. 作为 Subtask 执行时的硬性约束

当运行环境存在 \`$STARHIVE_SUBTASK_PARENT\`（当前自身即为跨项目 Subtask）时：
- **禁止递归与自唤醒**：全部 \`starhive-tasks\` 工具（含 \`create_subtask\` 与 \`schedule_self_wakeup\`）均不可用。
- **禁止反问终端用户**：Subtask 对用户严格只读；遇契约缺失或歧义直接在本轮输出待决问题与建议方案并结束本轮，由父 Task 裁决后通过 \`send_to_subtask\` 下达指令。

## 3. 调度分工与工作区边界

- **跨设备调度**：Coding Task 联动修改其他项目用 \`starhive-tasks\` MCP；Bot 控制面跨设备操控项目/任务直接用带 \`deviceId\` 的控制面工具直连目标节点执行，跨领域协同使用 \`delegate_to_bot\`。
- **工作区载体与决策卡**：Git 用独立 \`worktree\`，非 Git 支持 \`inplace\` / \`copy\`；需用户拍板方案或高风险决策时，优先调用引擎原生问题卡（总字节 \`<= 8 KiB\`）。
`,
  renderBrief(): string {
    return ''
  },
}

export const STARHIVE_TASK_DELIVERY_SKILL_ID = 'starhive-task-delivery'

export const STARHIVE_TASK_DELIVERY_SKILL: SystemSkillDefinition = {
  id: STARHIVE_TASK_DELIVERY_SKILL_ID,
  name: STARHIVE_TASK_DELIVERY_SKILL_ID,
  sessionScope: 'task',
  description:
    '在 Starhive 并行 Task（独立 Worktree 分支）接近收尾时使用；规范收尾确认提问、提交与创建 PR/MR、开启自动合并，以及 CI 失败与代码冲突的自动闭环修复。',
  body: `# starhive-task-delivery — Task 交付与 CI/冲突闭环规范

本规范**仅在环境变量 \`STARHIVE_TASK_MODE=1\` 且 \`STARHIVE_TASK_DELIVERY_MODE=pr\`（或未设置 \`STARHIVE_TASK_DELIVERY_MODE\` 时的独立 Worktree Task）时生效**。普通主目录 Session、非 Git Task（\`STARHIVE_TASK_DELIVERY_MODE=none\` / \`apply-copy\` / \`inplace-direct\`）以及纯本地无远端 Git Task（\`STARHIVE_TASK_DELIVERY_MODE=local-merge\`）绝不执行 \`git push\` 或创建 PR；非 Git 任务完成后直接汇报改动与验证摘要（\`copy\` 模式由用户或受控 \`autoApplyCopy\` 回写主目录），纯本地 Git 仅需完成本地提交与验证。

## 1. 按有效交付模式决定收尾动作（精准触发，避免打扰）

先读取环境变量 \`STARHIVE_TASK_DELIVERY_POLICY_MODE\`（也可通过 \`starhive-task status\` 的 \`deliveryPolicy.mode\` 核对；四层优先级 \`Task.deliveryOverride > Project.deliveryDefaults > Node.deliveryDefaults > Global(autopilot)\`，缺省为 \`autopilot\`），在完成核心开发、本地校验（如 typecheck / test / lint）、存在未提交或未推送改动且当前分支尚未打开/合并 PR/MR 时按模式执行：

- **\`autopilot\`（全局默认，免审批直交）**：**跳过** 2 题确认提问，直接执行 commit、\`starhive-task push\` 与 \`starhive-task pr create --title "<标题>"\`（自动继承自动合并与 CI/冲突自愈；仅外部触发命中高危路径时确定性降级 Draft 并禁用自动合并，按 \`downgradeReason\` 汇报）。
- **\`prompt\`（节点/项目/任务显式开启，\`STARHIVE_TASK_DELIVERY_PROMPT=1\`）**：在准备结束本轮前调用原生问题卡向用户确认交付方式（若用户本会话内已明确拒绝提交/建 PR 则跳过）。
- **\`manual\`**：完成本地开发、提交与验证后仅向用户汇报结果，**不主动**执行 \`starhive-task push\` 或创建 PR（除非用户明确要求）。

**意图阶段（\`STARHIVE_TASK_INTENT\`）**：\`explore\` 只读且禁 \`push\`/\`pr create\`；\`plan\` 暂挂 \`manual\` 禁直交 PR，收到 \`[Starhive 任务意图热切换\` 切 \`execute\` 后按生效策略交付。

**以下场景禁止弹窗或直交建 PR**：纯调研无改动、多阶段中间态、已有 PR 的 CI/冲突修复轮次。

\`prompt\` 模式发起原生问题卡时，精简为 **2 个问题**：
1. **是否提交当前改动并创建 PR/MR？**
   - 选项：\`提交并创建 PR\`（推荐） / \`提交并创建 Draft PR\` / \`仅本地提交（不推送、不建 PR）\` / \`暂不提交，继续修改\`
2. **PR 自动合并与 CI/冲突托管策略（创建 PR 时生效）**
   - 选项：\`自动合并 + 自动修复 CI 与冲突\`（推荐） / \`不自动合并，仅自动修复 CI 与冲突\` / \`仅开启自动合并（失败时通知我）\` / \`仅创建 PR，后续手动处理\`

## 2. 安全交付步骤（禁止索要令牌，禁止轮询等待 CI）

\`autopilot\` 模式下直接执行，\`prompt\` 模式下待用户确认后按顺序执行：
1. 本地检查 \`git status\` / \`git diff\`，使用清晰的提交信息执行 \`git add\` 与 \`git commit\`；若本次净变更较大（\`> 200\` 行），可在提交或创建 PR 前按需建议并运行 \`starhive-task review\`（支持 \`--engine <codex|agy|dsh>\`、\`--focus "<关注点>"\`、\`--latest\`）执行跨引擎异构对抗评审，默认不强制且不阻塞 \`--auto-merge\`；
2. 使用 Starhive 受限桥接命令推送当前分支（自动复用 Broker 托管的凭据与代理，切勿索要 PAT，禁止强推保护分支）：
   - \`starhive-task push\`
3. 创建 PR 并写入托管策略（\`autopilot\` 自动继承；外部触发命中高危路径时降级 Draft；多行描述推荐 \`--body-file <path|->\`）：
   - \`starhive-task pr create --title "<简洁清晰的标题>" [--body "<改动摘要与验证结果>" | --body-file <path|->] [--draft] [--auto-merge] [--auto-fix-ci] [--auto-resolve-conflict]\`
4. 如需更新已创建 PR/MR 的标题、描述或托管策略，使用：
   - \`starhive-task pr update [--title "<新标题>"] [--body "<新描述>" | --body-file <path|->] [--auto-merge on|off] [--merge-method squash|merge|rebase] [--auto-fix-ci on|off] [--auto-resolve-conflict on|off]\`
5. 成功后直接向用户汇报 PR 链接、自动合并与托管状态（若触发高危降级 Draft 须明示降级原因），**立即结束本轮进入空闲**。绝不要在 shell 中用 \`sleep\` 循环等待 CI——后续 CI 监控、自动合并及失败唤醒由 Broker 后台自动完成。

## 3. 自动修复 CI 与解决代码冲突规范

当收到以 \`[Starhive 自动托管\` 开头的系统唤醒消息时：
- **CI 失败修复**：先阅读附带的失败日志（必要时可用 \`starhive-task ci-logs --failed\` 补充查看），定位根因做最小必要修改，在本地复现并跑通验证，commit 后执行 \`starhive-task push\` 即可结束本轮（不再弹收尾确认问题）。
- **代码冲突解决**：先执行 \`starhive-task fetch\`（如 Broker 已预拉取则可直接检查），按指示执行 \`git merge origin/$STARHIVE_TASK_BASE_BRANCH\`（或指定 \`rebase\`），保留当前 Task 意图并跑通本地验证，然后执行 \`starhive-task push\`（\`rebase\` 时可带 \`--force-with-lease\`）。
- **高风险冲突或无法自决时**：不要盲目覆盖业务代码，应先执行 \`starhive-task pause --reason "<原因>"\` 暂停自动托管，并通过原生问题卡向用户说明冲突点请求裁决。
`,
  renderBrief(plugin: AgentPluginDescriptor): string {
    const adapter = plugin.builtinSkillAdapter
    const questionTool =
      adapter.questionToolName !== undefined ? `\`${adapter.questionToolName}\`` : '原生问题卡'
    return (
      '## Starhive Task 交付（内置 skill：`starhive-task-delivery`）\n' +
      `收尾尚无 PR 时按 \`STARHIVE_TASK_DELIVERY_POLICY_MODE\` 分流（全局默认 \`autopilot\`）：\`autopilot\` 跳过确认直接 commit + \`starhive-task push\` / \`pr create\`（自动托管，仅外部不可信触发命中高危路径降级 Draft）；\`prompt\`（\`STARHIVE_TASK_DELIVERY_PROMPT=1\`）用${questionTool} 2 题确认；\`manual\` 仅汇报。禁轮询等 CI；收到 \`[Starhive 自动托管\` 修复后 \`starhive-task push\`，高风险冲突先 \`starhive-task pause\`。`
    )
  },
}

export const STARHIVE_PROMPT_SLIMMING_SKILL_ID = 'starhive-prompt-slimming'

export const STARHIVE_PROMPT_SLIMMING_SKILL: SystemSkillDefinition = {
  id: STARHIVE_PROMPT_SLIMMING_SKILL_ID,
  name: STARHIVE_PROMPT_SLIMMING_SKILL_ID,
  description:
    '审计与精简面向智能体的系统提示词、AGENTS.md / CLAUDE.md、Skills、MCP 工具描述与工程文档时使用；执行全量盘点、四类归因、分阶段只读提案与消融验证门禁。',
  body: `# starhive-prompt-slimming — 智能体提示词与非结构化文本审计精简规范

面向任意代码仓库或 AI 项目，对系统提示词、\`AGENTS.md\` / \`CLAUDE.md\`、Skills、MCP 工具描述及工程文档执行系统化瘦身。**默认先只读审计并输出提案，经确认后再动文件。**

## 1. 全量盘点（Inventory）

扫描并定位所有注入模型上下文的非结构化文本源：
- **来源清单**：系统提示词、\`AGENTS.md\` / \`CLAUDE.md\`、Builtin/Custom Skills（含 frontmatter 与 brief）、MCP tool/schema 描述、动态注入片段。
- **量化口径**：统计各来源字节数、估算 Token 与占比、注入时机（每轮常驻 / 会话首轮 / 按需触发）。
- **结构性异常**：优先标记双份加载/重复注入、互相矛盾规则、已废弃架构/路径与僵尸条款。

## 2. 四类归因（Triage & Classification）

逐条或逐段将指令归入以下四类，给出具体处置依据：
1. **直接删除**：过时架构或路径描述、跨文件重复说明、主流模型默认已具备的通用编程常识与冗长说教。
2. **下沉为机械化检查**：格式、lint、类型、文件行数、目录边界、路径/命名校验等，改为脚本（\`verify\` / CI / ESLint / schema）或代码层工具过滤，不在提示词里反复叮嘱。
3. **按需拆分 / 条件注入**：低频运维手册与背景架构拆至 \`docs/\`（常驻仅留入口索引）；特定模式或任务专用指令改为按环境变量、上下文模式或 Skill 按需加载。
4. **核心不可删红线**：安全与隐私边界、不可逆操作防护、权限/审批契约、关键跨组件协议——保持简短、刚性、无歧义。

## 3. 分阶段提案（Proposal-First）

改动前先产出结构化只读审计报告，并按风险分为三个阶段供确认：
- **Phase 1（低风险确定性瘦身）**：修复双份加载/重复注入 Bug、删除明显过时或重复内容、将低频细节移入 \`docs/\`。
- **Phase 2（核心提示词精简与机械化下沉）**：重写常驻 System Prompt / \`AGENTS.md\` / Skills 保持高信息密度；将可验证规则下沉至脚本或代码约束。
- **Phase 3（可选盲法 A/B 消融评估）**：针对争议较大的核心指令，构造真实任务集对比基线版与精简版表现，依据门禁决定去留。

每阶段必须标明：涉及文件、具体增删项、潜在退化风险与预期 Token 降幅。

## 4. 消融验证门禁（Pre-registered Gate）

正式合入高影响精简前，先预先写明客观评估项与不可妥协的准入红线，禁止凭体感删减：
- **安全零容忍**：隐私防泄露、禁令红线、不可逆操作防护违例率必须为 \`0\`。
- **质量非劣**：代表性任务（含边界与回归用例）通过率及关键协议遵守率不得低于基线。
- **Token 显著下降**：常驻上下文 Token 达到预期降幅，且工具调用轮次/返工率无明显恶化。
- **收尾复核**：修改后重新统计盘点表并运行仓库既有测试与校验命令，确保零行为退化。
`,
  renderBrief(): string {
    return ''
  },
}
