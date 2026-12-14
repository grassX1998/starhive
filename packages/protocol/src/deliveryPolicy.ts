import type { ProjectDeliveryDefaults } from './scm.js'
import type { ProjectDeliveryMode, TaskDeliveryOverride } from './scmStatus.js'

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

export interface EffectiveDeliveryPolicy {
  mode: ProjectDeliveryMode
  autoMerge: boolean
  autoFixCi: boolean
  autoFixConflict: boolean
  draft: boolean
  /** 项目自定义高危路径规则（评估时与 BUILTIN_HIGH_RISK_PATHS 合并）。 */
  highRiskPaths: string[]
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
 * 优先级 `deliveryOverride` > `ProjectDeliveryDefaults` > 默认 `prompt`。
 *
 * 向后兼容：
 * - 未配置 `mode` 且 `deliveryPromptEnabled === false` 时映射为 `manual`；
 * - 未配置 `mode` 且 `deliveryPromptEnabled` 未设置或为 `true` 时映射为 `prompt`；
 * - `autopilot` 模式下 `autoMerge` / `autoFixCi` / `autoFixConflict` 缺省均为 `true`，
 *   其他模式下缺省均为 `false`。
 */
export function resolveEffectiveDeliveryPolicy(
  defaults?: ProjectDeliveryDefaults,
  override?: TaskDeliveryOverride,
): EffectiveDeliveryPolicy {
  const mode: ProjectDeliveryMode =
    override?.mode ??
    defaults?.mode ??
    (defaults?.deliveryPromptEnabled === false ? 'manual' : 'prompt')

  const modeDefaultToggle = mode === 'autopilot'
  const autoMerge = override?.autoMerge ?? defaults?.autoMerge ?? modeDefaultToggle
  const autoFixCi = override?.autoFixCi ?? defaults?.autoFixCi ?? modeDefaultToggle
  const autoFixConflict =
    override?.autoFixConflict ?? defaults?.autoFixConflict ?? modeDefaultToggle
  const draft = override?.draft ?? false

  const seen = new Set<string>()
  const highRiskPaths: string[] = []
  for (const raw of defaults?.highRiskPaths ?? []) {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    highRiskPaths.push(trimmed)
  }

  return {
    mode,
    autoMerge,
    autoFixCi,
    autoFixConflict,
    draft,
    highRiskPaths,
  }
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
