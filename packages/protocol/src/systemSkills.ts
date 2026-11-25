/**
 * Starhive 内置系统 Skill（单一事实源，broker 自动注入到各引擎配置，Web 只读展示）。
 * 不写入用户的 agent-config.json，避免污染用户自定义 Skills 列表。
 */

export interface SystemSkillDefinition {
  id: string
  name: string
  description: string
  body: string
  /** 注入到 Claude / Codex / OpenCode 全局指令末尾的精简触发引导。 */
  instructionBrief: string
  /** 注入到 Antigravity（无独立 skills 目录）系统指令末尾的精简规范。 */
  agyInstructionBrief: string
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
  instructionBrief:
    '## Starhive Plan 规范（内置 skill：`starhive-plan`）\n' +
    '需要制定方案、设计文档或拆解多步骤执行计划时，按内置 skill `starhive-plan` 执行：' +
    '如当前模式有原生计划目录则沿用原生位置，否则写入当前会话专属目录 `$STARHIVE_PLAN_DIR`（方案写 `$STARHIVE_PLAN_FILE`，执行进度 checklist 写 `$STARHIVE_TASKS_FILE`，使用 `- [ ]` / `- [/]` / `- [x]` 并随每一步推进实时更新），勿在业务仓库遗留临时计划文件。',
  agyInstructionBrief:
    '## Starhive Plan 规范（内置 `starhive-plan`）\n' +
    '需要制定方案或拆解多步骤执行计划时：优先将方案文档（如 `implementation_plan.md`）与任务清单（`task.md`，使用 `- [ ]` / `- [/]` / `- [x]`）写入当前会话的原生 artifact 目录（`brain/<conversation-id>/`），或在执行每一步前后持续调用 `update_steps` 更新状态，Starhive 会实时读取并在「PLAN / 计划进度」面板展示计划文档与当前执行步骤；若需写入共享目录可使用 `$STARHIVE_PLAN_DIR`。',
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
4. **纠偏与联调收口**：
   - 若接口契约变更或用户提出修改意见，调用 \`send_to_subtask\` 向对应 Subtask 下达精确修正指令。
   - 在父 Task 宣布完成前，核对全部 Subtask 的验证结果、PR 与 CI 状态并在最终回复中汇总。

## 3. 作为 Subtask 执行时的硬性约束

当运行环境存在 \`$STARHIVE_SUBTASK_PARENT\`（表明当前自身就是由父 Task 派发的跨项目 Subtask）时：
- **禁止递归派发**：不得再次调用 \`create_subtask\`，避免循环依赖与任务扩散。
- **禁止反问终端用户**：Subtask 对用户严格只读；若遇到契约缺失或需求歧义，直接在当前轮输出里清晰列出待决问题与建议方案并结束本轮，由父 Task 汇总裁决后再下达下一步指令。
`,
  instructionBrief:
    '## Starhive 跨项目 Subtask 规范（内置 skill：`starhive-cross-task`）\n' +
    '当任务需要修改当前仓库以外的其他 Starhive 托管项目时，不要直接越界改其他目录，按内置 skill `starhive-cross-task` 调用 `starhive-tasks` MCP（`list_projects` / `create_subtask` / `list_subtasks` / `get_subtask_detail` / `send_to_subtask`）在目标项目创建并追踪只读 Subtask；若当前环境存在 `$STARHIVE_SUBTASK_PARENT`，禁止再创建 Subtask，遇歧义直接输出给父任务裁决。',
  agyInstructionBrief:
    '## Starhive 跨项目 Subtask 规范（内置 `starhive-cross-task`）\n' +
    '当改动涉及其他 Starhive 托管项目时，勿直接越界修改目标仓库，请使用内置 `starhive-tasks` MCP 的 `list_projects`、`create_subtask`、`list_subtasks`、`get_subtask_detail`、`send_to_subtask` 在目标项目创建严格只读 Subtask 并追踪进度；若处于 Subtask 上下文（存在 `$STARHIVE_SUBTASK_PARENT`），禁止再创建下级 Subtask，遇需求歧义直接写入结论交由父任务裁决。',
}

export const SYSTEM_SKILLS: readonly SystemSkillDefinition[] = [
  STARHIVE_PLAN_SKILL,
  STARHIVE_CROSS_TASK_SKILL,
]
