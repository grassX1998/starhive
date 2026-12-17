import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  MAX_MISSION_STAGES,
  MISSION_VERIFY_STAGE_ID,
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

const E2E_PATH_PATTERNS = [
  /^packages\/web\//,
  /^apps\//,
  /^packages\/web-server\/src\//,
  /^packages\/broker\/src\/(http|ws|web|server)\b/,
  /^packages\/broker\/src\/chat\/managerParts\/(ops|replay|tasks)\.ts$/,
]

/** 判断单个变更文件路径是否属于 UI / 页面交互影响面（触发 L3 Playwright E2E）。 */
export function isE2eTriggerPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized.endsWith('.md')) return false
  return E2E_PATH_PATTERNS.some(pattern => pattern.test(normalized))
}

/**
 * 确定性推导验收分层等级（L1 / L2 / L3）：
 * - 显式 `depth: 'e2e'` → `L3`；
 * - 显式 `depth: 'standard'` → `L2`；
 * - 默认 `auto`：上游变更命中 UI / 交互路径 → `L3`；存在代码变更或 Plan 文档 → `L2`；否则 `L1`。
 */
export function deriveVerificationTier(input: {
  changedFiles: readonly string[]
  verificationPolicy?: MissionVerificationPolicy
  hasPlanDocs?: boolean
}): MissionVerifyTier {
  const depth = input.verificationPolicy?.depth ?? 'auto'
  if (depth === 'e2e') return 'L3'
  if (depth === 'standard') return 'L2'
  if (input.changedFiles.some(isE2eTriggerPath)) return 'L3'
  if (input.changedFiles.length > 0 || input.hasPlanDocs === true) return 'L2'
  return 'L1'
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
  const executeStages = (ledger.stages ?? []).filter(s => !isVerifyMissionStage(s))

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
    stageLines.push(`- 阶段「${s.title}」(${s.id}) | 状态：${s.status} | ${prText}${fileNote}`)
  }

  const allChangedFiles = [...changedFileSet]
  const tier = deriveVerificationTier({
    changedFiles: allChangedFiles,
    ...(ledger.verificationPolicy !== undefined
      ? { verificationPolicy: ledger.verificationPolicy }
      : {}),
    hasPlanDocs: planDocPaths.length > 0,
  })

  const envNotice =
    vcsKind === 'non-git'
      ? '当前处于非 Git 项目的只读验收环境（全部上游阶段已回写至主目录）。'
      : '当前处于基于最新 `origin/<defaultBranch>` 拉起的只读隔离 detached Worktree（已同步全部上游已合并 PR）。'

  const sections: string[] = [
    `# Mission 终态自动测试验收（等级：${tier}）`,
    '',
    `> Mission 目标：${ledger.goal}`,
    `> 运行环境：${envNotice}`,
    '> **严格只读禁令**：本阶段为只读验收任务，严禁修改业务代码、严禁执行 `git commit` / `git push` 或创建 PR；如发现任何阻断性缺陷，如实写入结构化 Verdict 判 `fail`。',
  ]

  if (stageLines.length > 0) {
    sections.push('', '## 上游实施阶段交付清单', ...stageLines)
  }

  if (allChangedFiles.length > 0) {
    const shown = allChangedFiles.slice(0, MAX_VERIFY_PROMPT_FILES)
    const more =
      allChangedFiles.length > MAX_VERIFY_PROMPT_FILES
        ? `\n- …（共 ${allChangedFiles.length} 个文件，已截断展示前 ${MAX_VERIFY_PROMPT_FILES} 个）`
        : ''
    sections.push(
      '',
      '## 聚合变更文件清单',
      ...shown.map(file => `- \`${file}\``),
      ...(more.length > 0 ? [more] : []),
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
    '1. **L1 基础构建与测试（必选基线）**：核对全部上游 PR/改动已存在于当前工作区，执行仓库构建、类型检查、Lint 与单元测试（如本仓 `pnpm verify` 或对应项目测试命令），必须给出实际执行命令与结果证据。',
  )
  if (tier === 'L2' || tier === 'L3') {
    sections.push(
      '2. **L2 契约与方案 Review**：对照关联设计方案文档与聚合变更文件清单，核验接口契约、边界条件、安全红线、错误兜底与相关文档/Skill 同步。',
    )
  }
  if (tier === 'L3') {
    sections.push(
      '3. **L3 隔离环境端到端实测（Playwright E2E）**：本次上游改动命中 UI / 页面交互影响面（或策略指定 `depth: "e2e"`），必须在隔离端口拉起本地服务并通过 Playwright 真实浏览器校验核心交互与关键页面表现，不得仅凭单测判定通过。',
    )
  }

  sections.push(
    '',
    '## 强制结构化输出契约（Fail-Closed 门禁）',
    '完成所有实测与核验后，**必须在最终回复末尾**输出如下固定围栏块（严格合法 JSON，禁止多余注释或未声明字段）：',
    '```starhive-verify-verdict',
    '{',
    '  "verdict": "pass",',
    `  "tier": "${tier}",`,
    '  "summary": "一句话验收总结（含关键验证结论与遗留建议）",',
    '  "checks": [',
    '    { "name": "验证项名称", "command": "实际执行命令", "status": "pass", "evidence": "关键输出证据" }',
    '  ],',
    '  "findings": [',
    '    { "severity": "P2", "title": "非阻断建议标题（若无发现可为空数组 []）", "detail": "具体说明", "file": "可选相对路径" }',
    '  ]',
    '}',
    '```',
    '',
    '门禁裁决硬规则（Broker 0-Token 严格校验，Fail-Closed）：',
    '- 仅当 JSON 校验通过 + `verdict === "pass"` + `P0`/`P1` 发现数为 `0` + `checks` 至少包含 1 项 `pass` 且无任何 `fail` 时，才判为 **PASS**；',
    '- 若存在任意 `P0`/`P1` 缺陷或关键检查失败，请如实设 `verdict: "fail"` 并在 `findings` 中列出清晰定位与修复建议。',
  )

  return sections.join('\n')
}

/** 为 MissionRunner 统一构造阶段派发入参：verify 阶段自动汇总上游改动与 Plan 文档并拼装验收 Prompt。 */
export async function prepareStageDispatchInput(args: {
  brokerRoot: string
  missionChatId: string
  ledger: MissionLedger
  stage: MissionStage
  vcsKind?: ProjectVcsKind
  fetchRemote: boolean
  autoApplyCopy: boolean
}): Promise<CreateMissionStageTaskInput> {
  const { brokerRoot, missionChatId, ledger, stage, vcsKind, fetchRemote, autoApplyCopy } = args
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
  return buildCreateStageTaskInput(missionChatId, ledger, stage, {
    fetchRemote,
    workspaceMode: 'auto',
    overridePrompt,
  })
}
