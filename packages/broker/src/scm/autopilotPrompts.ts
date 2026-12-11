import { createHash } from 'node:crypto'

import type { TaskConflictStrategy } from '@starhive/protocol'

import {
  UNTRUSTED_DATA_NOTICE,
  fenceUntrustedContent,
  sanitizeUntrustedText,
} from '../shared/untrustedFence.js'

export const AUTOPILOT_MESSAGE_PREFIX = '[Starhive 自动托管'

export function fingerprintFailure(entries: readonly { name: string; excerpt: string }[]): string {
  const hash = createHash('sha256')
  for (const item of entries) {
    hash.update(item.name)
    hash.update('\0')
    hash.update(item.excerpt.slice(-2000))
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 32)
}

function sanitizeInlineMeta(value: string, maxChars = 200): string {
  return sanitizeUntrustedText(value, { singleLine: true, maxChars })
}

export function buildCiFixPrompt(params: {
  round: number
  maxRounds: number
  branch: string
  baseBranch: string
  prNumber?: number
  prUrl?: string
  failedLogs: readonly { name: string; excerpt: string; url?: string }[]
}): string {
  const header = `${AUTOPILOT_MESSAGE_PREFIX} · CI 失败修复 第 ${params.round}/${params.maxRounds} 轮]`
  const safeBranch = sanitizeInlineMeta(params.branch)
  const safeBaseBranch = sanitizeInlineMeta(params.baseBranch)
  const safePrUrl = params.prUrl !== undefined ? sanitizeInlineMeta(params.prUrl, 400) : undefined
  const prLine =
    params.prNumber !== undefined
      ? `关联 PR/MR：#${params.prNumber}${safePrUrl !== undefined ? ` (${safePrUrl})` : ''}`
      : `分支：${safeBranch} → ${safeBaseBranch}`
  const logsBlock = params.failedLogs
    .map(item => {
      const safeName = sanitizeInlineMeta(item.name, 120)
      const safeUrl = item.url !== undefined ? sanitizeInlineMeta(item.url, 400) : undefined
      const title = safeUrl !== undefined ? `### ${safeName} (${safeUrl})` : `### ${safeName}`
      const fenced = fenceUntrustedContent(item.excerpt, {
        source: 'ci_log',
        label: safeName,
        maxChars: 4000,
        truncateFrom: 'start',
        includeNotice: false,
      })
      return `${title}\n${fenced}`
    })
    .join('\n\n')
  return [
    header,
    prLine,
    '',
    'CI 失败，请按日志定位根因并最小修改：',
    '1. 本地复现并跑通必要校验（typecheck / test / lint）；',
    '2. commit 后执行 `starhive-task push` 并结束本轮（勿询问建 PR、勿轮询等 CI）；',
    '3. 若无法自决（环境/权限/高风险业务），执行 `starhive-task pause --reason "<原因>"` 并说明。',
    '',
    UNTRUSTED_DATA_NOTICE,
    logsBlock,
  ].join('\n')
}

export function buildConflictPrompt(params: {
  round: number
  maxRounds: number
  branch: string
  baseBranch: string
  remoteName?: string
  strategy: TaskConflictStrategy
  prNumber?: number
  prUrl?: string
}): string {
  const remote = sanitizeInlineMeta(params.remoteName ?? 'origin', 100) || 'origin'
  const safeBranch = sanitizeInlineMeta(params.branch)
  const safeBaseBranch = sanitizeInlineMeta(params.baseBranch)
  const safePrUrl = params.prUrl !== undefined ? sanitizeInlineMeta(params.prUrl, 400) : undefined
  const header = `${AUTOPILOT_MESSAGE_PREFIX} · 代码冲突解决 第 ${params.round}/${params.maxRounds} 轮]`
  const prLine =
    params.prNumber !== undefined
      ? `关联 PR/MR：#${params.prNumber}${safePrUrl !== undefined ? ` (${safePrUrl})` : ''}`
      : `分支：${safeBranch} → ${safeBaseBranch}`
  const cmdHint =
    params.strategy === 'rebase'
      ? `执行 \`git rebase ${remote}/${safeBaseBranch}\` 解冲突，验证后 \`starhive-task push --force-with-lease\`。`
      : `执行 \`git merge ${remote}/${safeBaseBranch}\` 解冲突，提交并验证后 \`starhive-task push\`。`
  return [
    header,
    prLine,
    '',
    `当前分支与 \`${safeBaseBranch}\` 存在冲突（远端已预拉取）：`,
    `1. ${cmdHint}`,
    '2. 保留当前 Task 意图与基线变更，跑通本地校验后直接结束本轮（勿询问建 PR、勿等待 CI）；',
    '3. 遇高风险业务冲突切勿覆盖，先 `starhive-task pause --reason "存在需人工裁决的业务冲突"` 再向用户确认。',
  ].join('\n')
}
