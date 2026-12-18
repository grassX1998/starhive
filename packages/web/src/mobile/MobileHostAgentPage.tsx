import {
  CHAT_IMAGE_MIME_TYPES,
  type DeviceSummary,
  type HostAgentScope,
  type HostAgentTaskConfirmation,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { useChatImages } from '../components/chat/chatImages'
import { MarkdownView } from '../components/chat/MarkdownView'
import { buildConfirmationReplyContext } from '../components/hostAgent/HostAgentConfirmationActions'
import { useHostAgentSession } from '../components/hostAgent/useHostAgentSession'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'
import { mergeForwardDraft, readChatDraft, writeChatDraft } from '../state/persistence'
import { Button, StatusDot } from '../ui'
import { classifyHostAttentionBatchAction } from './MobileInboxView'

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }
const IMAGE_ACCEPT = CHAT_IMAGE_MIME_TYPES.join(',')

export function deviceHostDraftKey(deviceId: string): string {
  return `host:device:${deviceId}`
}

export interface MobileHostAgentPageProps {
  deviceId: string
  device: DeviceSummary | undefined
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  fallbackConfirmations?: readonly HostAgentTaskConfirmation[]
  onBack: () => void
  onOpenTerminal: () => void
  onToast: (message: string) => void
}

/**
 * 移动端全屏 Device Host Agent 对话路由：
 * - 复用 `useHostAgentSession`（`scope: { kind: 'device' }`）与 `MarkdownView`；
 * - 强制独立 `draftKey = host:device:<deviceId>`，与多 Bot 草稿完全隔离；
 * - 底部常驻 Fail-Closed 待确认停靠条与支持图片附件的输入框。
 */
export function MobileHostAgentPage(props: MobileHostAgentPageProps): ReactNode {
  const { deviceId, device, connection, connectionOpen, onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const draftKey = deviceHostDraftKey(deviceId)
  const [draft, setDraft] = useState(() => readChatDraft(draftKey))
  const [sending, setSending] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const prevDraftKeyRef = useRef(draftKey)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const offline = device !== undefined && device.status !== 'online'
  const online = connection !== null && connectionOpen && !offline

  const session = useHostAgentSession({
    enabled: online,
    connection,
    deviceId,
    scope: DEVICE_SCOPE,
    onToast,
  })

  const images = useChatImages({
    connection,
    deviceId,
    chatId: `host-${deviceId}`,
    home: device?.home,
    onNotice: onToast,
  })

  useEffect(() => {
    if (prevDraftKeyRef.current !== draftKey) {
      prevDraftKeyRef.current = draftKey
      setDraft(readChatDraft(draftKey))
      images.clear()
      return
    }
    writeChatDraft(draftKey, draft)
  }, [draft, draftKey])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [session.entries.length, session.streamingText])

  const effectiveConfirmations = useMemo(() => {
    const fromBoard = session.board?.pendingTaskConfirmations
    if (fromBoard !== undefined && fromBoard.length > 0) return fromBoard
    return props.fallbackConfirmations ?? []
  }, [props.fallbackConfirmations, session.board?.pendingTaskConfirmations])

  const confirmBatch = useMemo(
    () => classifyHostAttentionBatchAction(effectiveConfirmations),
    [effectiveConfirmations],
  )
  const pendingConfirmCount =
    confirmBatch.explicit.length + confirmBatch.prefill.length + confirmBatch.blockedCount

  const handleSend = async (): Promise<void> => {
    const text = draft.trim()
    if ((!text && images.attachments.length === 0) || !online || connection === null || sending) {
      return
    }
    if (images.uploading) {
      onToast('图片正在上传，请稍候…')
      return
    }
    setSending(true)
    try {
      const attachments = images.attachments.length > 0 ? images.attachments : undefined
      await connection.hostAgent.send(deviceId, DEVICE_SCOPE, text, attachments)
      setDraft('')
      writeChatDraft(draftKey, '')
      images.clear()
      bridge.haptic('light')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发送失败')
    } finally {
      setSending(false)
    }
  }

  const handleConfirmRecommendedAll = async (): Promise<void> => {
    if (!online || connection === null || confirmBusy || confirmBatch.explicit.length === 0) return
    setConfirmBusy(true)
    try {
      for (const { item, action } of confirmBatch.explicit) {
        await connection.hostAgent.send(
          deviceId,
          DEVICE_SCOPE,
          action.prompt,
          undefined,
          buildConfirmationReplyContext(item),
        )
      }
      bridge.haptic('success')
      onToast(`已按推荐确认 ${confirmBatch.explicit.length} 项`)
      await session.reloadAll()
    } catch (err) {
      onToast(err instanceof Error ? err.message : '推荐确认发送失败')
    } finally {
      setConfirmBusy(false)
    }
  }

  const isRunning = online && session.summary?.turnState === 'running'
  const hostname = device?.hostname ?? deviceId

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-host-agent-page"
    >
      <header className="m-appbar">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="返回"
          data-testid="mobile-host-agent-back"
          onClick={props.onBack}
        >
          ←
        </button>
        <div className="m-appbar-title">
          <strong>🤖 {hostname}</strong>
          <small>
            Device Host Agent · {offline ? '离线' : isRunning ? '运行中' : '在线'}
          </small>
        </div>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="打开节点终端"
          data-testid="mobile-host-agent-terminal"
          disabled={offline}
          onClick={props.onOpenTerminal}
        >
          ⌨️
        </button>
      </header>

      <div ref={scrollRef} className="m-scroll" data-testid="mobile-host-agent-scroll">
        {session.hasMore ? (
          <div style={{ textAlign: 'center', marginBottom: 10 }}>
            <Button
              size="sm"
              loading={session.loadingOlder}
              onClick={() => void session.loadOlderHistory()}
            >
              加载更早消息
            </Button>
          </div>
        ) : null}

        {session.entries.length === 0 && !session.streamingText ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
            {offline
              ? `节点 ${hostname} 当前离线，可预填草稿待上线后发送。`
              : session.loading
                ? '正在同步 Host Agent 会话…'
                : `与节点「${hostname}」的 Device Host Agent 开始对话。`}
          </div>
        ) : (
          session.entries.map(entry => {
            if (entry.kind === 'user') {
              return (
                <div key={entry.seq} className="m-msg-user">
                  <div className="m-msg-bubble user">{entry.text}</div>
                </div>
              )
            }
            if (entry.kind === 'assistant') {
              return (
                <div key={entry.seq} className="m-msg-assistant">
                  <div className="m-msg-bubble assistant m-md">
                    <MarkdownView text={entry.text} />
                  </div>
                </div>
              )
            }
            return null
          })
        )}

        {session.streamingText ? (
          <div className="m-msg-assistant">
            <div className="m-msg-bubble assistant m-md">
              <MarkdownView text={session.streamingText} />
            </div>
          </div>
        ) : null}
      </div>

      {pendingConfirmCount > 0 ? (
        <div className="m-interaction-dock" data-testid="mobile-host-confirm-dock">
          <div className="m-card-row" style={{ marginBottom: 6 }}>
            <StatusDot tone="warn" />
            <strong style={{ fontSize: 13, flex: 1 }}>
              待确认事项 ({pendingConfirmCount})
            </strong>
          </div>
          {confirmBatch.blockedCount > 0 && confirmBatch.explicit.length === 0 ? (
            <div className="muted small" data-testid="mobile-host-confirm-blocked">
              含污点或高危待确认项，禁止一键直发，请审阅后在下方手动回复。
            </div>
          ) : null}
          <div className="m-inline-actions">
            {confirmBatch.explicit.length > 0 && props.canWrite && online ? (
              <Button
                variant="primary"
                size="sm"
                data-testid="mobile-host-confirm-all-btn"
                loading={confirmBusy}
                disabled={confirmBusy}
                onClick={() => void handleConfirmRecommendedAll()}
              >
                ✓ 全部按推荐确认
                {confirmBatch.explicit.length > 1 ? ` (${confirmBatch.explicit.length})` : ''}
              </Button>
            ) : null}
            {confirmBatch.prefill.length > 0 ? (
              <Button
                size="sm"
                data-testid="mobile-host-confirm-prefill-btn"
                onClick={() => {
                  setDraft(
                    prev => mergeForwardDraft(prev, confirmBatch.prefill[0]!.action.prompt).nextDraft,
                  )
                  window.setTimeout(() => composerRef.current?.focus(), 10)
                }}
              >
                预填确认草稿
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {images.images.length > 0 ? (
        <div className="m-attach-strip" data-testid="mobile-host-attach-strip">
          {images.images.map(img => (
            <div key={img.id} className="m-attach-chip">
              <span>
                {img.status === 'uploading' ? '⏳' : img.status === 'error' ? '⚠️' : '🖼️'}
              </span>
              <span className="m-attach-name">{img.name}</span>
              <button type="button" aria-label="移除附件" onClick={() => images.remove(img.id)}>
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="m-composer">
        <input
          ref={fileInputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          style={{ display: 'none' }}
          data-testid="mobile-host-image-input"
          onChange={e => {
            const files = Array.from(e.target.files ?? [])
            if (files.length > 0) images.add(files)
            e.target.value = ''
          }}
        />
        <button
          type="button"
          className="m-icon-btn"
          aria-label="添加图片附件"
          data-testid="mobile-host-attach-btn"
          disabled={!online || !props.canWrite}
          onClick={() => fileInputRef.current?.click()}
        >
          📷
        </button>
        <textarea
          ref={composerRef}
          rows={1}
          aria-label="Host Agent 对话输入框"
          data-testid="mobile-host-composer-input"
          placeholder={offline ? '节点离线，可先编写草稿…' : `向 ${hostname} Host Agent 发送指令…`}
          value={draft}
          onChange={e => setDraft(e.target.value)}
        />
        {isRunning ? (
          <Button
            size="sm"
            variant="danger"
            loading={session.aborting}
            onClick={() => void session.abortTurn()}
          >
            停止
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            data-testid="mobile-host-send-btn"
            loading={sending}
            disabled={
              !online ||
              !props.canWrite ||
              (draft.trim() === '' && images.attachments.length === 0)
            }
            onClick={() => void handleSend()}
          >
            发送
          </Button>
        )}
      </div>
    </div>
  )
}
