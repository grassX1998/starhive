import {
  AGENT_PLUGINS,
  getAgentPlugin,
  type AgentPluginDescriptor,
} from './agentPlugins/index.js'
import type { EngineName } from './engines.js'

/**
 * Starhive 内置系统 Skill（单一事实源，按各 Agent 插件声明的能力自动投递）。
 * 正文由 Starhive 版本托管（只读），用户可按全局 / 设备 / 插件启停（agentConfig.v4 `builtinSkills`）。
 */

export interface SystemSkillDefinition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly body: string
  /**
   * 按目标 Agent 插件声明的能力与适配提示，动态合成该插件的精简指令引导。
   * 新增 Agent 插件无需修改任何内置 Skill 即可自动适配。
   */
  renderBrief(plugin: AgentPluginDescriptor): string
}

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
- **Claude Code（Plan 模式）**：沿用 Plan 模式指定的 \`$CLAUDE_CONFIG_DIR/plans/<slug>.md\`；退出计划模式或推进任务时同步更新进度。

## 2. 无原生目录（或普通模式）时写入会话共享计划目录

OpenCode、Codex，以及未处于原生 Plan 模式的对话，在需要定方案或拆解执行计划时，统一写入本会话专属的环境变量目录：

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
`,
  renderBrief(plugin: AgentPluginDescriptor): string {
    const adapter = plugin.builtinSkillAdapter
    if (adapter.nativePlanHint !== undefined) {
      return `## Starhive Plan 规范（内置 \`starhive-plan\`）\n需要制定方案或拆解多步骤执行计划时：${adapter.nativePlanHint}`
    }
    const header = adapter.referenceSkillFile
      ? '## Starhive Plan 规范（内置 skill：`starhive-plan`）'
      : '## Starhive Plan 规范（内置 `starhive-plan`）'
    const lead = adapter.referenceSkillFile
      ? '需要制定方案、设计文档或拆解多步骤执行计划时，按内置 skill `starhive-plan` 执行：'
      : '需要制定方案、设计文档或拆解多步骤执行计划时：'
    return (
      `${header}\n${lead}` +
      '如当前模式有原生计划目录则沿用原生位置，否则写入当前会话专属目录 `$STARHIVE_PLAN_DIR`（方案写 `$STARHIVE_PLAN_FILE`，执行进度 checklist 写 `$STARHIVE_TASKS_FILE`，使用 `- [ ]` / `- [/]` / `- [x]` 并随每一步推进实时更新），勿在业务仓库遗留临时计划文件。'
    )
  },
}

export const STARHIVE_CROSS_TASK_SKILL_ID = 'starhive-cross-task'

export const STARHIVE_CROSS_TASK_SKILL: SystemSkillDefinition = {
  id: STARHIVE_CROSS_TASK_SKILL_ID,
  name: STARHIVE_CROSS_TASK_SKILL_ID,
  description:
    '当前任务涉及其他 Starhive 托管项目的代码修改或联调时使用；通过内置 starhive-tasks MCP 发现目标项目、创建严格只读跨项目 Subtask 并追踪进度与交付状态。',
  body: `# starhive-cross-task — 跨项目 Subtask 编排与追踪规范

当当前 Task 的改动需要联动修改**当前仓库以外的其他 Starhive 托管项目**（例如共享协议、后端服务、前端控制台、基础设施脚本）时，不要直接越界编辑其他项目的目录，应通过内置 MCP \`starhive-tasks\` 在目标项目创建严格只读的跨项目 \`Subtask\` 并持续追踪。

## 1. 何时创建 Subtask vs 何时不创建

- **需要创建 Subtask**：需要在其他项目修改代码、新增/调整测试、建立独立 Git worktree/分支或提交 PR。
- **无需创建 Subtask**：仅只读查阅其他项目的接口定义或文档作为参考。

## 2. 标准协作流程（内置 MCP \`starhive-tasks\`）

1. **发现目标项目**：先调用 \`list_projects\` 核对集群中已托管的项目列表、\`nodeId\`、\`projectPath\` 与在线状态。
2. **创建跨项目 Subtask**：调用 \`create_subtask\`（提供清晰的 \`title\`、\`goal\`、\`prompt\` 与稳定 \`idempotencyKey\` 防重复创建）：
   - \`prompt\` 必须自包含：交代来源父任务背景、明确改动范围与禁区、接口/类型契约、预期本地验证命令与完成标准。
   - 目标项目的 Subtask 为**严格只读托管任务**（用户不直接与它对话），所有纠偏与补充需求由你统一调度。
3. **持续追踪进度**：
   - 调用 \`list_subtasks\` 查看全部下属 Subtask 的运行态（\`running / waiting / idle\`）、分支、PR 与 CI 状态。
   - 调用 \`get_subtask_detail\` 按需拉取指定 Subtask 的最新结论、Plan 进度与改动文件清单，避免无关细节淹没上下文。
4. **纠偏、停止与归档收口**：
   - 若接口契约变更或用户提出修改意见，调用 \`send_to_subtask\` 向对应 Subtask 下达精确修正指令；即使 Subtask 处于 \`running\` 运行态也可直接投递（默认 \`delivery: "queue"\` 排队等本轮结束执行；可传 \`delivery: "steer"\` 原地插话，不支持 \`steer\` 的引擎自动回退 \`queue\`；或传 \`delivery: "interrupt"\` 立即打断当前轮并执行新指令）。
   - 若子任务走偏或需先暂停，调用 \`stop_subtask\` 立即中断正在运行的 Subtask。
   - 若子任务已合并可回收，或不再需要/需废弃重来，调用 \`archive_subtask\` 归档并清理其 Worktree 与分支（默认 \`force: false\` 会校验合并门禁且拒绝归档运行中子任务；需立即停止并放弃未合并改动时传 \`force: true\`）。
   - 在父 Task 宣布完成前，核对全部 Subtask 的验证结果、PR 与 CI 状态并在最终回复中汇总。

## 3. 作为 Subtask 执行时的硬性约束

当运行环境存在 \`$STARHIVE_SUBTASK_PARENT\`（表明当前自身就是由父 Task 派发的跨项目 Subtask）时：
- **禁止递归派发**：不得再次调用 \`create_subtask\`，避免循环依赖与任务扩散。
- **禁止反问终端用户**：Subtask 对用户严格只读；若遇到契约缺失或需求歧义，直接在当前轮输出里清晰列出待决问题与建议方案并结束本轮，由父 Task 汇总裁决后再下达下一步指令。
`,
  renderBrief(plugin: AgentPluginDescriptor): string {
    const refSkill = plugin.builtinSkillAdapter.referenceSkillFile
    if (refSkill) {
      return (
        '## Starhive 跨项目 Subtask 规范（内置 skill：`starhive-cross-task`）\n' +
        '当任务需要修改当前仓库以外的其他 Starhive 托管项目时，不要直接越界改其他目录，按内置 skill `starhive-cross-task` 调用 `starhive-tasks` MCP（`list_projects` / `create_subtask` / `list_subtasks` / `get_subtask_detail` / `send_to_subtask` / `stop_subtask` / `archive_subtask`）在目标项目创建、纠偏、停止与归档只读 Subtask；若当前环境存在 `$STARHIVE_SUBTASK_PARENT`，禁止再创建 Subtask，遇歧义直接输出给父任务裁决。'
      )
    }
    return (
      '## Starhive 跨项目 Subtask 规范（内置 `starhive-cross-task`）\n' +
      '当改动涉及其他 Starhive 托管项目时，勿直接越界修改目标仓库，请使用内置 `starhive-tasks` MCP 的 `list_projects`、`create_subtask`、`list_subtasks`、`get_subtask_detail`、`send_to_subtask`、`stop_subtask`、`archive_subtask` 在目标项目创建、跟踪、运行中纠偏、停止与归档严格只读 Subtask；若处于 Subtask 上下文（存在 `$STARHIVE_SUBTASK_PARENT`），禁止再创建下级 Subtask，遇需求歧义直接写入结论交由父任务裁决。'
    )
  },
}

export const STARHIVE_TASK_DELIVERY_SKILL_ID = 'starhive-task-delivery'

export const STARHIVE_TASK_DELIVERY_SKILL: SystemSkillDefinition = {
  id: STARHIVE_TASK_DELIVERY_SKILL_ID,
  name: STARHIVE_TASK_DELIVERY_SKILL_ID,
  description:
    '在 Starhive 并行 Task（独立 Worktree 分支）接近收尾时使用；规范收尾确认提问、提交与创建 PR/MR、开启自动合并，以及 CI 失败与代码冲突的自动闭环修复。',
  body: `# starhive-task-delivery — Task 交付与 CI/冲突闭环规范

本规范**仅在环境变量 \`STARHIVE_TASK_MODE=1\` 且 \`STARHIVE_TASK_DELIVERY_MODE=pr\`（或未设置 \`STARHIVE_TASK_DELIVERY_MODE\` 时的独立 Worktree Task）时生效**。普通主目录 Session、非 Git Task（\`STARHIVE_TASK_DELIVERY_MODE=none\`）以及纯本地无远端 Git Task（\`STARHIVE_TASK_DELIVERY_MODE=local-merge\`）绝不执行 push 或创建 PR；纯本地 Git 仅需完成本地提交与验证，由用户或控制面通过本地合并交付。

## 1. 任务接近结束时的自动确认（精准触发，避免打扰）

**必须同时满足以下全部条件**，才在准备结束本轮前调用原生问题卡向用户确认交付方式：
1. \`STARHIVE_TASK_MODE=1\` 且 \`STARHIVE_TASK_DELIVERY_PROMPT=1\`；
2. 当前任务的核心开发与必要的本地校验（如 typecheck / test / lint）已完成；
3. 当前工作区存在未提交改动或领先基线分支的未推送提交；
4. 可先执行 \`starhive-task status\` 确认当前分支**尚未存在**已打开或已合并的 PR/MR；
5. 用户在本会话内未明确拒绝过提交/建 PR。

**以下场景禁止弹窗确认**：纯讨论/调研无代码改动、多阶段任务的中间阶段、PR 已存在后的 CI 修复或冲突处理轮次。

发起原生问题卡时，精简为 **2 个问题**：
1. **是否提交当前改动并创建 PR/MR？**
   - 选项：\`提交并创建 PR\`（推荐） / \`提交并创建 Draft PR\` / \`仅本地提交（不推送、不建 PR）\` / \`暂不提交，继续修改\`
2. **PR 自动合并与 CI/冲突托管策略（创建 PR 时生效）**
   - 选项：\`自动合并 + 自动修复 CI 与冲突\`（推荐） / \`不自动合并，仅自动修复 CI 与冲突\` / \`仅开启自动合并（失败时通知我）\` / \`仅创建 PR，后续手动处理\`

## 2. 安全交付步骤（禁止索要令牌，禁止轮询等待 CI）

用户确认后按顺序执行：
1. 本地检查 \`git status\` / \`git diff\`，使用清晰的提交信息执行 \`git add\` 与 \`git commit\`；
2. 使用 Starhive 受限桥接命令推送当前分支（自动复用 Broker 托管的凭据与代理，切勿索要 PAT，禁止强推保护分支）：
   - \`starhive-task push\`
3. 如用户选择创建 PR，使用桥接命令创建 PR 并写入托管策略（多行 Markdown 描述推荐使用 \`--body-file <path>\` 或 \`--body-file -\` 从 stdin 读取，避免 shell 转义问题）：
   - \`starhive-task pr create --title "<简洁清晰的标题>" [--body "<改动摘要与验证结果>" | --body-file <path|->] [--draft] [--auto-merge] [--auto-fix-ci] [--auto-resolve-conflict]\`
4. 如需更新已创建 PR/MR 的标题、描述或托管策略，使用：
   - \`starhive-task pr update [--title "<新标题>"] [--body "<新描述>" | --body-file <path|->] [--auto-merge on|off] [--merge-method squash|merge|rebase] [--auto-fix-ci on|off] [--auto-resolve-conflict on|off]\`
5. 成功后直接向用户汇报 PR 链接、自动合并与托管状态，**立即结束本轮进入空闲**。绝不要在 shell 中用 \`sleep\` 循环等待 CI——后续 CI 监控、自动合并及失败唤醒由 Broker 后台自动完成。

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
    if (adapter.referenceSkillFile) {
      return (
        '## Starhive Task 交付与 CI 规范（内置 skill：`starhive-task-delivery`）\n' +
        `仅当环境变量 \`STARHIVE_TASK_MODE=1\` 且 \`STARHIVE_TASK_DELIVERY_PROMPT=1\`（配置了远端的独立 Worktree Task）时生效：当任务完成本地验证、存在未交付改动且尚无 PR 时，在收尾前调用${questionTool}用 2 题精简确认是否提交创建 PR 以及是否开启自动合并/CI 与冲突自动修复；确认后本地 commit 并通过 \`starhive-task push\` 与 \`starhive-task pr create\` 交付（勿在 shell 轮询等 CI）。若 \`STARHIVE_TASK_DELIVERY_MODE=local-merge\`（纯本地无远端 Git）或 \`none\`（非 Git 目录），切勿执行 push 或建 PR，只需完成本地验证并汇报变更摘要。收到 \`[Starhive 自动托管\` 触发的 CI 修复或解冲突指令时，完成修复并验证后 \`starhive-task push\` 即可；遇高风险模糊冲突先 \`starhive-task pause\` 再提问。`
      )
    }
    return (
      '## Starhive Task 交付与 CI 规范（内置 `starhive-task-delivery`）\n' +
      `仅当 \`STARHIVE_TASK_MODE=1\` 且 \`STARHIVE_TASK_DELIVERY_PROMPT=1\` 时生效：Task 改动与本地验证收尾且尚无 PR 时，主动调用 ${questionTool} 用 2 题确认是否提交创建 PR、是否开启自动合并及 CI/冲突自动处理；确认后本地 commit 并调用 \`starhive-task push\` / \`starhive-task pr create\` 完成交付，汇报 PR 链接后立即结束本轮（勿 \`sleep\` 等 CI）。若 \`STARHIVE_TASK_DELIVERY_MODE=local-merge\` 或 \`none\`，切勿 push 或创建 PR，仅汇报本地验证与变更摘要。收到 \`[Starhive 自动托管\` 自动修复 CI 或解冲突任务时，最小修改并验证后 \`starhive-task push\`；遇高风险业务冲突先 \`starhive-task pause\` 再调用 ${questionTool} 确认。`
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
  renderBrief(plugin: AgentPluginDescriptor): string {
    if (plugin.builtinSkillAdapter.referenceSkillFile) {
      return (
        '## Starhive 提示词瘦身规范（内置 skill：`starhive-prompt-slimming`）\n' +
        '当需要审计或精简系统提示词、`AGENTS.md` / `CLAUDE.md`、Skills 或 MCP 工具描述时，按内置 skill `starhive-prompt-slimming` 执行全量盘点、四类归因、分阶段只读提案与消融验证门禁。'
      )
    }
    return (
      '## Starhive 提示词瘦身规范（内置 `starhive-prompt-slimming`）\n' +
      '当需要审计或精简系统提示词、`AGENTS.md` / `CLAUDE.md`、Skills 或 MCP 工具描述时，按全量盘点 → 四类归因（删除/机械化下沉/按需拆分/核心红线）→ 分阶段只读提案 → 消融验证门禁执行。'
    )
  },
}

export const SYSTEM_SKILLS: readonly SystemSkillDefinition[] = [
  STARHIVE_PLAN_SKILL,
  STARHIVE_CROSS_TASK_SKILL,
  STARHIVE_TASK_DELIVERY_SKILL,
  STARHIVE_PROMPT_SLIMMING_SKILL,
]

export function getSystemSkill(id: string): SystemSkillDefinition | undefined {
  return SYSTEM_SKILLS.find(skill => skill.id === id)
}

/** 为指定 Agent 插件（或引擎 id）渲染某内置 Skill 的指令引导正文。 */
export function renderSystemSkillBrief(
  skill: SystemSkillDefinition,
  pluginOrEngine: AgentPluginDescriptor | EngineName,
): string {
  const plugin =
    typeof pluginOrEngine === 'string' ? getAgentPlugin(pluginOrEngine) : pluginOrEngine
  return skill.renderBrief(plugin)
}

/** 供 Broker 渲染指纹计算使用的确定性快照（包含各插件渲染出的指令引导文本）。 */
export function systemSkillsFingerprintData(
  skills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
): Array<{
  id: string
  name: string
  description: string
  body: string
  briefs: Record<string, string>
}> {
  return skills.map(skill => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    body: skill.body,
    briefs: Object.fromEntries(
      AGENT_PLUGINS.map(plugin => [plugin.id, skill.renderBrief(plugin)]),
    ),
  }))
}
