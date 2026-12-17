import type { NodeDeliveryDefaults, ProjectDeliveryDefaults } from './scm.js'
import type { ProjectDeliveryMode, TaskDeliveryOverride, TaskTriggerOrigin } from './scmStatus.js'
import type { TaskIntent } from './taskWorkspacePrimitives.js'

/**
 * 内置高危路径匹配规则（确定性硬拦截，仅对外部触发来源生效）：
 * 外部触发（如外部 GitHub Issue / 外部事件来源）命中任意规则时，PR 交付自动降级为 Draft PR 并禁用 auto-merge，绝不静默自动合并；
 * 本地触发的任务（本地用户、本地 Host/Scenario Bot、本地 Mission、本地定时任务等）不受此高危路径降级限制。
 */
export const BUILTIN_HIGH_RISK_PATHS: readonly string[] = [
  // CI / CD 与发版流水线
  '.github/workflows/**',
  '.gitlab-ci.yml',
  '.gitlab/ci/**',
  // 安全、鉴权、Origin Gate、sudo 与密钥/策略核心路径（Starhive 及通用仓库）
  'packages/broker/src/sudo/**',
  'packages/protocol/src/sudo.ts',
  'packages/broker/src/mesh/peerAuthz.ts',
  'packages/broker/src/shared/sensitivePaths.ts',
  'packages/broker/src/shared/untrustedFence.ts',
  'packages/broker/src/chat/approvalPolicy.ts',
  'packages/protocol/src/chatSchemas/approvalPolicy.ts',
  'packages/broker/src/flow/botFlowTools.ts',
  'packages/broker/src/flow/trustGuard.ts',
  'packages/broker/src/flow/actionGuard.ts',
  'packages/broker/src/tailnet/policyService.ts',
  'packages/protocol/src/tailnetPolicy/**',
  'packages/broker/src/workspace/storeSecrets.ts',
  '**/auth/**',
  '**/security/**',
  '**/*originGate*',
  '**/*origin-gate*',
  '**/sudo-policy*',
  'CODEOWNERS',
  '.github/CODEOWNERS',
  'SECURITY.md',
] as const

export type DeliveryPolicySource = 'task' | 'project' | 'node' | 'global'

/** 外部触发来源默认 Blast Radius 自动合并体量红线（显式设为 `0` 表示关闭对应限制）。 */
export const DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES = 20
export const DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES = 1000

export interface EffectiveDeliveryPolicy {
  mode: ProjectDeliveryMode
  /** 有效 `mode` 的继承来源（四层优先级：`task > project > node > global`）。 */
  modeSource: DeliveryPolicySource
  autoMerge: boolean
  autoFixCi: boolean
  autoFixConflict: boolean
  draft: boolean
  /** 节点级与项目级合并去重后的自定义高危路径规则（评估时与 BUILTIN_HIGH_RISK_PATHS 合并）。 */
  highRiskPaths: string[]
  /** 自动合并允许的最大变更文件数（`0` 表示显式关闭限制；外部触发缺省 `20`）。 */
  maxAutoMergeFiles?: number
  /** 自动合并允许的最大 Diff 总行数 `additions + deletions`（`0` 表示显式关闭限制；外部触发缺省 `1000`）。 */
  maxAutoMergeDiffLines?: number
}

export interface BlastRadiusEvaluationResult {
  exceeded: boolean
  changedFilesCount: number
  totalDiffLines: number
  maxAutoMergeFiles?: number
  maxAutoMergeDiffLines?: number
  reason?: string
}

export interface HighRiskPathMatch {
  path: string
  pattern: string
  source: 'builtin' | 'project'
}

export interface HighRiskEvaluationResult {
  highRisk: boolean
  matches: HighRiskPathMatch[]
  reason?: string
}

/**
 * 解析任务的有效 PR 交付策略：
 * 四层优先级：`Task.deliveryOverride > Project.deliveryDefaults > Node.deliveryDefaults > Global(autopilot)`。
 *
 * - `autopilot` 模式下 `autoMerge` / `autoFixCi` / `autoFixConflict` 缺省均为 `true`，
 *   其他模式下缺省均为 `false`；
 * - `highRiskPaths` 合并去重节点级与项目级自定义规则。
 */
export function resolveEffectiveDeliveryPolicy(
  projectDefaults?: ProjectDeliveryDefaults,
  override?: TaskDeliveryOverride,
  nodeDefaults?: NodeDeliveryDefaults,
  options?: { triggerOrigin?: TaskTriggerOrigin },
): EffectiveDeliveryPolicy {
  let mode: ProjectDeliveryMode
  let modeSource: DeliveryPolicySource
  if (override?.mode !== undefined) {
    mode = override.mode
    modeSource = 'task'
  } else if (projectDefaults?.mode !== undefined) {
    mode = projectDefaults.mode
    modeSource = 'project'
  } else if (nodeDefaults?.mode !== undefined) {
    mode = nodeDefaults.mode
    modeSource = 'node'
  } else {
    mode = 'autopilot'
    modeSource = 'global'
  }

  const modeDefaultToggle = mode === 'autopilot'
  const autoMerge =
    override?.autoMerge ?? projectDefaults?.autoMerge ?? nodeDefaults?.autoMerge ?? modeDefaultToggle
  const autoFixCi =
    override?.autoFixCi ?? projectDefaults?.autoFixCi ?? nodeDefaults?.autoFixCi ?? modeDefaultToggle
  const autoFixConflict =
    override?.autoFixConflict ??
    projectDefaults?.autoFixConflict ??
    nodeDefaults?.autoFixConflict ??
    modeDefaultToggle
  const draft = override?.draft ?? false

  const configuredMaxFiles =
    override?.maxAutoMergeFiles ??
    projectDefaults?.maxAutoMergeFiles ??
    nodeDefaults?.maxAutoMergeFiles
  const configuredMaxDiffLines =
    override?.maxAutoMergeDiffLines ??
    projectDefaults?.maxAutoMergeDiffLines ??
    nodeDefaults?.maxAutoMergeDiffLines
  const isExternal = options?.triggerOrigin === 'external'
  const maxAutoMergeFiles =
    configuredMaxFiles ?? (isExternal ? DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES : undefined)
  const maxAutoMergeDiffLines =
    configuredMaxDiffLines ?? (isExternal ? DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES : undefined)

  const seen = new Set<string>()
  const highRiskPaths: string[] = []
  for (const raw of [...(nodeDefaults?.highRiskPaths ?? []), ...(projectDefaults?.highRiskPaths ?? [])]) {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    highRiskPaths.push(trimmed)
  }

  return {
    mode,
    modeSource,
    autoMerge,
    autoFixCi,
    autoFixConflict,
    draft,
    highRiskPaths,
    ...(maxAutoMergeFiles !== undefined ? { maxAutoMergeFiles } : {}),
    ...(maxAutoMergeDiffLines !== undefined ? { maxAutoMergeDiffLines } : {}),
  }
}

/**
 * 将任务意图阶段叠加到有效交付策略（与四层配置正交解耦）：
 * - `plan` / `ops`：运行期有效交付策略暂挂为 `manual`（禁止自动合并与直交 PR）；
 * - `execute` / `explore`：保持基础策略（非 `execute` 均在运行期由 `STARHIVE_TASK_DELIVERY_MODE=none` 与 taskBridge 硬门禁拦截）。
 */
export function applyTaskIntentToDeliveryPolicy(
  policy: EffectiveDeliveryPolicy,
  taskIntent?: TaskIntent,
): EffectiveDeliveryPolicy {
  if (taskIntent === 'plan' || taskIntent === 'ops') {
    return {
      ...policy,
      mode: 'manual',
      autoMerge: false,
      autoFixCi: false,
      autoFixConflict: false,
    }
  }
  return policy
}

function normalizeRepoPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
}

function escapeRegExpChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileGlobPattern(rawPattern: string): RegExp | null {
  let pattern = normalizeRepoPath(rawPattern)
  if (pattern.length === 0) return null
  if (pattern.endsWith('/')) pattern = `${pattern}**`

  let regex = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          // `**/` 匹配零层或多层目录前缀
          regex += '(?:.+/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (ch === '?') {
      regex += '[^/]'
    } else {
      regex += escapeRegExpChar(ch)
    }
  }
  regex += '$'
  return new RegExp(regex)
}

/** 使用确定性 glob 规则匹配仓库相对路径（支持 `*`、`**`、`?` 与目录后缀 `/`）。 */
export function matchHighRiskGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizeRepoPath(filePath)
  if (normalizedPath.length === 0) return false
  const re = compileGlobPattern(pattern)
  return re !== null && re.test(normalizedPath)
}

function formatHighRiskDowngradeReason(matches: readonly HighRiskPathMatch[]): string {
  const uniquePaths = [...new Set(matches.map(m => m.path))]
  const preview = uniquePaths.slice(0, 5).join('、')
  const suffix = uniquePaths.length > 5 ? ` 等 ${uniquePaths.length} 个文件` : ''
  const full = `命中高危路径（${preview}${suffix}），已确定性降级为 Draft PR 并禁用自动合并`
  return full.length <= 512 ? full : `${full.slice(0, 509)}...`
}

/**
 * 检查变更文件列表是否命中内置或项目自定义高危路径规则。
 */
export function evaluateHighRiskPaths(
  changedPaths: readonly string[],
  customHighRiskPaths?: readonly string[],
): HighRiskEvaluationResult {
  const compiledRules: Array<{ pattern: string; source: 'builtin' | 'project'; re: RegExp }> = []
  for (const pattern of BUILTIN_HIGH_RISK_PATHS) {
    const re = compileGlobPattern(pattern)
    if (re !== null) compiledRules.push({ pattern, source: 'builtin', re })
  }
  for (const raw of customHighRiskPaths ?? []) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const re = compileGlobPattern(trimmed)
    if (re !== null) compiledRules.push({ pattern: trimmed, source: 'project', re })
  }

  const matches: HighRiskPathMatch[] = []
  const matchedPaths = new Set<string>()
  for (const rawPath of changedPaths) {
    const normalized = normalizeRepoPath(rawPath)
    if (normalized.length === 0 || matchedPaths.has(normalized)) continue
    for (const rule of compiledRules) {
      if (rule.re.test(normalized)) {
        matchedPaths.add(normalized)
        matches.push({ path: normalized, pattern: rule.pattern, source: rule.source })
        break
      }
    }
  }

  if (matches.length === 0) {
    return { highRisk: false, matches: [] }
  }
  return {
    highRisk: true,
    matches,
    reason: formatHighRiskDowngradeReason(matches),
  }
}

/**
 * 评估 PR 变更体量是否超出 Blast Radius 自动合并红线（显式设为 `0` 或未设置时跳过对应维度）。
 */
export function evaluateBlastRadius(input: {
  changedFilesCount: number
  totalDiffLines: number
  maxAutoMergeFiles?: number
  maxAutoMergeDiffLines?: number
}): BlastRadiusEvaluationResult {
  const changedFilesCount = Math.max(0, Math.floor(input.changedFilesCount))
  const totalDiffLines = Math.max(0, Math.floor(input.totalDiffLines))
  const maxFiles =
    input.maxAutoMergeFiles !== undefined && input.maxAutoMergeFiles > 0
      ? Math.floor(input.maxAutoMergeFiles)
      : undefined
  const maxLines =
    input.maxAutoMergeDiffLines !== undefined && input.maxAutoMergeDiffLines > 0
      ? Math.floor(input.maxAutoMergeDiffLines)
      : undefined

  const violations: string[] = []
  if (maxFiles !== undefined && changedFilesCount > maxFiles) {
    violations.push(`变更文件数 ${changedFilesCount} 超过上限 ${maxFiles}`)
  }
  if (maxLines !== undefined && totalDiffLines > maxLines) {
    violations.push(`变更总行数 ${totalDiffLines} 超过上限 ${maxLines}`)
  }

  if (violations.length === 0) {
    return {
      exceeded: false,
      changedFilesCount,
      totalDiffLines,
      ...(maxFiles !== undefined ? { maxAutoMergeFiles: maxFiles } : {}),
      ...(maxLines !== undefined ? { maxAutoMergeDiffLines: maxLines } : {}),
    }
  }

  const full = `变更体量超出 Blast Radius 自动合并红线（${violations.join('，')}），已确定性降级为 Draft PR 并禁用自动合并`
  return {
    exceeded: true,
    changedFilesCount,
    totalDiffLines,
    ...(maxFiles !== undefined ? { maxAutoMergeFiles: maxFiles } : {}),
    ...(maxLines !== undefined ? { maxAutoMergeDiffLines: maxLines } : {}),
    reason: full.length <= 512 ? full : `${full.slice(0, 509)}...`,
  }
}
