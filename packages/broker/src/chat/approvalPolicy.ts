import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { ChatApprovalPolicyResponse } from '@starhive/protocol'

export interface ChatApprovalPolicyState {
  /** 全局 safe_read 封闭只读自动放行开关（默认开启）。 */
  safeReadAutoApprove: boolean
  /** 项目级开关覆盖：规范化 projectPath -> boolean。 */
  projectOverrides: Record<string, boolean>
}

export interface SafeReadAutoApproveResolution {
  enabled: boolean
  source: 'project' | 'global'
  projectPath?: string
}

export const DEFAULT_APPROVAL_POLICY_STATE: ChatApprovalPolicyState = {
  safeReadAutoApprove: true,
  projectOverrides: {},
}

export function approvalPolicyFilePath(root: string): string {
  return join(root, 'state', 'approval-policy.json')
}

/** 规范化项目路径：统一 `/` 分隔并去除末尾冗余斜杠，确保跨平台键一致。 */
export function normalizeApprovalPolicyProjectPath(projectPath: string): string {
  const normalized = projectPath.trim().replaceAll('\\', '/')
  if (normalized === '/' || /^[a-zA-Z]:\/$/.test(normalized)) return normalized
  return normalized.replace(/\/+$/, '')
}

function parsePolicyJson(raw: string): ChatApprovalPolicyState {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { safeReadAutoApprove: true, projectOverrides: {} }
    }
    const obj = parsed as Record<string, unknown>
    const safeReadAutoApprove =
      typeof obj.safeReadAutoApprove === 'boolean' ? obj.safeReadAutoApprove : true
    const projectOverrides: Record<string, boolean> = {}
    if (
      typeof obj.projectOverrides === 'object' &&
      obj.projectOverrides !== null &&
      !Array.isArray(obj.projectOverrides)
    ) {
      for (const [key, val] of Object.entries(obj.projectOverrides as Record<string, unknown>)) {
        const normKey = normalizeApprovalPolicyProjectPath(key)
        if (normKey.length > 0 && typeof val === 'boolean') {
          projectOverrides[normKey] = val
        }
      }
    }
    return { safeReadAutoApprove, projectOverrides }
  } catch {
    return { safeReadAutoApprove: true, projectOverrides: {} }
  }
}

/** 同步读取 `<root>/state/approval-policy.json`；文件不存在或损坏时安全回退默认开启。 */
export function readApprovalPolicySync(root: string): ChatApprovalPolicyState {
  try {
    const raw = readFileSync(approvalPolicyFilePath(root), 'utf8')
    return parsePolicyJson(raw)
  } catch {
    return { safeReadAutoApprove: true, projectOverrides: {} }
  }
}

/** 原子写入 `<root>/state/approval-policy.json`。 */
export function writeApprovalPolicySync(root: string, state: ChatApprovalPolicyState): void {
  const filePath = approvalPolicyFilePath(root)
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, filePath)
}

/** 解析指定项目（或全局）当前生效的 `safe_read` 自动放行开关。 */
export function resolveSafeReadAutoApprove(
  state: ChatApprovalPolicyState,
  projectPath?: string,
): SafeReadAutoApproveResolution {
  if (projectPath !== undefined && projectPath.trim().length > 0) {
    const normalized = normalizeApprovalPolicyProjectPath(projectPath)
    const override = state.projectOverrides[normalized]
    if (typeof override === 'boolean') {
      return { enabled: override, source: 'project', projectPath: normalized }
    }
    return { enabled: state.safeReadAutoApprove, source: 'global', projectPath: normalized }
  }
  return { enabled: state.safeReadAutoApprove, source: 'global' }
}

/** 供 agent-host 在每次审批到来时读取最新策略（开关变更立即生效，无需重启会话）。 */
export function resolveSafeReadAutoApproveForRoot(
  root: string,
  projectPath?: string,
): SafeReadAutoApproveResolution {
  return resolveSafeReadAutoApprove(readApprovalPolicySync(root), projectPath)
}

/** 构造 `chat.approvalPolicyGet` / `chat.approvalPolicySet` 协议响应。 */
export function buildApprovalPolicyResponse(
  state: ChatApprovalPolicyState,
  projectPath?: string,
): ChatApprovalPolicyResponse {
  const base: ChatApprovalPolicyResponse = {
    safeReadAutoApprove: state.safeReadAutoApprove,
    projectOverrides: { ...state.projectOverrides },
  }
  if (projectPath !== undefined && projectPath.trim().length > 0) {
    const resolved = resolveSafeReadAutoApprove(state, projectPath)
    base.effective = {
      projectPath: resolved.projectPath ?? normalizeApprovalPolicyProjectPath(projectPath),
      safeReadAutoApprove: resolved.enabled,
      source: resolved.source,
    }
  }
  return base
}

/** 应用一次策略变更并原子落盘，返回最新策略响应。 */
export function updateApprovalPolicySync(
  root: string,
  patch: {
    safeReadAutoApprove?: boolean
    projectPath?: string
    projectSafeReadAutoApprove?: boolean | null
  },
): ChatApprovalPolicyResponse {
  const current = readApprovalPolicySync(root)
  const next: ChatApprovalPolicyState = {
    safeReadAutoApprove:
      patch.safeReadAutoApprove !== undefined
        ? patch.safeReadAutoApprove
        : current.safeReadAutoApprove,
    projectOverrides: { ...current.projectOverrides },
  }
  if (patch.projectPath !== undefined) {
    const normalized = normalizeApprovalPolicyProjectPath(patch.projectPath)
    if (normalized.length > 0) {
      if (patch.projectSafeReadAutoApprove === null) {
        delete next.projectOverrides[normalized]
      } else if (typeof patch.projectSafeReadAutoApprove === 'boolean') {
        next.projectOverrides[normalized] = patch.projectSafeReadAutoApprove
      }
    }
  }
  writeApprovalPolicySync(root, next)
  return buildApprovalPolicyResponse(next, patch.projectPath)
}
