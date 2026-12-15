import {
  DEFAULT_ENGINE,
  type EngineName,
  type HostAgentScope,
  type HostProposal,
  type TaskDeliveryOverride,
} from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { deviceWorkspacePathFor, ensureDeviceWorkspace } from './deviceWorkspace.js'
import { normalizeProjectPath } from './storeHelpers.js'
import { taskProjectOf, type HostCreateTaskInput } from './taskBridgeHelpers.js'

const CHAT_EVIDENCE_REF_RE = /^chat:([^:\s]+)/

/**
 * 从提案的 `evidenceRefs`（如 `chat:<chatId>`）中推导唯一关联的已托管项目路径。
 * - 若所有可解析的 `chat:...` 证据均归属于同一已托管项目（排除 `deviceWorkspacePath`），返回该项目路径；
 * - 若无匹配会话、会话归属非托管目录，或跨越多个不同托管项目，返回 `undefined`。
 */
export async function resolveProposalEvidenceProjectPath(
  brokerRoot: string,
  evidenceRefs: readonly string[] | undefined,
  isManagedProject: (projectPath: string) => boolean,
  deviceWorkspacePath: string,
): Promise<string | undefined> {
  if (evidenceRefs === undefined || evidenceRefs.length === 0) return undefined
  const seenChatIds = new Set<string>()
  const matchedProjects = new Set<string>()
  const normalizedDeviceWs = normalizeProjectPath(deviceWorkspacePath)
  for (const ref of evidenceRefs) {
    const match = CHAT_EVIDENCE_REF_RE.exec(ref.trim())
    const chatId = match?.[1]
    if (!chatId || seenChatIds.has(chatId)) continue
    seenChatIds.add(chatId)
    const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
    if (meta === null) continue
    const projectPath = normalizeProjectPath(taskProjectOf(meta))
    if (projectPath.length === 0 || projectPath === normalizedDeviceWs || !isManagedProject(projectPath)) {
      return undefined
    }
    matchedProjects.add(projectPath)
    if (matchedProjects.size > 1) return undefined
  }
  return matchedProjects.size === 1 ? [...matchedProjects][0] : undefined
}

/** 提案落盘前将设备级单项目证据提案收敛为项目级 scope。 */
export async function resolveProposalScopeForCreation(
  brokerRoot: string,
  baseScope: HostAgentScope,
  evidenceRefs: readonly string[] | undefined,
  isManagedProject?: (projectPath: string) => boolean,
): Promise<HostAgentScope> {
  if (baseScope.kind !== 'device' || isManagedProject === undefined) return baseScope
  const inferred = await resolveProposalEvidenceProjectPath(
    brokerRoot,
    evidenceRefs,
    isManagedProject,
    deviceWorkspacePathFor(brokerRoot),
  )
  return inferred !== undefined ? { kind: 'project', projectPath: inferred } : baseScope
}

/**
 * 为待派发提案解析最终执行目标目录并构造 `HostCreateTaskInput`：
 * - 项目级提案：直接使用 `proposal.scope.projectPath`；
 * - 设备级提案（含历史存量）：优先从 `evidenceRefs` 推导唯一关联的已托管项目，
 *   未命中唯一项目时自动初始化并派发至设备级独立工作区 `deviceWorkspacePath`。
 */
export async function buildApprovedProposalTaskInput(
  deps: {
    brokerRoot: string
    deviceWorkspacePath: string
    listManagedProjects: () => string[]
    getGit?: () => GitManager | undefined
  },
  proposal: HostProposal,
  options: {
    userNote?: string
    engine?: EngineName
    model?: string
    allowSharedInplace?: boolean
    deliveryOverride?: TaskDeliveryOverride
  } = {},
): Promise<HostCreateTaskInput> {
  let targetProjectPath: string
  let isDeviceWorkspace = false
  if (proposal.scope.kind === 'project') {
    targetProjectPath = proposal.scope.projectPath
  } else {
    const managedSet = new Set(deps.listManagedProjects().map(normalizeProjectPath))
    const inferredProject = await resolveProposalEvidenceProjectPath(
      deps.brokerRoot,
      proposal.evidenceRefs,
      p => managedSet.has(normalizeProjectPath(p)),
      deps.deviceWorkspacePath,
    )
    if (inferredProject !== undefined) {
      targetProjectPath = inferredProject
    } else {
      targetProjectPath = await ensureDeviceWorkspace(deps.brokerRoot, deps.getGit?.())
      isDeviceWorkspace = true
    }
  }
  const deliveryRequirement = isDeviceWorkspace
    ? '## 交付要求\n请严格按上述已确认方案在当前设备级独立 Worktree 工作区中实现并完成本地测试验证。'
    : '## 交付要求\n请严格按上述已确认方案在当前独立 Worktree 中实现并完成本地测试验证。'
  const promptParts = [
    `## 背景与诊断上下文\n${proposal.context}`,
    `## 已确认修改方案\n${proposal.proposedPlan}`,
    proposal.affectedFiles.length > 0
      ? `## 预计涉及文件\n${proposal.affectedFiles.map(f => `- ${f}`).join('\n')}`
      : '',
    proposal.verificationPlan ? `## 验证计划\n${proposal.verificationPlan}` : '',
    options.userNote && options.userNote.trim().length > 0
      ? `## 用户确认附言与补充约束\n${options.userNote.trim()}`
      : '',
    deliveryRequirement,
  ].filter(Boolean)

  return {
    projectPath: targetProjectPath,
    title: proposal.title,
    prompt: promptParts.join('\n\n'),
    engine: options.engine ?? proposal.suggestedEngine ?? DEFAULT_ENGINE,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
    ...(options.deliveryOverride !== undefined ? { deliveryOverride: options.deliveryOverride } : {}),
    ...(proposal.triggerOrigin !== undefined ? { triggerOrigin: proposal.triggerOrigin } : {}),
  }
}
