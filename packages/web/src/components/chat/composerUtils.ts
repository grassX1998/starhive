import type { ChatAttachment, ChatEngine, ChatMention, ChatMode, ChatSendDelivery, ChatSendV3Input } from '@starhive/protocol'

import { CHAT_MODE_LABELS, CHAT_UI } from '../../copy'
import { isMac } from '../../hooks/useHotkeys'

export interface ComposerModeOption {
  value: ChatMode
  label: string
}

export interface ComposerSendOptions {
  delivery?: ChatSendDelivery
  /** 排队条与本地回显用的预览文本。 */
  displayText: string
  mentions?: readonly ChatMention[]
}

export type ComposerPop = 'slash' | 'mention' | 'model' | 'send' | null

export const EFFORT_LABEL: Record<string, string> = {
  low: CHAT_UI.effortLow,
  medium: CHAT_UI.effortMedium,
  high: CHAT_UI.effortHigh,
  max: CHAT_UI.effortMax,
}

/** 运行中切换权限模式即时生效的引擎（Claude 的 setPermissionMode、Antigravity 的 session/set_mode）。 */
export const IMMEDIATE_MODE_ENGINES: ReadonlySet<ChatEngine> = new Set<ChatEngine>(['claude', 'agy'])

export const MOD = isMac() ? '⌘' : 'Ctrl+'

export function attachmentLabel(attachment: ChatAttachment): string {
  const name = attachment.path.split('/').pop() ?? attachment.path
  if (attachment.kind === 'selection' && attachment.startLine !== undefined) {
    return CHAT_UI.selectionAttachment(name, attachment.startLine, attachment.endLine ?? attachment.startLine)
  }
  return CHAT_UI.fileAttachment(name)
}

export function modeOptions(engine: ChatEngine, modes: readonly ChatMode[]): ComposerModeOption[] {
  const labels = CHAT_MODE_LABELS[engine] ?? {}
  return modes.map(value => ({ value, label: labels[value] ?? value }))
}

export function fuzzy(text: string, query: string): boolean {
  if (query === '') return true
  const target = text.toLowerCase()
  const needle = query.toLowerCase()
  if (target.includes(needle)) return true
  let index = 0
  for (const char of target) {
    if (char === needle[index]) index += 1
    if (index === needle.length) return true
  }
  return index === needle.length
}

/** UUID 用于 v3 消息关联；环境不支持时退回随机字符串。 */
export function newClientMessageId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  return `cm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** 把输入文本解析成 v3 input；`/` 与 `!` 只在确实匹配目录/命令模式时才类型化。 */
export function buildInput(
  text: string,
  shell: boolean,
  commands: readonly { name: string }[],
  mentions: readonly ChatMention[],
): ChatSendV3Input | null {
  if (shell) {
    return text === '' ? null : { kind: 'shell', command: text }
  }
  if (text.startsWith('/')) {
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text)
    const name = match?.[1]
    if (name !== undefined && commands.some(command => command.name === name)) {
      const args = match?.[2]?.trim()
      return args === undefined || args === '' ? { kind: 'command', name } : { kind: 'command', name, args }
    }
  }
  return {
    kind: 'prompt',
    text,
    ...(mentions.length === 0 ? {} : { mentions: [...mentions] }),
  }
}
