import { createHash } from 'node:crypto'

import type { TaskConflictStrategy } from '@starhive/protocol'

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
  const prLine =
    params.prNumber !== undefined
      ? `关联 PR/MR：#${params.prNumber}${params.prUrl !== undefined ? ` (${params.prUrl})` : ''}`
      : `分支：${params.branch} → ${params.baseBranch}`
  const logsBlock = params.failedLogs
    .map(item => {
      const title = item.url !== undefined ? `### ${item.name} (${item.url})` : `### ${item.name}`
      return `${title}\n\`\`\`\n${item.excerpt.slice(-4000)}\n\`\`\``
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
  const remote = params.remoteName ?? 'origin'
  const header = `${AUTOPILOT_MESSAGE_PREFIX} · 代码冲突解决 第 ${params.round}/${params.maxRounds} 轮]`
  const prLine =
    params.prNumber !== undefined
      ? `关联 PR/MR：#${params.prNumber}${params.prUrl !== undefined ? ` (${params.prUrl})` : ''}`
      : `分支：${params.branch} → ${params.baseBranch}`
  const cmdHint =
    params.strategy === 'rebase'
      ? `执行 \`git rebase ${remote}/${params.baseBranch}\` 解冲突，验证后 \`starhive-task push --force-with-lease\`。`
      : `执行 \`git merge ${remote}/${params.baseBranch}\` 解冲突，提交并验证后 \`starhive-task push\`。`
  return [
    header,
    prLine,
    '',
    `当前分支与 \`${params.baseBranch}\` 存在冲突（远端已预拉取）：`,
    `1. ${cmdHint}`,
    '2. 保留当前 Task 意图与基线变更，跑通本地校验后直接结束本轮（勿询问建 PR、勿等待 CI）；',
    '3. 遇高风险业务冲突切勿覆盖，先 `starhive-task pause --reason "存在需人工裁决的业务冲突"` 再向用户确认。',
  ].join('\n')
}
