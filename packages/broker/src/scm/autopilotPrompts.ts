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
    '远端 CI 检查失败，请按以下步骤自动修复：',
    '1. 根据下方失败日志定位根因，做最小必要修改；',
    '2. 在本地复现并运行必要的校验（如 typecheck / test / lint）确保通过；',
    '3. 提交修改并执行 `starhive-task push` 推送到当前分支后直接结束本轮（无需重复询问是否建 PR，也不要在终端轮询等待 CI）；',
    '4. 如遇无法自行解决的环境/权限/高风险业务问题，请执行 `starhive-task pause --reason "<原因>"` 并向用户说明。',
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
      ? `执行 \`git rebase ${remote}/${params.baseBranch}\` 解决冲突，验证通过后使用 \`starhive-task push --force-with-lease\` 推送。`
      : `执行 \`git merge ${remote}/${params.baseBranch}\` 解决冲突，提交合并结果并验证通过后使用 \`starhive-task push\` 推送。`
  return [
    header,
    prLine,
    '',
    `检测到当前分支与目标基线 \`${params.baseBranch}\` 存在代码冲突（已预先拉取最新远端引用）。请按以下步骤处理：`,
    `1. ${cmdHint}`,
    '2. 解决冲突时保留当前 Task 的核心改动与基线最新变更，并运行本地校验确认构建与测试通过；',
    '3. 推送完成后直接结束本轮（无需重复询问建 PR，也不要在终端等待 CI）；',
    '4. 如果冲突涉及高风险业务逻辑难以自动裁决，切勿盲目覆盖——请立即执行 `starhive-task pause --reason "存在需人工裁决的业务冲突"` 并通过问题卡向用户确认。',
  ].join('\n')
}
