import { CHAT_IMAGE_MIME_TYPES, isSubtaskSummary, type ChatSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { loadChatImagePreview, useChatImages } from '../components/chat/chatImages'
import { computeSilentMinutes, isStallBannerVisible } from '../components/chat/stallFormat'
import { TaskPlanReviewPanel } from '../components/chat/TaskStagingDrafts'
import { useChatSubscription } from '../components/chat/useChatSubscription'
import { CopyTaskIdButton } from '../components/CopyTaskIdButton'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'
import { MAX_PREVIEW_IMAGE_BYTES } from '../lib/filePreviewUtils'
import { chatTitle } from '../state/chatStore'
import { Button } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileChatLightbox, MobileChatMessageItem } from './MobileChatMessageItem'
import { MobileDiffSheet } from './MobileDiffSheet'
import { MobileInteractionDock } from './MobileInteractionDock'

const IMAGE_ACCEPT = CHAT_IMAGE_MIME_TYPES.join(',')

export interface MobileChatPageProps {
  connection: UiConnection | null
  deviceId: string
  deviceHostname: string
  deviceHome?: string
  projectPath: string
  summary: ChatSummary
  connectionOpen: boolean
  deviceOnline: boolean
  onBack: () => void
  onOpenTerminal: () => void
  onArchived?: () => void
  onToast: (message: string) => void
}

/**
 * Android / 移动端全屏单栏对话详情页：
 * - 顶栏收敛为 `← / 标题 / Diff / ⋯`，支持 Stall 疑似卡死横幅与一键「⚡ 快捷解卡」；
 * - 「⋯」Bottom Sheet 提供一键复制 Task ID、快捷解卡、查看 Plan、归档任务与打开项目终端；
 * - 复用 `useChatSubscription` 与 `useChatImages` 支持引用块复制与图片附件发送。
 */
export function MobileChatPage(props: MobileChatPageProps): ReactNode {
  const bridge = useMemo(() => getClientBridge(), [])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [locallyMuted, setLocallyMuted] = useState(false)
  const [sheet, setSheet] = useState<'none' | 'plan' | 'diff' | 'more'>('none')
  const [keyboardOffset, setKeyboardOffset] = useState(0)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [lightbox, setLightbox] = useState<{ url: string; path: string } | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pinnedToBottomRef = useRef(true)

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (props.connection === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(
        props.connection,
        props.deviceId,
        path,
        mimeType,
        MAX_PREVIEW_IMAGE_BYTES,
      )
    },
    [props.connection, props.deviceId],
  )

  const { state } = useChatSubscription({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.summary.chatId,
    connectionOpen: props.connectionOpen,
    deviceOnline: props.deviceOnline,
    engine: props.summary.engine,
    summary: props.summary,
    onNotice: props.onToast,
  })

  const images = useChatImages({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.summary.chatId,
    home: props.deviceHome,
    onNotice: props.onToast,
  })

  const planTasks = state.plan?.tasks ?? []
  const isRunning = state.turnState === 'running'
  const readOnlySubtask = isSubtaskSummary(props.summary)
  const online = props.connection !== null && props.connectionOpen && props.deviceOnline

  const stallSummary = useMemo(
    () => ({
      turnState: state.turnState,
      ...(props.summary.stallLevel !== undefined ? { stallLevel: props.summary.stallLevel } : {}),
      ...(props.summary.lastActivityAt !== undefined
        ? { lastActivityAt: props.summary.lastActivityAt }
        : {}),
      ...(props.summary.runningSince !== undefined
        ? { runningSince: props.summary.runningSince }
        : {}),
      ...(props.summary.stalledSince !== undefined
        ? { stalledSince: props.summary.stalledSince }
        : {}),
      ...(props.summary.activeToolSummary !== undefined
        ? { activeToolSummary: props.summary.activeToolSummary }
        : {}),
      ...(props.summary.stallMutedTurnId !== undefined
        ? { stallMutedTurnId: props.summary.stallMutedTurnId }
        : {}),
    }),
    [props.summary, state.turnState],
  )
  const stallVisible = !locallyMuted && isStallBannerVisible(stallSummary)

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const sync = (): void => {
      const gap = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
      setKeyboardOffset(gap)
    }
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
    }
  }, [])

  const handleScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottom = distance <= 48
    pinnedToBottomRef.current = atBottom
    setShowScrollBottom(prev => (prev === !atBottom ? prev : !atBottom))
  }

  const scrollToBottom = (): void => {
    const el = scrollRef.current
    if (!el) return
    pinnedToBottomRef.current = true
    setShowScrollBottom(false)
    el.scrollTop = el.scrollHeight
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el && pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [state.items])

  const handleSend = async (): Promise<void> => {
    const text = draft.trim()
    if ((!text && images.attachments.length === 0) || props.connection === null || busy) return
    if (images.uploading) {
      props.onToast('图片正在上传，请稍候…')
      return
    }
    setBusy(true)
    try {
      const attachments = images.attachments.length > 0 ? images.attachments : undefined
      await props.connection.sendChat(props.deviceId, props.summary.chatId, text, attachments)
      setDraft('')
      images.clear()
      bridge.haptic('light')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleStop = async (): Promise<void> => {
    if (props.connection === null) return
    bridge.haptic('warning')
    try {
      await props.connection.interruptChat(props.deviceId, props.summary.chatId)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    }
  }

  const handleQuickUnstuck = async (): Promise<void> => {
    if (props.connection === null || restarting) return
    setRestarting(true)
    bridge.haptic('warning')
    try {
      if (typeof props.connection.restartChatEngine === 'function') {
        await props.connection.restartChatEngine(props.deviceId, props.summary.chatId)
      } else {
        await props.connection.interruptChat(props.deviceId, props.summary.chatId)
      }
      setLocallyMuted(true)
      setSheet('none')
      props.onToast('已触发快捷解卡，正在重启引擎续跑')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '快捷解卡失败')
    } finally {
      setRestarting(false)
    }
  }

  const handleMuteStall = async (): Promise<void> => {
    setLocallyMuted(true)
    if (props.connection === null || typeof props.connection.muteChatStall !== 'function') return
    try {
      await props.connection.muteChatStall(props.deviceId, props.summary.chatId)
    } catch {
      // 本地已静音，静默忽略网络抖动
    }
  }

  const handleArchive = async (): Promise<void> => {
    if (props.connection === null || archiving) return
    setArchiving(true)
    try {
      if (props.summary.kind === 'task' && typeof props.connection.archiveTask === 'function') {
        await props.connection.archiveTask(props.deviceId, props.summary.chatId)
      } else if (typeof props.connection.chatArchive === 'function') {
        await props.connection.chatArchive(props.deviceId, props.summary.chatId, true)
      }
      bridge.haptic('success')
      setSheet('none')
      props.onToast('已归档任务')
      props.onArchived?.()
      props.onBack()
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '归档失败')
    } finally {
      setArchiving(false)
    }
  }

  const handleApprove = async (
    requestId: string,
    decision: 'once' | 'session' | 'reject',
  ): Promise<void> => {
    if (props.connection === null) return
    setBusy(true)
    try {
      await props.connection.approveChat(props.deviceId, props.summary.chatId, requestId, decision)
      bridge.haptic('success')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleAnswer = async (
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ): Promise<void> => {
    if (props.connection === null) return
    setBusy(true)
    try {
      await props.connection.chatAnswer(props.deviceId, props.summary.chatId, requestId, answer)
      bridge.haptic('success')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const title = chatTitle(state) || props.summary.title?.trim() || `${props.summary.engine} 对话`
  const silentMins = computeSilentMinutes(stallSummary)
  const stallTool = stallSummary.activeToolSummary?.trim()

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        paddingBottom: keyboardOffset,
      }}
      data-testid="mobile-chat-page"
    >
      <header className="m-appbar">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="返回"
          data-testid="mobile-chat-back-btn"
          onClick={props.onBack}
        >
          ←
        </button>
        <div className="m-appbar-title">
          <strong>{title}</strong>
          <small>
            {props.deviceHostname} ·{' '}
            {props.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? props.projectPath}
          </small>
        </div>
        <button
          type="button"
          className="m-icon-btn"
          data-testid="mobile-chat-diff-btn"
          onClick={() => setSheet('diff')}
        >
          Diff
        </button>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="更多操作"
          data-testid="mobile-chat-more-btn"
          onClick={() => setSheet('more')}
        >
          ⋯
        </button>
      </header>

      {stallVisible ? (
        <div
          className={`m-stall-banner${stallSummary.stallLevel === 'critical' ? ' critical' : ''}`}
          role="status"
          data-testid="mobile-chat-stall-banner"
        >
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              ⚠️ 疑似卡死{silentMins !== undefined ? ` · 已静默 ${silentMins}m` : ''}
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              {stallTool ? `等待工具：${stallTool}` : '等待模型响应'}
            </div>
          </div>
          <div className="m-inline-actions" style={{ marginTop: 0 }}>
            <Button
              variant="primary"
              size="sm"
              data-testid="mobile-chat-unstuck-btn"
              loading={restarting}
              disabled={!online || restarting || readOnlySubtask}
              onClick={() => void handleQuickUnstuck()}
            >
              ⚡ 快捷解卡
            </Button>
            <Button
              size="sm"
              data-testid="mobile-chat-stall-mute-btn"
              disabled={restarting}
              onClick={() => void handleMuteStall()}
            >
              静音
            </Button>
          </div>
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className="m-scroll"
        data-testid="mobile-chat-scroll"
        onScroll={handleScroll}
        style={{ position: 'relative' }}
      >
        {props.summary.kind === 'task' ? (
          <TaskPlanReviewPanel
            connection={props.connection}
            connectionOpen={props.connectionOpen}
            deviceOnline={props.deviceOnline}
            deviceId={props.deviceId}
            chat={props.summary}
            onNotice={props.onToast}
          />
        ) : null}
        {state.items.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 28 }}>
            暂无消息，在下方输入指令开始对话。
          </div>
        ) : (
          state.items.map(item => (
            <MobileChatMessageItem
              key={item.id}
              item={item}
              deviceId={props.deviceId}
              loadImage={loadImage}
              onPreviewImage={(url, path) => setLightbox({ url, path })}
            />
          ))
        )}
        {state.error !== undefined ? (
          <div className="mark-err small" role="alert" style={{ padding: '8px 10px' }}>
            对话错误：{state.error.message}
          </div>
        ) : null}
      </div>

      {showScrollBottom ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0', flexShrink: 0 }}>
          <button
            type="button"
            className="m-chip"
            data-testid="mobile-scroll-bottom-btn"
            style={{ minHeight: 30, fontSize: 12 }}
            onClick={scrollToBottom}
          >
            ↓ 回到底部
          </button>
        </div>
      ) : null}

      {readOnlySubtask ? (
        <div
          className="m-composer muted small"
          data-testid="mobile-subtask-readonly-banner"
          style={{ justifyContent: 'center', padding: '10px 12px', textAlign: 'center' }}
        >
          跨项目只读子任务（由父任务托管），不支持直接输入或审批操作
        </div>
      ) : (
        <>
          <MobileInteractionDock
            approvals={state.approvals}
            {...(state.questions !== undefined ? { questions: state.questions } : {})}
            busy={busy || !online}
            onApprove={(id, dec) => void handleApprove(id, dec)}
            onAnswer={(id, ans) => void handleAnswer(id, ans)}
          />

          {images.images.length > 0 ? (
            <div className="m-attach-strip" data-testid="mobile-chat-attach-strip">
              {images.images.map(img => (
                <div key={img.id} className="m-attach-chip">
                  <span>
                    {img.status === 'uploading' ? '⏳' : img.status === 'error' ? '⚠️' : '🖼️'}
                  </span>
                  <span className="m-attach-name">{img.name}</span>
                  <button
                    type="button"
                    aria-label="移除附件"
                    onClick={() => images.remove(img.id)}
                  >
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
              data-testid="mobile-chat-image-input"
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
              data-testid="mobile-chat-attach-btn"
              disabled={!online}
              onClick={() => fileInputRef.current?.click()}
            >
              📷
            </button>
            <textarea
              aria-label="输入消息"
              rows={1}
              value={draft}
              disabled={!online}
              onChange={e => setDraft(e.target.value)}
              placeholder={props.deviceOnline ? '给 Agent 发送指令…' : '目标设备已离线'}
            />
            {isRunning ? (
              <Button
                size="sm"
                disabled={!online}
                style={{ minHeight: 40, background: 'var(--err, #ef4444)', color: '#fff' }}
                onClick={() => void handleStop()}
              >
                停止
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                style={{ minHeight: 40 }}
                disabled={(!draft.trim() && images.attachments.length === 0) || busy || !online}
                onClick={() => void handleSend()}
              >
                发送
              </Button>
            )}
          </div>
        </>
      )}

      <MobileBottomSheet open={sheet === 'plan'} title="计划进度 (Plan)" onClose={() => setSheet('none')}>
        {planTasks.length > 0 ? (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {planTasks.map((task, i) => (
              <li
                key={i}
                style={{
                  padding: '8px 0',
                  borderBottom: '1px solid var(--line, rgba(255,255,255,0.08))',
                  fontSize: 13,
                }}
              >
                {task.status === 'completed' ? '✅' : task.status === 'in_progress' ? '🔄' : '⬜'}{' '}
                {task.text}
              </li>
            ))}
          </ul>
        ) : (
          <div className="muted small">当前对话尚未生成结构化计划步骤。</div>
        )}
      </MobileBottomSheet>

      <MobileDiffSheet
        open={sheet === 'diff'}
        deviceId={props.deviceId}
        projectPath={props.projectPath}
        connection={props.connection}
        onClose={() => setSheet('none')}
      />

      <MobileBottomSheet open={sheet === 'more'} title="任务操作" onClose={() => setSheet('none')}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            className="m-card-row"
            style={{
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderRadius: 10,
              background: 'var(--bg, #0f1115)',
              border: '1px solid var(--line, rgba(255,255,255,0.1))',
            }}
          >
            <span className="muted small">Task ID</span>
            <CopyTaskIdButton
              taskId={props.summary.chatId}
              testId="mobile-chat-copy-task-id"
            />
          </div>

          {!readOnlySubtask ? (
            <Button
              style={{ minHeight: 44 }}
              data-testid="mobile-chat-more-unstuck"
              loading={restarting}
              disabled={!online || restarting}
              onClick={() => void handleQuickUnstuck()}
            >
              ⚡ 快捷解卡（重启引擎续跑）
            </Button>
          ) : null}

          <Button
            style={{ minHeight: 44 }}
            data-testid="mobile-chat-more-plan"
            onClick={() => setSheet('plan')}
          >
            📋 查看计划进度 (Plan){planTasks.length > 0 ? ` · ${planTasks.length}` : ''}
          </Button>

          <Button
            style={{ minHeight: 44 }}
            data-testid="mobile-chat-more-terminal"
            onClick={() => {
              setSheet('none')
              props.onOpenTerminal()
            }}
          >
            ⌨️ 打开关联项目终端
          </Button>

          <Button
            variant="danger"
            style={{ minHeight: 44 }}
            data-testid="mobile-chat-more-archive"
            loading={archiving}
            disabled={!online || archiving}
            onClick={() => void handleArchive()}
          >
            📦 归档任务
          </Button>
        </div>
      </MobileBottomSheet>

      <MobileChatLightbox lightbox={lightbox} onClose={() => setLightbox(null)} />
    </div>
  )
}
