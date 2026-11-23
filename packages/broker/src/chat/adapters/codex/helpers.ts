import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatMode,
  ChatToolStatus,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'

export const CODEX_APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://']
export const CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
export const REQUEST_TIMEOUT_MS = 15_000
export const CLOSE_GRACE_MS = 2_000
export const SIGTERM_GRACE_MS = 1_000
export const SECRET_MIN_LENGTH = 8
export const STDERR_TAIL_CHARS = 4_096
export const SUMMARY_LIMIT = 200

export const COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
export const FILE_APPROVAL = 'item/fileChange/requestApproval'
export const LEGACY_EXEC_APPROVAL = 'execCommandApproval'
export const LEGACY_PATCH_APPROVAL = 'applyPatchApproval'

export interface ModeSettings {
  approvalPolicy: 'on-request' | 'never'
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  sandboxPolicy: Record<string, unknown>
}

/** 协议层三种 Codex 模式 → app-server 的审批策略与沙箱。 */
export const MODE_SETTINGS: Record<'read-only' | 'auto' | 'full-access', ModeSettings> = {
  'read-only': {
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  },
  auto: {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
  },
  'full-access': {
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
  },
}

export async function referencesModelCatalog(configDir: string): Promise<boolean> {
  try {
    const toml = await readFile(join(configDir, 'config.toml'), 'utf8')
    return /^\s*model_catalog_json\s*=/m.test(toml)
  } catch {
    return false
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function modeSettings(mode: ChatMode): ModeSettings {
  if (mode === 'read-only' || mode === 'auto' || mode === 'full-access') {
    return MODE_SETTINGS[mode]
  }
  throw new Error(`mode ${mode} is not supported by codex`)
}

/**
 * app-server v2 UserInput：图片走 `localImage{path}`（host 与引擎同机，由 codex 自行读取），
 * 文本与其余附件拼成一个 text 项；纯图片消息不发空 text。
 */
export function buildUserInput(text: string, attachments: readonly ChatAttachment[]): unknown[] {
  const input: unknown[] = attachments
    .filter(attachment => attachment.kind === 'image')
    .map(attachment => ({ type: 'localImage', path: attachment.path }))
  const composed = formatUserInput(
    text,
    attachments.filter(attachment => attachment.kind !== 'image'),
  )
  if (composed.length > 0 || input.length === 0) input.push({ type: 'text', text: composed })
  return input
}

/** 附件按「路径（+行号）」列表拼进文本；有内容时附 fenced 代码块。 */
function formatUserInput(text: string, attachments: readonly ChatAttachment[]): string {
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const location = attachmentLocation(attachment)
    if (attachment.text !== undefined && attachment.text.length > 0) {
      return `- ${location}\n\`\`\`\n${attachment.text}\n\`\`\``
    }
    return `- ${location}`
  })
  return `${text}\n\n附加的上下文：\n${blocks.join('\n')}`
}

function attachmentLocation(attachment: ChatAttachment): string {
  if (attachment.kind === 'selection' && attachment.startLine !== undefined) {
    const end = attachment.endLine !== undefined ? `-${attachment.endLine}` : ''
    return `${attachment.path}:${attachment.startLine}${end}`
  }
  return attachment.path
}

export function toolStatus(status: unknown, completed: boolean): ChatToolStatus {
  if (status === 'completed') return 'succeeded'
  if (
    status === 'failed' ||
    status === 'declined' ||
    status === 'errored' ||
    status === 'interrupted'
  ) {
    return 'failed'
  }
  return completed ? 'succeeded' : 'running'
}

export function approvalChoices(available: unknown): ChatApprovalDecision[] {
  if (!Array.isArray(available)) return ['once', 'session', 'reject']
  const values = new Set(available.filter((value): value is string => typeof value === 'string'))
  const choices: ChatApprovalDecision[] = []
  if (values.has('accept') || values.has('approved')) choices.push('once')
  if (values.has('acceptForSession') || values.has('approved_for_session')) choices.push('session')
  if (
    values.has('decline') ||
    values.has('cancel') ||
    values.has('denied') ||
    values.has('abort')
  ) {
    choices.push('reject')
  }
  return choices.length > 0 ? choices : ['reject']
}

export function approvalResult(
  method: string,
  decision: ChatApprovalDecision,
): Record<string, unknown> {
  if (method === COMMAND_APPROVAL || method === FILE_APPROVAL) {
    return {
      decision:
        decision === 'once' ? 'accept' : decision === 'session' ? 'acceptForSession' : 'decline',
    }
  }
  // 旧版 execCommandApproval / applyPatchApproval 使用 ReviewDecision。
  return {
    decision:
      decision === 'once'
        ? 'approved'
        : decision === 'session'
          ? 'approved_for_session'
          : { denied: { rejection: '用户拒绝' } },
  }
}

export function buildCodexApproval(
  nativeRef: string,
  method: string,
  params: Record<string, unknown>,
): Extract<AdapterEvent, { type: 'approval' }> | null {
  if (method === COMMAND_APPROVAL) {
    const command = typeof params.command === 'string' ? params.command : undefined
    const writeStdin = params.kind === 'writeStdin'
    return {
      type: 'approval',
      nativeRef,
      kind: writeStdin ? 'other' : 'command',
      tool: writeStdin ? 'write_stdin' : 'exec_command',
      summary:
        command !== undefined ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '请求运行命令',
      ...(typeof params.cwd === 'string' && params.cwd.length > 0 ? { target: params.cwd } : {}),
      ...(command !== undefined ? { command } : {}),
      choices: approvalChoices(params.availableDecisions),
    }
  }
  if (method === FILE_APPROVAL) {
    const reason = typeof params.reason === 'string' ? params.reason : ''
    return {
      type: 'approval',
      nativeRef,
      kind: 'file',
      tool: 'apply_patch',
      summary: reason.length > 0 ? truncate(reason, SUMMARY_LIMIT) : '请求修改文件',
      ...(typeof params.grantRoot === 'string' && params.grantRoot.length > 0
        ? { target: params.grantRoot }
        : {}),
      choices: ['once', 'session', 'reject'],
    }
  }
  if (method === LEGACY_EXEC_APPROVAL) {
    const parts = Array.isArray(params.command)
      ? params.command.filter((part): part is string => typeof part === 'string')
      : []
    const command = parts.join(' ')
    return {
      type: 'approval',
      nativeRef,
      kind: 'command',
      tool: 'exec_command',
      summary:
        command.length > 0 ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '请求运行命令',
      ...(typeof params.cwd === 'string' && params.cwd.length > 0 ? { target: params.cwd } : {}),
      ...(command.length > 0 ? { command } : {}),
      choices: ['once', 'session', 'reject'],
    }
  }
  if (method === LEGACY_PATCH_APPROVAL) {
    const reason = typeof params.reason === 'string' ? params.reason : ''
    return {
      type: 'approval',
      nativeRef,
      kind: 'file',
      tool: 'apply_patch',
      summary: reason.length > 0 ? truncate(reason, SUMMARY_LIMIT) : '请求修改文件',
      ...(typeof params.grantRoot === 'string' && params.grantRoot.length > 0
        ? { target: params.grantRoot }
        : {}),
      choices: ['once', 'session', 'reject'],
    }
  }
  return null
}

export function extractErrorMessage(params: Record<string, unknown>): string | undefined {
  const error = isRecord(params.error) ? params.error : params
  return typeof error.message === 'string' ? error.message : undefined
}

export function extractTurnError(turn: Record<string, unknown>): string | undefined {
  if (!isRecord(turn.error)) return undefined
  return typeof turn.error.message === 'string' ? turn.error.message : undefined
}

/** 认证错误优先，其次网络，其余归 engine。 */
export function classifyError(message: string): 'auth' | 'network' | 'engine' {
  if (/(401|403|unauthor|invalid_api_key|authentication|api key|credential)/i.test(message)) {
    return 'auth'
  }
  if (
    /(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket|connection|fetch failed|stream disconnected|timeout)/i.test(
      message,
    )
  ) {
    return 'network'
  }
  return 'engine'
}

export function countDiff(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return { added, removed }
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value
}

export function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? '' : text
  } catch {
    return ''
  }
}
