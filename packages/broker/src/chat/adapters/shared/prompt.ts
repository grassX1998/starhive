import { readFile } from 'node:fs/promises'

import { hasInplaceBranchDrift, type ChatAttachment } from '@starhive/protocol'

import type { EngineRuntime } from '../../contracts.js'

export type ImageBlockFormat = 'anthropic' | 'acp'

/**
 * 读取图片附件为指定引擎协议的 base64 image 内容块（host 层已校验路径与 MIME）。
 * - `'anthropic'`：Claude stream-json `{ type: 'image', source: { type: 'base64', media_type, data } }`
 * - `'acp'`：Agy ACP `{ type: 'image', mimeType, data }`
 */
export async function readImageBlocks(
  attachments: readonly ChatAttachment[],
  format: ImageBlockFormat,
): Promise<unknown[]> {
  const blocks: unknown[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || attachment.mimeType === undefined) continue
    const data = (await readFile(attachment.path)).toString('base64')
    if (format === 'anthropic') {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: attachment.mimeType, data },
      })
    } else {
      blocks.push({ type: 'image', mimeType: attachment.mimeType, data })
    }
  }
  return blocks
}

function formatLineRangeLabel(attachment: ChatAttachment): string {
  const { startLine, endLine } = attachment
  if (startLine === undefined) return ''
  if (endLine !== undefined && endLine !== startLine) return `（第 ${startLine}-${endLine} 行）`
  return `（第 ${startLine} 行）`
}

/** Claude 风格：将非图片附件以 `[附加选区/文件：…]` 前置拼接到用户正文之前。 */
export function composeUserText(text: string, allAttachments: readonly ChatAttachment[]): string {
  const attachments = allAttachments.filter(attachment => attachment.kind !== 'image')
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const label = attachment.kind === 'selection' ? '选区' : '文件'
    const lines = formatLineRangeLabel(attachment)
    const header = `[附加${label}：${attachment.path}${lines}]`
    if (attachment.text === undefined || attachment.text.length === 0) return header
    return `${header}\n\`\`\`\n${attachment.text}\n\`\`\``
  })
  return `${blocks.join('\n\n')}\n\n${text}`
}

/**
 * 将非图片附件追加到用户正文之后：
 * - `'opencode'`：`\n\n--- 附件：<path>（第 a-b 行） ---\n<body>`
 * - `'agy'`：`\n\n附加的上下文：\n- <path>:<start>-<end>\n\`\`\`\n<body>\n\`\`\``（正文在前以保留首字符转义规则）
 */
export function formatPrompt(
  text: string,
  attachments: readonly ChatAttachment[],
  style: 'opencode' | 'agy' = 'opencode',
): string {
  if (attachments.length === 0) return text
  if (style === 'agy') {
    const blocks = attachments.map(attachment => {
      const location =
        attachment.kind === 'selection' && attachment.startLine !== undefined
          ? `${attachment.path}:${attachment.startLine}${attachment.endLine !== undefined ? `-${attachment.endLine}` : ''}`
          : attachment.path
      if (attachment.text !== undefined && attachment.text.length > 0) {
        return `- ${location}\n\`\`\`\n${attachment.text}\n\`\`\``
      }
      return `- ${location}`
    })
    return `${text}\n\n附加的上下文：\n${blocks.join('\n')}`
  }
  const parts = [text]
  for (const attachment of attachments) {
    const range =
      attachment.startLine !== undefined
        ? `（第 ${attachment.startLine}-${attachment.endLine ?? attachment.startLine} 行）`
        : ''
    const body =
      attachment.text !== undefined && attachment.text.length > 0
        ? attachment.text
        : '（内容未随消息提供，请读取该文件）'
    parts.push(`\n\n--- 附件：${attachment.path}${range} ---\n${body}`)
  }
  return parts.join('')
}

/** 仅在 Task Worktree PR 交付模式下返回待注入的 taskDeliveryBrief。 */
export function resolveTaskDeliveryBrief(
  runtime: Pick<EngineRuntime, 'env' | 'taskDeliveryBrief'>,
): string | undefined {
  const deliveryMode = runtime.env.STARHIVE_TASK_DELIVERY_MODE
  if (
    runtime.env.STARHIVE_TASK_MODE !== '1' ||
    (deliveryMode !== undefined && deliveryMode !== 'pr') ||
    runtime.env.STARHIVE_TASK_SCM_BOUND === '0'
  ) {
    return undefined
  }
  const brief = runtime.taskDeliveryBrief
  return brief !== undefined && brief.length > 0 ? brief : undefined
}

/** 仅在托管项目 Task / Subtask 模式下按需返回只读项目 Layer 0 记忆索引块（≤ 1KB，字节稳定）。 */
export function resolveTaskProjectMemoryBrief(
  runtime: Pick<EngineRuntime, 'env' | 'taskProjectMemoryIndex'>,
): string | undefined {
  if (runtime.env.STARHIVE_TASK_MODE !== '1') return undefined
  const idx = runtime.taskProjectMemoryIndex?.trim()
  if (idx === undefined || idx.length === 0) return undefined
  return `## 项目长期记忆索引（只读参考）\n${idx}`
}

/** 仅在 inplace Git 任务存在主目录分支偏差时返回系统提示词告警。 */
export function resolveTaskInplaceBranchWarning(
  env: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (env?.STARHIVE_TASK_MODE !== '1' || env.STARHIVE_TASK_WORKSPACE_MODE !== 'inplace') {
    return undefined
  }
  const currentBranch = env.STARHIVE_TASK_INPLACE_BRANCH?.trim() || undefined
  const defaultBranch = env.STARHIVE_TASK_DEFAULT_BRANCH?.trim() || undefined
  const isDetached = env.STARHIVE_TASK_INPLACE_DETACHED === '1'
  const rawBehind = env.STARHIVE_TASK_INPLACE_BEHIND
  const parsedBehind = rawBehind !== undefined ? Number.parseInt(rawBehind, 10) : Number.NaN
  const behindDefaultBranch =
    Number.isFinite(parsedBehind) && parsedBehind > 0 ? parsedBehind : undefined
  const dirty = env.STARHIVE_TASK_INPLACE_DIRTY === '1'
  if (
    !hasInplaceBranchDrift({
      ...(currentBranch !== undefined ? { currentBranch } : {}),
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
      ...(isDetached ? { isDetached: true } : {}),
      ...(behindDefaultBranch !== undefined ? { behindDefaultBranch } : {}),
    })
  ) {
    return undefined
  }

  const location = isDetached ? 'detached HEAD' : `分支 \`${currentBranch ?? 'HEAD'}\``
  const reasons: string[] = []
  if (isDetached) {
    reasons.push(
      defaultBranch !== undefined ? `偏离默认分支 \`${defaultBranch}\`` : '未检出任何分支',
    )
  } else if (
    currentBranch !== undefined &&
    defaultBranch !== undefined &&
    currentBranch !== defaultBranch
  ) {
    reasons.push(`偏离默认分支 \`${defaultBranch}\``)
  }
  if (behindDefaultBranch !== undefined) {
    reasons.push(`落后默认分支 ${behindDefaultBranch} commits`)
  }
  if (dirty) {
    reasons.push('存在未提交改动')
  }
  const checkCmd =
    defaultBranch !== undefined
      ? `git show origin/${defaultBranch}:<path>`
      : 'git show origin/<defaultBranch>:<path>'
  return `⚠️ 主目录分支偏差告警：当前主目录位于 ${location}（${reasons.join(' / ')}），当前只读工作区文件可能非最新代码；核查最新源码请优先使用 \`${checkCmd}\` 或提醒用户确认基准版本。`
}

/** 仅在只读 detached worktree 模式下返回只读快照说明。 */
export function resolveTaskDetachedReadonlyNote(
  env: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (env?.STARHIVE_TASK_MODE !== '1' || env.STARHIVE_TASK_DETACHED_READONLY !== '1') {
    return undefined
  }
  const baseBranch = env.STARHIVE_TASK_BASE_BRANCH?.trim() || 'HEAD'
  const baseCommit = env.STARHIVE_TASK_BASE_COMMIT?.trim()
  const refLabel = baseCommit ? `${baseBranch}@${baseCommit.slice(0, 8)}` : baseBranch
  return `📌 只读快照工作区：当前目录为基于 \`${refLabel}\` 检出的隔离只读 detached worktree，请勿修改代码；任务归档时将自动清理该临时工作区。`
}

/** 仅在非 Git 工作区（copy 隔离副本或 inplace 主目录）模式下返回统一工作区指引。 */
export function resolveTaskNonGitWorkspaceNote(
  env: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (env?.STARHIVE_TASK_MODE !== '1' || env.STARHIVE_TASK_VCS !== 'non-git') {
    return undefined
  }
  const wsMode = env.STARHIVE_TASK_WORKSPACE_MODE
  if (wsMode === 'copy') {
    return '📌 非 Git 隔离副本工作区（copy 模式）：当前目录为受控隔离副本，修改不会直接覆盖主目录；严禁执行 `git commit` / `git push` 或创建 PR；完成开发与验证后请直接汇报改动文件与验证摘要，交由用户或控制面决定回写主目录。'
  }
  if (wsMode === 'inplace') {
    return '📌 非 Git 项目主目录工作区（inplace 模式）：当前直接在项目主目录中工作（Starhive 已采集启动前基线快照支持回滚）；严禁执行 `git commit` / `git push` 或创建 PR；完成开发与验证后请直接汇报改动文件与验证摘要。'
  }
  return undefined
}

/** 合并 Task 会话条件注入块（只读快照说明 / 非 Git 工作区指引 / 主目录分支偏差告警 + 交付引导 + 项目只读记忆索引）；无内容时返回 undefined。 */
export function resolveTaskAppendPrompt(
  runtime: Pick<EngineRuntime, 'env' | 'taskDeliveryBrief' | 'taskProjectMemoryIndex'>,
): string | undefined {
  const parts: string[] = []
  const detachedNote = resolveTaskDetachedReadonlyNote(runtime.env)
  if (detachedNote !== undefined) parts.push(detachedNote)
  const nonGitNote = resolveTaskNonGitWorkspaceNote(runtime.env)
  if (nonGitNote !== undefined) parts.push(nonGitNote)
  const branchWarning = resolveTaskInplaceBranchWarning(runtime.env)
  if (branchWarning !== undefined) parts.push(branchWarning)
  const delivery = resolveTaskDeliveryBrief(runtime)
  if (delivery !== undefined) parts.push(delivery)
  const memory = resolveTaskProjectMemoryBrief(runtime)
  if (memory !== undefined) parts.push(memory)
  return parts.length > 0 ? parts.join('\n\n') : undefined
}
