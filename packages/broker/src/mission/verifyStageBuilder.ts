import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  MAX_MISSION_STAGES,
  MISSION_VERIFY_STAGE_ID,
  type MissionAcceptanceCriterion,
  type MissionLedger,
  type MissionStage,
  type MissionStageInput,
  type MissionVerificationPolicy,
  type MissionVerifyTier,
  type ProjectVcsKind,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import { buildCreateStageTaskInput } from './contextBuilder.js'
import type { CreateMissionStageTaskInput } from './types.js'
import { classifyChangedFiles, isUiOrInteractionPath } from './verifyFileClassifier.js'

export const DEFAULT_VERIFY_STAGE_TITLE = '自动测试与方案验收'
export const DEFAULT_VERIFY_STAGE_DESCRIPTION =
  '基于全部已合并改动在只读隔离环境执行分层测试、契约核验与结构化裁决'
export const DEFAULT_VERIFY_STAGE_PROMPT =
  '对本次 Mission 的全部已合并实施改动执行端到端测试验收、契约核验与架构 Review，并输出结构化验收裁决。'

const MAX_VERIFY_PROMPT_FILES = 60
const MAX_PLAN_DOCS = 8

/** 判断阶段是否为终态自动验收阶段。 */
export function isVerifyMissionStage(stage: Pick<MissionStage, 'kind'> | Pick<MissionStageInput, 'kind'>): boolean {
  return stage.kind === 'verify'
}

/** 找出实施阶段子图中的所有叶节点 ID（不被任何其他实施阶段依赖的阶段，按原顺序返回）。 */
export function findExecuteLeafStageIds(
  stages: ReadonlyArray<Pick<MissionStageInput, 'id' | 'kind' | 'dependsOn'>>,
): string[] {
  const executeStages = stages.filter(s => !isVerifyMissionStage(s))
  if (executeStages.length === 0) return []
  const referenced = new Set<string>()
  for (const stage of executeStages) {
    for (const dep of stage.dependsOn ?? []) {
      referenced.add(dep)
    }
  }
  const leaves = executeStages.filter(s => !referenced.has(s.id)).map(s => s.id)
  return leaves.length > 0 ? leaves : executeStages.map(s => s.id)
}

/**
 * 建账本时确定性确保终态验收节点存在并规范化：
 * - 显式 `verificationPolicy.mode === 'skip'` 时校验 `skipReason` 非空并跳过追加；
 * - 若 Plan 已声明 `kind: 'verify'` 阶段，规范化其 `advanceOn: 'completed'` 与 `dependsOn`（补齐未覆盖的实施叶节点）；
 * - 若 Plan 未声明 `kind: 'verify'` 阶段，自动追加 `id: '__verify__'` 终态汇合验收节点。
 */
export function ensureVerificationStage(input: {
  stages: readonly MissionStageInput[]
  verificationPolicy?: MissionVerificationPolicy
  primaryProjectPath?: string
}): MissionStageInput[] {
  const { stages, verificationPolicy, primaryProjectPath } = input
  if (verificationPolicy?.mode === 'skip') {
    if (
      verificationPolicy.skipReason === undefined ||
      verificationPolicy.skipReason.trim().length === 0
    ) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        '跳过自动验收（verificationPolicy.mode="skip"）时必须提供非空的 skipReason',
      )
    }
    return [...stages]
  }

  const executeLeafIds = findExecuteLeafStageIds(stages)
  const hasExplicitVerify = stages.some(isVerifyMissionStage)

  if (hasExplicitVerify) {
    return stages.map(stage => {
      if (!isVerifyMissionStage(stage)) return stage
      const existingDeps = stage.dependsOn ?? []
      const mergedDeps =
        existingDeps.length === 0
          ? [...executeLeafIds]
          : [
              ...existingDeps,
              ...executeLeafIds.filter(id => id !== stage.id && !existingDeps.includes(id)),
            ]
      return {
        ...stage,
        kind: 'verify',
        advanceOn: 'completed',
        dependsOn: mergedDeps,
        workspaceMode: 'auto',
      }
    })
  }

  if (stages.length >= MAX_MISSION_STAGES) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Mission 阶段数量已达上限 (${MAX_MISSION_STAGES})，无法自动追加终态验收阶段；请缩减实施阶段数或显式声明 verificationPolicy.mode="skip"`,
    )
  }

  const verifyProjectPath = primaryProjectPath ?? stages[0]?.projectPath
  if (verifyProjectPath === undefined) {
    return [...stages]
  }

  const verifyStage: MissionStageInput = {
    id: MISSION_VERIFY_STAGE_ID,
    kind: 'verify',
    title: DEFAULT_VERIFY_STAGE_TITLE,
    description: DEFAULT_VERIFY_STAGE_DESCRIPTION,
    prompt: DEFAULT_VERIFY_STAGE_PROMPT,
    projectPath: verifyProjectPath,
    dependsOn: executeLeafIds,
    advanceOn: 'completed',
    workspaceMode: 'auto',
  }

  return [...stages, verifyStage]
}

/**
 * `update_mission_stages` 动态改图前同步刷新未开始 `__verify__` 节点的依赖：
 * - 跳过验收模式（`mode === 'skip'`）不干预；
 * - 若原账本存在未开始的 `__verify__` 节点，即使本次改图省略了该节点也会自动保留并把 `dependsOn` 对齐最新实施叶节点；
 * - 若本次改图显式包含未开始的 `__verify__` 或 `kind: 'verify'` 节点，同样刷新其 `dependsOn` 与 `advanceOn: 'completed'`。
 */
export function syncVerifyStageOnUpdate(input: {
  existingStages: readonly MissionStage[]
  incomingStages: readonly MissionStageInput[]
  verificationPolicy?: MissionVerificationPolicy
}): MissionStageInput[] {
  const { existingStages, incomingStages, verificationPolicy } = input
  if (verificationPolicy?.mode === 'skip') {
    return [...incomingStages]
  }

  const existingById = new Map<string, MissionStage>(existingStages.map(s => [s.id, s]))
  const executeLeafIds = findExecuteLeafStageIds(incomingStages)
  const hasIncomingVerify = incomingStages.some(isVerifyMissionStage)

  if (hasIncomingVerify) {
    return incomingStages.map(stage => {
      if (!isVerifyMissionStage(stage)) return stage
      const existing = existingById.get(stage.id)
      // 已经运行/完成的验收阶段不可篡改，交由 stageUpdateGuard 校验
      if (existing !== undefined && existing.status !== 'pending' && existing.status !== 'failed') {
        return stage
      }
      const nextDeps =
        stage.id === MISSION_VERIFY_STAGE_ID
          ? [...executeLeafIds]
          : (stage.dependsOn ?? []).length === 0
            ? [...executeLeafIds]
            : [
                ...(stage.dependsOn ?? []),
                ...executeLeafIds.filter(
                  id => id !== stage.id && !(stage.dependsOn ?? []).includes(id),
                ),
              ]
      return {
        ...stage,
        kind: 'verify',
        advanceOn: 'completed',
        dependsOn: nextDeps,
        workspaceMode: 'auto',
      }
    })
  }

  const existingAutoVerify = existingById.get(MISSION_VERIFY_STAGE_ID)
  if (
    existingAutoVerify !== undefined &&
    isVerifyMissionStage(existingAutoVerify) &&
    (existingAutoVerify.status === 'pending' || existingAutoVerify.status === 'failed')
  ) {
    const preserved: MissionStageInput = {
      id: existingAutoVerify.id,
      kind: 'verify',
      title: existingAutoVerify.title,
      ...(existingAutoVerify.description !== undefined
        ? { description: existingAutoVerify.description }
        : {}),
      prompt: existingAutoVerify.prompt,
      projectPath: existingAutoVerify.projectPath,
      dependsOn: executeLeafIds,
      advanceOn: 'completed',
      workspaceMode: 'auto',
      ...(existingAutoVerify.engine !== undefined ? { engine: existingAutoVerify.engine } : {}),
      ...(existingAutoVerify.model !== undefined ? { model: existingAutoVerify.model } : {}),
      ...(existingAutoVerify.deviceId !== undefined
        ? { deviceId: existingAutoVerify.deviceId }
        : {}),
    }
    return [...incomingStages, preserved]
  }

  return [...incomingStages]
}

/**
 * 确定性推导验收分层等级（L1 / L2 / L3）：
 * - 显式 `depth: 'e2e'` → `L3`；
 * - 显式 `depth: 'standard'` → `L2`；
 * - 默认 `auto`：存在 `verifyKind === 'ui_e2e'` AC、上游含 `bot_ui` 阶段或上游生产源码命中通用 UI / 交互路径 → `L3`；
 *   存在非空 `acceptanceCriteria`、`changedFiles` 或 Plan 文档 → `L2`；否则 `L1`。
 */
export function deriveVerificationTier(input: {
  changedFiles: readonly string[]
  verificationPolicy?: MissionVerificationPolicy
  hasPlanDocs?: boolean
  hasBotUiStage?: boolean
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
}): MissionVerifyTier {
  const depth = input.verificationPolicy?.depth ?? 'auto'
  if (depth === 'e2e') return 'L3'
  if (depth === 'standard') return 'L2'
  const hasUiE2eAc = input.acceptanceCriteria?.some(ac => ac.verifyKind === 'ui_e2e') === true
  const classified = classifyChangedFiles(input.changedFiles)
  if (hasUiE2eAc || input.hasBotUiStage === true || classified.productionFiles.some(isUiOrInteractionPath)) return 'L3'
  if (
    input.changedFiles.length > 0 ||
    input.hasPlanDocs === true ||
    (input.acceptanceCriteria?.length ?? 0) > 0
  ) {
    return 'L2'
  }
  return 'L1'
}

function formatWorkspaceTargetLabel(target?: MissionStage['workspaceTarget']): string {
  if (target === 'bot_ui') return '[Bot UI 工作区]'
  if (target === 'device_workspace') return '[设备工作区]'
  return '[业务项目]'
}

function isPureNonProjectExecuteStages(executeStages: readonly MissionStage[]): boolean {
  return (
    executeStages.length > 0 &&
    !executeStages.some(s => (s.workspaceTarget ?? 'project') === 'project')
  )
}

/** 收集关联 Owner Plan Task 的共享计划目录内 Markdown 文档路径。 */
export async function collectOwnerPlanDocPaths(
  brokerRoot: string,
  ownerPlanChatId?: string,
): Promise<string[]> {
  if (ownerPlanChatId === undefined || ownerPlanChatId.trim().length === 0) return []
  const planDir = join(resolve(brokerRoot), 'state', 'chats', ownerPlanChatId, 'plan')
  let entries: string[]
  try {
    entries = await readdir(planDir)
  } catch {
    return []
  }
  return entries
    .filter(name => name.endsWith('.md'))
    .sort()
    .slice(0, MAX_PLAN_DOCS)
    .map(name => join(planDir, name))
}

/** 汇总上游全部实施阶段的变更文件与 PR 交付信息，拼装带分层要求与结构化 Verdict 契约的验收 Prompt。 */
export function buildVerifyStagePrompt(input: {
  ledger: MissionLedger
  stage: MissionStage
  vcsKind?: ProjectVcsKind
  planDocPaths?: readonly string[]
}): string {
  const { ledger, stage, vcsKind, planDocPaths = [] } = input
  const executeStages = (ledger.stages ?? []).filter(
    s => !isVerifyMissionStage(s) && s.kind !== 'time_gate',
  )

  const changedFileSet = new Set<string>()
  const stageLines: string[] = []
  for (const s of executeStages) {
    const art = s.artifacts
    const prText =
      art?.prNumber !== undefined
        ? `PR #${art.prNumber}${art.prState !== undefined ? ` (${art.prState})` : ''}${art.prUrl ? ` ${art.prUrl}` : ''}`
        : '无 PR'
    const files = art?.changedFiles ?? []
    for (const file of files) changedFileSet.add(file)
    const fileNote = files.length > 0 ? `，变更 ${files.length} 个文件` : ''
    const targetLabel = formatWorkspaceTargetLabel(s.workspaceTarget)
    stageLines.push(`- ${targetLabel} 阶段「${s.title}」(${s.id}) | 状态：${s.status} | ${prText}${fileNote}`)
  }

  const allChangedFiles = [...changedFileSet]
  const classifiedFiles = classifyChangedFiles(allChangedFiles)
  const acceptanceCriteria = ledger.acceptanceCriteria ?? []
  const hasCutoverAc = acceptanceCriteria.some(ac => ac.verifyKind === 'cutover')
  const hasBotUiStage = executeStages.some(s => s.workspaceTarget === 'bot_ui')
  const hasDeviceWorkspaceStage = executeStages.some(s => s.workspaceTarget === 'device_workspace')
  const hasCrossWorkspaceStage = hasBotUiStage || hasDeviceWorkspaceStage
  const isPureNonProject = isPureNonProjectExecuteStages(executeStages)
  const tier = deriveVerificationTier({
    changedFiles: allChangedFiles,
    ...(ledger.verificationPolicy !== undefined
      ? { verificationPolicy: ledger.verificationPolicy }
      : {}),
    hasPlanDocs: planDocPaths.length > 0,
    hasBotUiStage,
    ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
  })

  const envNotice = isPureNonProject
    ? '当前处于纯非业务项目（设备工作区 / Bot UI 工作区）的只读跨工作区验收环境（未拉取远端 Git 仓库，所有上游阶段已在本地托管工作区就绪）。'
    : vcsKind === 'non-git'
      ? '当前处于非 Git 项目的只读验收环境（全部上游阶段已回写至主目录）。'
      : '当前处于基于最新 `origin/<defaultBranch>` 拉起的只读隔离 detached Worktree（已同步全部上游已合并 PR）。'

  const sections: string[] = [
    `# Mission 终态自动测试验收（等级：${tier}）`,
    '',
    `> Mission 目标：${ledger.goal}`,
    `> 运行环境：${envNotice}`,
    '> **严格只读禁令**：本阶段为只读验收任务，严禁修改业务代码、严禁执行 `git commit` / `git push` 或创建 PR；如发现任何阻断性缺陷，如实写入结构化 Verdict 判 `fail`。',
    '> **非交互与同步执行纪律**：优先使用 `pnpm exec` / `npx --no-install`，禁止裸 `npx` 触发交互确认；**必须同步执行全部验收命令并等待其完全结束后再输出最终回复**，禁止在验收命令仍在后台运行期间提前结束当前轮次，所有后台子命令必须在结束前彻底清理。',
  ]

  if (stageLines.length > 0) {
    sections.push('', '## 上游实施阶段交付清单', ...stageLines)
  }

  if (allChangedFiles.length > 0) {
    const fileSummary = `生产源码 ${classifiedFiles.productionFiles.length} 个 / 测试 ${classifiedFiles.testFiles.length} 个 / 文档配置 ${classifiedFiles.docOrConfigFiles.length} 个`
    const primaryList =
      classifiedFiles.productionFiles.length > 0 ? classifiedFiles.productionFiles : allChangedFiles
    const shown = primaryList.slice(0, MAX_VERIFY_PROMPT_FILES)
    const more =
      primaryList.length > MAX_VERIFY_PROMPT_FILES
        ? `\n- …（共 ${primaryList.length} 个文件，已截断展示前 ${MAX_VERIFY_PROMPT_FILES} 个）`
        : ''
    const listLabel =
      classifiedFiles.productionFiles.length > 0
        ? `## 聚合生产源码变更清单（${fileSummary}）`
        : `## 聚合变更文件清单（${fileSummary}）`
    sections.push('', listLabel, ...shown.map(file => `- \`${file}\``), ...(more.length > 0 ? [more] : []))
  }

  if (acceptanceCriteria.length > 0) {
    sections.push(
      '',
      '## 需求追踪矩阵（RTM · 必须逐条核验）',
      ...acceptanceCriteria.map(
        ac =>
          `- \`${ac.id}\` | 认领阶段：\`${ac.ownerStageId}\` | 验收类型：\`${ac.verifyKind}\` | ${ac.mandatory !== false ? '**必达（mandatory）**' : '可选（optional）'} | ${ac.summary}`,
      ),
    )
  }

  if (planDocPaths.length > 0) {
    sections.push(
      '',
      '## 关联设计方案文档',
      ...planDocPaths.map(docPath => `- \`${docPath}\``),
    )
  }

  if (stage.prompt.trim().length > 0 && stage.prompt.trim() !== DEFAULT_VERIFY_STAGE_PROMPT) {
    sections.push('', '## 自定义验收要点', stage.prompt.trim())
  }

  sections.push(
    '',
    `## 分层验收要求（当前推导等级：${tier}）`,
    '1. **L1 基础构建与测试（必选基线）**：核对全部上游 PR/改动已存在于当前工作区，执行当前仓库对应的构建、类型检查、Lint 与单元测试命令，必须给出实际执行命令与结果证据。',
  )
  if (tier === 'L2' || tier === 'L3') {
    sections.push(
      '2. **L2 契约与方案 Review**：对照关联设计方案文档、RTM 验收标准与聚合变更文件清单，核验接口契约、边界条件、安全红线、错误兜底与相关文档同步。',
    )
    if (classifiedFiles.productionFiles.length > 0 || hasCutoverAc) {
      sections.push(
        '   - **非测试生产主入口可达性审计（L2 强制项）**：先通过只读命令（如 `git diff --name-status` 或核对上方生产源码清单）识别本次新增或拆分的生产源码文件；对每个新增或拆分文件（排除顶层入口文件如 `main.*` / `cli.*` / `bin/*` 或框架约定入口），**必须执行排除测试目录与测试文件的只读 `rg`/`grep` 检索**，核验至少存在 **1 处非测试生产主入口（或生产模块调用链）引用**。**仅被测试文件引用且无任何非测试生产入口引用的，一律判为 `P0` 死代码/未接通并令 `verdict: "fail"`**，并在 `checks` 中单独输出 `非测试生产主入口可达性审计` 专项证据。',
      )
    }
  }
  if (hasCutoverAc) {
    sections.push(
      '',
      '## Cutover 入口可达性与只读冒烟安全边界',
      '- **必须执行（只读范围内）**：',
      '  1. 逐条对照 `verifyKind === "cutover"` 的 AC，使用排除测试的只读 `rg`/`grep` 证明新实现已接通真实生产主入口且旧旁路未劫持主链路；',
      '  2. 在当前隔离 detached worktree 内执行无副作用只读冒烟探针（如静态配置校验、`--dry-run`/`--check`、临时隔离端口只读健康检查/查询探针或只读契约回放），并在 `criteriaResults` 与 `checks` 中留下命令与输出证据。',
      '- **严禁越界（绝对红线）**：严禁在 `__verify__` 内执行任何真实切流或带写副作用的运维操作——禁止修改宿主/生产配置文件、禁止重启线上服务（`systemd`/`launchctl`）、禁止写入生产状态目录或生产数据库、禁止变更远端 ACL/路由/DNS、禁止 `git commit`/`git push`。若发现前置切流动作缺失，请如实将对应 AC 判为 `unmet` 并记 `P0`/`P1` 缺陷。',
    )
  }
  if (tier === 'L3') {
    sections.push(
      '3. **L3 隔离环境端到端实测（Playwright E2E）**：本次上游改动命中 UI / 页面交互影响面（或存在 `verifyKind: "ui_e2e"` AC / 上游含 `bot_ui` 阶段 / 策略指定 `depth: "e2e"`），必须在隔离端口拉起本地服务并通过 Playwright 真实浏览器校验核心交互与关键页面表现，不得仅凭单测判定通过。',
    )
  }

  if (hasCrossWorkspaceStage) {
    const crossLines: string[] = ['', '## 跨工作区关联核验清单']
    if (hasBotUiStage) {
      crossLines.push(
        '- **Bot UI 关联核验（L3 强制）**：核验归属 Bot 工作区的 `ui/pages.json` 合法性、页面入口文件完整性及 `data/*.json` / `window.starhive` SDK 契约，并在隔离本地 `broker` + `web` 上通过 **Playwright 真实浏览器加载对应 Bot 的自定义 Tab 页面**，验证真实数据渲染、核心交互与零控制台报错。',
      )
    }
    if (hasDeviceWorkspaceStage) {
      crossLines.push(
        '- **Device Workspace 关联核验（严格只读）**：以严格只读方式核验 `device_workspace` 阶段产出与主项目/下游阶段的契约衔接，严禁修改工作区文件或执行带生产写副作用的运维操作。',
      )
    }
    sections.push(...crossLines)
  }

  const verdictTemplateLines = [
    '{',
    '  "verdict": "pass",',
    `  "tier": "${tier}",`,
    '  "summary": "一句话验收总结（含关键验证结论与遗留建议）",',
    '  "checks": [',
    '    { "name": "验证项名称", "command": "实际执行命令", "status": "pass", "evidence": "关键输出证据" }',
    '  ],',
    ...(acceptanceCriteria.length > 0
      ? [
          '  "criteriaResults": [',
          `    { "id": "${acceptanceCriteria[0]!.id}", "status": "met", "evidence": "实测命令、代码引用定位或截图证据" }`,
          '  ],',
        ]
      : []),
    '  "findings": [',
    '    { "severity": "P2", "title": "非阻断建议标题（若无发现可为空数组 []）", "detail": "具体说明", "file": "可选相对路径" }',
    '  ]',
    '}',
  ]

  sections.push(
    '',
    '## 强制结构化输出契约（Fail-Closed 门禁）',
    '完成所有实测与核验后，**必须将如下固定围栏块置于最终回复的最末尾**（严格合法 JSON，禁止多余注释或未声明字段；请使用**紧凑 JSON**，每条 check/criterion 尽量单行输出且精炼 `evidence`，避免冗长日志或过度缩进导致裁决块过大）：',
    '```starhive-verify-verdict',
    ...verdictTemplateLines,
    '```',
    '',
    '门禁裁决硬规则（Broker 0-Token 严格校验，Fail-Closed）：',
    '- `findings[].severity` 仅允许枚举值 `"P0" | "P1" | "P2" | "P3" | "info"`（严禁其他未知级别）：仅 `P0` / `P1` 阻断 **PASS** 并可触发自动修复，`P2` / `P3` / `info` 均为非阻断建议；',
    '- 仅当 JSON 校验通过 + `verdict === "pass"` + `P0`/`P1` 发现数为 `0` + `checks` 至少包含 1 项 `pass` 且无任何 `fail` 时，才判为 **PASS**；',
    ...(acceptanceCriteria.length > 0
      ? [
          '- **RTM 强制门禁**：`criteriaResults` 必须 100% 覆盖上述全部 AC `id`（不得遗漏、重复或出现未声明 ID），禁止存在任意 `status: "unmet"`；`status: "waived"` 必须附带非空 `waiveReason`，且 `mandatory: true` 的必达 AC **严禁通过 `waived` 自动放行**（仅 `mandatory: false` 允许附理由豁免）；',
        ]
      : []),
    '- 若存在任意 `P0`/`P1` 缺陷、未满足 AC 或关键检查失败，请如实设 `verdict: "fail"` 并在 `findings` / `criteriaResults` 中列出清晰定位与修复建议。',
  )

  return sections.join('\n')
}

/**
 * 构造 `__verify__` 同子任务 1 轮轻量 JSON 格式纠偏提示词：
 * 严禁重跑单测/构建/浏览器等外部命令，仅基于当前会话已有实测证据重写紧凑合法的 `starhive-verify-verdict` 围栏块。
 */
export function buildVerifyVerdictRepairPrompt(input: {
  stageTitle: string
  formatErrorDetail: string
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
}): string {
  const acList = input.acceptanceCriteria ?? []
  const lines: string[] = [
    `[Starhive Mission 验收 Verdict 格式纠偏 · 阶段「${input.stageTitle}」]`,
    '',
    `上一轮验收输出未通过结构化格式校验：${input.formatErrorDetail}`,
    '',
    '请严格遵守以下纠偏约束（仅本轮 1 次机会）：',
    '1. **严禁重跑单测、构建、Playwright 或任何外部命令，严禁修改任何文件**；',
    '2. 仅基于本会话已完成的验收证据，直接重新输出位于回复最末尾的紧凑合法 ```` ```starhive-verify-verdict ```` JSON 围栏块（禁止多余注释或未声明字段）；',
    '3. `findings[].severity` 仅允许 `"P0" | "P1" | "P2" | "P3" | "info"`（仅 `P0`/`P1` 阻断 PASS，`P2`/`P3`/`info` 为非阻断建议）；',
    ...(acList.length > 0
      ? [
          `4. **RTM 逐项补齐**：\`criteriaResults\` 必须 100% 覆盖全部声明的 AC ID（共 ${acList.length} 项，禁止遗漏、重复或未知 ID）：${acList.map(ac => `\`${ac.id}\``).join('、')}；`,
          '5. 必须如实裁决，不得为通过门禁而掩盖缺陷或伪造证据。',
        ]
      : ['4. 必须如实裁决，不得为通过门禁而掩盖缺陷或伪造证据。']),
  ]
  return lines.join('\n')
}

/** 为 MissionRunner 统一构造阶段派发入参：verify 阶段自动汇总上游改动与 Plan 文档并拼装验收 Prompt。 */
export async function prepareStageDispatchInput(args: {
  brokerRoot: string
  missionChatId: string
  ledger: MissionLedger
  stage: MissionStage
  vcsKind?: ProjectVcsKind
  fetchRemote: boolean
  strictFetch?: boolean
  baseRef?: string
  autoApplyCopy: boolean
}): Promise<CreateMissionStageTaskInput> {
  const {
    brokerRoot,
    missionChatId,
    ledger,
    stage,
    vcsKind,
    fetchRemote,
    strictFetch,
    baseRef,
    autoApplyCopy,
  } = args
  if (!isVerifyMissionStage(stage)) {
    return buildCreateStageTaskInput(missionChatId, ledger, stage, { fetchRemote, autoApplyCopy })
  }
  const planDocPaths = await collectOwnerPlanDocPaths(brokerRoot, ledger.ownerPlanChatId)
  const overridePrompt = buildVerifyStagePrompt({
    ledger,
    stage,
    ...(vcsKind !== undefined ? { vcsKind } : {}),
    planDocPaths,
  })
  const executeStages = (ledger.stages ?? []).filter(
    s => !isVerifyMissionStage(s) && s.kind !== 'time_gate',
  )
  const isPureNonProject = isPureNonProjectExecuteStages(executeStages)
  const effectiveFetchRemote = isPureNonProject || vcsKind === 'git-local' ? false : fetchRemote
  const effectiveStrictFetch =
    effectiveFetchRemote && (strictFetch ?? (vcsKind !== 'non-git' && vcsKind !== 'git-local'))
  return buildCreateStageTaskInput(missionChatId, ledger, stage, {
    fetchRemote: effectiveFetchRemote,
    ...(effectiveStrictFetch ? { strictFetch: true } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    workspaceMode: 'auto',
    overridePrompt,
  })
}
