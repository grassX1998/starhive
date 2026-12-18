import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { copyTextToClipboard } from '../../lib/clipboard'
import { BotForwardContext } from './BotForwardContext'

export interface ParsedForwardFence {
  targetBotId: string
  label?: string
}

const COLON_FORWARD_RE = /(?:^|\s)language-forward:bot:([A-Za-z0-9._:-]+)(?:\s|$)/i
const LANG_FORWARD_RE = /(?:^|\s)language-forward(?:\s|$)/i
const META_BOT_RE = /^bot:([A-Za-z0-9._:-]+)(?:\s+(.+))?$/i

/**
 * 解析 `forward` 转发代码块围栏信息：
 * - 支持 ```` ```forward bot:<botId> ````（含可选备注标签）
 * - 兼容 ```` ```forward:bot:<botId> ````
 * 不合法或缺少 botId 时返回 null，交由普通 `CodeBlock` 渲染。
 */
export function parseForwardFence(
  className: string | undefined,
  meta: string | undefined,
): ParsedForwardFence | null {
  const cls = className ?? ''
  const trimmedMeta = meta?.trim() ?? ''

  const colonMatch = COLON_FORWARD_RE.exec(cls)
  if (colonMatch?.[1] !== undefined) {
    return {
      targetBotId: colonMatch[1],
      ...(trimmedMeta !== '' ? { label: trimmedMeta } : {}),
    }
  }

  if (LANG_FORWARD_RE.test(cls) && trimmedMeta !== '') {
    const metaMatch = META_BOT_RE.exec(trimmedMeta)
    if (metaMatch?.[1] !== undefined) {
      const label = metaMatch[2]?.trim()
      return {
        targetBotId: metaMatch[1],
        ...(label !== undefined && label !== '' ? { label } : {}),
      }
    }
  }

  return null
}

type CopyState = 'idle' | 'copied' | 'failed'

/**
 * 跨 Bot 转发专用卡片（```forward bot:<botId>）：
 * - 展示目标 Bot 名称 / 离线状态 / 缺失态提示；
 * - 支持一键复制与「安全预填目标 Bot 草稿并跳转」（绝不自动发送，已有草稿自动追加）；
 * - 无 `BotForwardContext` 时自动降级为纯复制卡片。
 */
export function ForwardBlock({
  targetBotId,
  label,
  code,
}: {
  targetBotId: string
  label?: string | undefined
  code: string
}): ReactNode {
  const ctx = useContext(BotForwardContext)
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    },
    [],
  )

  const body = code.endsWith('\n') ? code.slice(0, -1) : code
  const hasBody = body.trim() !== ''
  const target = ctx?.bots.find(
    item => item.id === targetBotId || item.id === `bot:${targetBotId}`,
  )
  const missingTarget = ctx !== null && target === undefined
  const hostOffline = target !== undefined && !target.hostOnline

  async function onCopy(): Promise<void> {
    const ok = await copyTextToClipboard(body)
    setCopyState(ok ? 'copied' : 'failed')
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopyState('idle'), 1500)
  }

  const copyLabel =
    copyState === 'copied'
      ? CHAT_UI.codeCopied
      : copyState === 'failed'
        ? CHAT_UI.codeCopyFailed
        : CHAT_UI.codeCopy

  const displayName =
    target !== undefined
      ? target.name
      : targetBotId.startsWith('bot:')
        ? targetBotId
        : `bot:${targetBotId}`

  return (
    <div
      className={`ccode cforward${missingTarget ? ' cforward-missing' : ''}${hostOffline ? ' cforward-offline' : ''}`}
      data-testid="md-forward-card"
      data-forward-bot-id={targetBotId}
    >
      <div className="ccode-h cforward-h">
        <span className="cforward-target">
          <Icon name="agent" />
          <span className="cforward-title">转发至 {displayName}</span>
          {target !== undefined ? <span className="cforward-id">{target.id}</span> : null}
          {label !== undefined && label !== '' ? (
            <span className="cforward-label">{label}</span>
          ) : null}
          {missingTarget ? (
            <span className="cforward-badge warn" data-testid="md-forward-missing-badge">
              目标 Bot 不存在
            </span>
          ) : null}
          {hostOffline ? (
            <span className="cforward-badge warn" data-testid="md-forward-offline-badge">
              宿主离线 · 仅预填草稿
            </span>
          ) : null}
        </span>
        <span className="ccode-grow" />
        <div className="cforward-actions">
          <button
            type="button"
            className={`btn sm ccode-copy${copyState === 'copied' ? ' ok' : ''}`}
            data-testid="md-forward-copy"
            onClick={() => void onCopy()}
          >
            <Icon name="copy" />
            {copyLabel}
          </button>
          {ctx !== null ? (
            <button
              type="button"
              className="btn sm cforward-jump"
              data-testid="md-forward-jump"
              disabled={missingTarget || !hasBody}
              title={
                missingTarget
                  ? `未找到 Bot「${targetBotId}」`
                  : hostOffline
                    ? '目标宿主离线，点击后仅安全预填到草稿箱，不会自动发送'
                    : '跳转到目标 Bot 并安全预填草稿（不会自动发送）'
              }
              onClick={() => {
                if (target !== undefined && hasBody) ctx.onForwardToBot(target.id, body)
              }}
            >
              <Icon name="send" />
              {missingTarget ? '不可转发' : `填充到 ${target!.name}`}
            </button>
          ) : null}
        </div>
      </div>
      <pre className="cforward-body">
        <code>{body}</code>
      </pre>
    </div>
  )
}
