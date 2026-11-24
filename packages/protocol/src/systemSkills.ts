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

export const SYSTEM_SKILLS: readonly SystemSkillDefinition[] = [STARHIVE_PLAN_SKILL]
