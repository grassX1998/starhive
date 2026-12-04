import type { ChatEngine } from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { foldChatStreamEvents, type ChatItem } from '../../state/chatStore'
import { MarkdownView } from '../chat/MarkdownView'
import styles from './HostAgentView.module.css'

export interface RemoteTaskPreviewTarget {
  deviceId: string
  deviceHostname: string
  isRemote: boolean
  chatId: string
  projectPath: string
  title: string
  engine: ChatEngine
}

export interface RemoteTaskPreviewDrawerProps {
  target: RemoteTaskPreviewTarget
  connection: UiConnection | null
  connectionOpen: boolean
  online: boolean
  onClose: () => void
  onQuote: () => void
  onOpenProject: () => void
}

const LATEST_BEFORE_SEQ = Number.MAX_SAFE_INTEGER

function itemTextOf(item: ChatItem): { role: string; text: string } | null {
  if (item.kind === 'user') return { role: '用户', text: item.text }
  if (item.kind === 'assistant') return { role: '助手', text: item.text }
  if (item.kind === 'tool') {
    const out = item.output ? `\n${item.output.slice(0, 260)}` : ''
    return { role: `工具 · ${item.name}`, text: `${item.status}${out}` }
  }
  if (item.kind === 'notice') return { role: '提示', text: item.text }
  return null
}

/**
 * 轻量跨设备任务只读预览抽屉：
 * 复用 `connection.chatHistory(targetDeviceId, chatId)` + `foldChatStreamEvents`，
 * 允许在不切离当前设备总控页的情况下快速查看远端任务进展，并一键引用或跳入目标工作区。
 */
export function RemoteTaskPreviewDrawer(props: RemoteTaskPreviewDrawerProps): ReactNode {
  const [items, setItems] = useState<readonly ChatItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const loadHistory = useCallback(async (): Promise<void> => {
    if (!props.connection || !props.connectionOpen || !props.online) {
      setLoading(false)
      setError(props.online ? '连接已断开，请重连后重试' : '目标设备当前离线，暂无法预览会话')
      return
    }
    if (typeof props.connection.chatHistory !== 'function') {
      setLoading(false)
      setError('当前连接不支持读取任务历史')
      return
    }
    setLoading(true)
    setError(null)
    try {
      const page = await props.connection.chatHistory(props.target.deviceId, props.target.chatId, {
        beforeSeq: LATEST_BEFORE_SEQ,
        limitTurns: 25,
      })
      setItems(
        foldChatStreamEvents(
          page.events.map(entry => entry.event),
          props.target.engine,
        ),
      )
      setLoading(false)
    } catch (err: unknown) {
      setLoading(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [
    props.connection,
    props.connectionOpen,
    props.online,
    props.target.chatId,
    props.target.deviceId,
    props.target.engine,
  ])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [props])

  return (
    <div
      className={styles.drawerBackdrop}
      data-testid="remote-task-preview-drawer"
      onClick={event => {
        if (event.target === event.currentTarget) props.onClose()
      }}
    >
      <div className={styles.drawerPanel}>
        <div className={styles.modalHeader}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {props.target.isRemote ? (
              <span className={styles.deviceBadge}>[{props.target.deviceHostname}]</span>
            ) : null}
            <span className={styles.taskTitle}>{props.target.title}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button type="button" className={styles.btn} onClick={() => void loadHistory()}>
              刷新
            </button>
            <button type="button" className={styles.btn} onClick={props.onQuote}>
              引用
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={props.onOpenProject}
            >
              打开项目
            </button>
            <button type="button" className={styles.btn} onClick={props.onClose}>
              关闭
            </button>
          </div>
        </div>
        <div className={styles.drawerMeta}>
          <span>chatId: {props.target.chatId}</span>
          <span>引擎: {props.target.engine}</span>
          <span>项目: {props.target.projectPath}</span>
        </div>
        <div className={styles.modalBody}>
          {loading ? (
            <div className={styles.muted}>正在读取任务会话…</div>
          ) : error !== null ? (
            <div className={styles.msgError}>{error}</div>
          ) : items.length === 0 ? (
            <div className={styles.muted}>暂无对话记录</div>
          ) : (
            items.map((item, idx) => {
              const rendered = itemTextOf(item)
              if (rendered === null || rendered.text.trim().length === 0) return null
              return (
                <div key={idx} className={styles.previewTurn}>
                  <div className={styles.previewRole}>{rendered.role}</div>
                  {item.kind === 'assistant' ? (
                    <MarkdownView text={rendered.text} />
                  ) : (
                    <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {rendered.text}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
