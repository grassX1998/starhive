import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  areProjectPathsEqual,
  normalizeCrossPlatformPath,
  taskBlueprintRefSchema,
  type MissionLedger,
  type TaskBlueprintRef,
} from '@starhive/protocol'

import { chatPaths, readChatMeta, readMissionLedger } from '../chat/log.js'
import { normalizeProjectPath, safeSliceChars } from './storeHelpers.js'

/** 首轮 Prompt 头部蓝图防忘只读引用块的最大字符预算（硬上限）。 */
export const MAX_BLUEPRINT_REF_PROMPT_CHARS = 400

const MAX_PLAN_PATHS_DISPLAY = 3
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SAFE_ENGINE_PLAN_PATH_RE =
  /(?:^|\/)\.(?:claude\/plans|gemini\/antigravity-cli\/brain)\/[^/]+(?:\/[^/]+)*\.md$/i

/** `create_task` 工具的 `blueprintRef` 参数 JSON Schema。 */
export const BLUEPRINT_REF_TOOL_SCHEMA = {
  type: 'object',
  description:
    '可选：二次派发补修/后续任务时关联原 Plan 或 Mission 蓝图，Broker 将在首轮 Prompt 头部自动注入 ≤400 字只读防忘提示块',
  properties: {
    planChatId: { type: 'string', description: '原 Plan Task chatId（提取其已登记的 Plan 文档路径）' },
    missionChatId: {
      type: 'string',
      description: '原 Mission chatId（提取其最新未满足验收项/失败摘要）',
    },
    note: { type: 'string', description: '可选：补充防忘备注（≤300 字）' },
  },
  additionalProperties: false,
} as const

/** 校验并规范化外部传入的 `blueprintRef`（空白字符串自动忽略，非法结构返回错误）。 */
export function parseBlueprintRef(
  raw: unknown,
): { ok: true; value: TaskBlueprintRef | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'blueprintRef 参数不合法：必须为对象' }
  }
  const src = raw as Record<string, unknown>
  const cleaned: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(src)) {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) cleaned[key] = trimmed
    } else if (val !== undefined) {
      cleaned[key] = val
    }
  }
  const parsed = taskBlueprintRefSchema.safeParse(cleaned)
  if (!parsed.success) {
    return { ok: false, error: `blueprintRef 参数不合法：${parsed.error.message}` }
  }
  return { ok: true, value: parsed.data }
}

/** 清洗并脱敏单行文本，移除控制字符、折叠空白并转义潜在 Prompt 边界符号。 */
function sanitizeInlineText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/`+/g, "'")
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/\s+/g, ' ')
    .trim()
}

function clipText(raw: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const clean = sanitizeInlineText(raw)
  if (clean.length <= maxChars) return clean
  if (maxChars <= 1) return safeSliceChars(clean, maxChars)
  return `${safeSliceChars(clean, maxChars - 1)}…`
}

function isWithinDir(targetPath: string, baseDir: string): boolean {
  const normTarget = normalizeCrossPlatformPath(resolve(targetPath))
  const normBase = normalizeCrossPlatformPath(resolve(baseDir)).replace(/\/+$/, '')
  if (normBase.length === 0) return false
  if (process.platform === 'win32') {
    const t = normTarget.toLowerCase()
    const b = normBase.toLowerCase()
    return t === b || t.startsWith(`${b}/`)
  }
  return normTarget === normBase || normTarget.startsWith(`${normBase}/`)
}

/**
 * 严格校验蓝图 Plan 文件路径边界：
 * - 拒绝含 NUL 字节或 `..` 路径段；
 * - `<brokerRoot>/state/` 下仅允许当前 `planChatId` 的专属 `plan/` 目录，严禁泄露 state 其它子目录；
 * - 允许目标项目目录、原 Plan 会话工作目录或引擎原生计划目录（`.claude/plans/`、`.gemini/antigravity-cli/brain/`）内的文件。
 */
function isSafeBlueprintPlanPath(
  rawPath: string,
  bounds: {
    brokerRoot: string
    planDir: string
    targetProjectPath: string
    planMetaCwd: string
  },
): boolean {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0')) return false
  const slashNorm = trimmed.replace(/\\/g, '/')
  if (slashNorm.split('/').some(seg => seg === '..')) return false

  const stateDir = join(bounds.brokerRoot, 'state')
  if (isWithinDir(trimmed, stateDir)) {
    return isWithinDir(trimmed, bounds.planDir)
  }
  if (isWithinDir(trimmed, bounds.targetProjectPath) || isWithinDir(trimmed, bounds.planMetaCwd)) {
    return true
  }
  const normalized = normalizeCrossPlatformPath(resolve(trimmed))
  return SAFE_ENGINE_PLAN_PATH_RE.test(normalized)
}

async function resolveSafePlanPaths(
  brokerRoot: string,
  planChatId: string,
  targetProjectPath: string,
): Promise<string[]> {
  if (!SAFE_CHAT_ID_RE.test(planChatId)) return []
  const meta = await readChatMeta(brokerRoot, planChatId).catch(() => null)
  if (meta === null) return []
  const metaProj = normalizeProjectPath(meta.projectPath ?? meta.cwd)
  if (!areProjectPathsEqual(metaProj, targetProjectPath)) return []

  const paths = chatPaths(brokerRoot, planChatId)
  const bounds = {
    brokerRoot,
    planDir: paths.planDir,
    targetProjectPath,
    planMetaCwd: meta.cwd,
  }

  const collected: string[] = []
  const seen = new Set<string>()
  const pushIfSafe = (candidate: string): void => {
    const clean = sanitizeInlineText(candidate)
    if (clean.length === 0 || seen.has(clean)) return
    if (!isSafeBlueprintPlanPath(clean, bounds)) return
    seen.add(clean)
    collected.push(clean)
  }

  const sharedPlanMd = join(paths.planDir, 'plan.md')
  try {
    const st = await stat(sharedPlanMd)
    if (st.isFile()) pushIfSafe(sharedPlanMd)
  } catch {
    // 无共享 plan.md，继续检查 meta.planFiles
  }

  const nativeFiles = meta.planFiles ?? []
  for (let i = nativeFiles.length - 1; i >= 0 && collected.length < MAX_PLAN_PATHS_DISPLAY; i -= 1) {
    const candidate = nativeFiles[i]
    if (candidate !== undefined) pushIfSafe(candidate)
  }

  return collected.slice(0, MAX_PLAN_PATHS_DISPLAY)
}

function isMissionInTargetWorkspace(
  metaProjectPath: string,
  ledger: MissionLedger,
  targetProjectPath: string,
): boolean {
  if (areProjectPathsEqual(metaProjectPath, targetProjectPath)) return true
  if (
    ledger.scopeProjects?.some(p =>
      areProjectPathsEqual(normalizeProjectPath(p), targetProjectPath),
    ) === true
  ) {
    return true
  }
  if (
    ledger.stages?.some(s =>
      areProjectPathsEqual(normalizeProjectPath(s.projectPath), targetProjectPath),
    ) === true
  ) {
    return true
  }
  return false
}

function extractMissionUnsatisfiedSummary(ledger: MissionLedger): string | null {
  const stages = ledger.stages ?? []
  // 1. 优先提取最新验收失败（verifyResult）的阻塞发现与失败检查项
  for (let i = stages.length - 1; i >= 0; i -= 1) {
    const vr = stages[i]?.artifacts?.verifyResult
    if (vr === undefined) continue
    const blocking = vr.findings.filter(f => f.severity === 'P0' || f.severity === 'P1')
    const findings = blocking.length > 0 ? blocking : vr.findings
    const failedChecks = vr.checks.filter(c => c.status === 'fail')
    if (vr.verdict === 'fail' || findings.length > 0 || failedChecks.length > 0) {
      const parts: string[] = []
      for (const f of findings.slice(0, 3)) {
        parts.push(`[${f.severity}] ${sanitizeInlineText(f.title)}`)
      }
      for (const c of failedChecks.slice(0, 2)) {
        parts.push(`检查失败:${sanitizeInlineText(c.name)}`)
      }
      if (parts.length === 0) {
        parts.push(sanitizeInlineText(vr.summary))
      }
      return parts.join('；')
    }
  }

  // 2. 次优：失败/暂停阶段的错误原因
  const failedStages = stages.filter(s => s.status === 'failed' || s.status === 'paused')
  if (failedStages.length > 0) {
    return failedStages
      .slice(0, 2)
      .map(s => {
        const reason = s.errorReason ? `(${sanitizeInlineText(s.errorReason)})` : ''
        return `${sanitizeInlineText(s.title)}${reason}`
      })
      .join('；')
  }

  // 3. 再次：未完成里程碑或暂停/等待原因
  const openMilestones = ledger.milestones.filter(
    m => m.status === 'failed' || m.status === 'in_progress' || m.status === 'pending',
  )
  if (openMilestones.length > 0) {
    return `未完成里程碑：${openMilestones.slice(0, 3).map(m => sanitizeInlineText(m.title)).join('、')}`
  }

  const pauseOrWait = ledger.pausedReason ?? ledger.waitingReason
  if (pauseOrWait !== undefined && pauseOrWait.trim().length > 0) {
    return sanitizeInlineText(pauseOrWait)
  }

  // 4. 兜底：无显式失败项时返回 Mission 目标与当前阶段
  return `目标：${sanitizeInlineText(ledger.goal)}（${ledger.phase}）`
}

async function resolveMissionSummary(
  brokerRoot: string,
  missionChatId: string,
  targetProjectPath: string,
): Promise<string | null> {
  if (!SAFE_CHAT_ID_RE.test(missionChatId)) return null
  const [meta, ledger] = await Promise.all([
    readChatMeta(brokerRoot, missionChatId).catch(() => null),
    readMissionLedger(brokerRoot, missionChatId).catch(() => null),
  ])
  if (meta === null || ledger === null) return null
  const metaProj = normalizeProjectPath(meta.projectPath ?? meta.cwd)
  if (!isMissionInTargetWorkspace(metaProj, ledger, targetProjectPath)) return null
  return extractMissionUnsatisfiedSummary(ledger)
}

/**
 * 解析 `blueprintRef` 并构造首轮 Prompt 头部的只读蓝图防忘提示块（严格 ≤ 400 字）。
 * - 任何不存在或跨工作区的 `planChatId` / `missionChatId` 均安全降级忽略，绝不抛错阻断任务创建；
 * - 若无任何可用内容则返回 `null`。
 */
export async function buildBlueprintRefPromptBlock(args: {
  brokerRoot: string
  targetProjectPath: string
  blueprintRef: TaskBlueprintRef | undefined
}): Promise<string | null> {
  const { brokerRoot, blueprintRef } = args
  if (blueprintRef === undefined) return null
  const targetProj = normalizeProjectPath(args.targetProjectPath)

  const [planPaths, missionSummary] = await Promise.all([
    blueprintRef.planChatId !== undefined
      ? resolveSafePlanPaths(brokerRoot, blueprintRef.planChatId, targetProj)
      : Promise.resolve([]),
    blueprintRef.missionChatId !== undefined
      ? resolveMissionSummary(brokerRoot, blueprintRef.missionChatId, targetProj)
      : Promise.resolve(null),
  ])

  const lines: string[] = []
  if (blueprintRef.planChatId !== undefined && planPaths.length > 0) {
    const id = sanitizeInlineText(blueprintRef.planChatId)
    lines.push(`- 原Plan(${id})：${clipText(planPaths.join('；'), 180)}`)
  }
  if (blueprintRef.missionChatId !== undefined && missionSummary !== null && missionSummary.length > 0) {
    const id = sanitizeInlineText(blueprintRef.missionChatId)
    lines.push(`- 原Mission(${id})未满足验收：${clipText(missionSummary, 180)}`)
  }
  if (blueprintRef.note !== undefined) {
    const note = clipText(blueprintRef.note, 160)
    if (note.length > 0) lines.push(`- 备注：${note}`)
  }

  if (lines.length === 0) return null

  const block = `【蓝图防忘参考（只读）】\n${lines.join('\n')}`
  if (block.length <= MAX_BLUEPRINT_REF_PROMPT_CHARS) return block
  return `${safeSliceChars(block, MAX_BLUEPRINT_REF_PROMPT_CHARS - 1)}…`
}
