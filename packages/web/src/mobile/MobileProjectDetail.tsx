import type { ChatSummary, DeviceSummary, Project, SessionInfo } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { UiConnection } from '../conn/UiConnection'
import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileDiffSheet } from './MobileDiffSheet'
import { LongPressSurface } from './useLongPress'

export interface MobileProjectDetailProps {
  project: Project
  device: DeviceSummary | undefined
  chats: readonly ChatSummary[]
  sessions: readonly SessionInfo[]
  connection: UiConnection | null
  now: number
  onBack: () => void
  onOpenChat: (chat: ChatSummary) => void
  onQuoteTask?: (chat: ChatSummary) => void
  onOpenTerminal: (sessionName?: string) => void
  onCreateShell: () => void
}

/** 二级页：项目详情（顶部 Segmented Control 切换 对话 / 终端 / 变更&文件）。 */
export function MobileProjectDetail(props: MobileProjectDetailProps): ReactNode {
  const [segment, setSegment] = useState<'chats' | 'terminal' | 'changes'>('chats')
  const [diffOpen, setDiffOpen] = useState(false)
  const name = props.project.path.split(/[\\/]/).filter(Boolean).pop() ?? props.project.path

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-project-detail">
      <header className="m-appbar">
        <button type="button" className="m-icon-btn" aria-label="返回" onClick={props.onBack}>
          ←
        </button>
        <div className="m-appbar-title">
          <strong>{name}</strong>
          <small>
            {props.device?.hostname ?? props.project.deviceId} · {props.project.path}
          </small>
        </div>
      </header>

      <div className="m-segmented" role="tablist">
        <button
          type="button"
          className={segment === 'chats' ? 'active' : undefined}
          onClick={() => setSegment('chats')}
        >
          对话 ({props.chats.length})
        </button>
        <button
          type="button"
          className={segment === 'terminal' ? 'active' : undefined}
          onClick={() => setSegment('terminal')}
        >
          终端 ({props.sessions.length})
        </button>
        <button
          type="button"
          className={segment === 'changes' ? 'active' : undefined}
          onClick={() => {
            setSegment('changes')
            setDiffOpen(true)
          }}
        >
          变更与 Diff
        </button>
      </div>

      <div className="m-scroll">
        {segment === 'chats' ? (
          props.chats.length === 0 ? (
            <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
              该项目下暂无活跃对话。
            </div>
          ) : (
            props.chats.map(chat => (
              <LongPressSurface
                as="button"
                key={chat.chatId}
                type="button"
                className="m-card"
                dataTestId={`mobile-project-chat-${chat.chatId}`}
                {...(props.onQuoteTask !== undefined
                  ? { onLongPress: () => props.onQuoteTask!(chat) }
                  : {})}
                onClick={() => props.onOpenChat(chat)}
              >
                <div className="m-card-row">
                  <StatusDot tone={chat.turnState === 'running' ? 'ok' : 'off'} />
                  <span className="m-card-title">{chat.title?.trim() || `${chat.engine} 对话`}</span>
                  <span className="muted" style={{ fontSize: 11 }}>
                    {relativeTime(chat.updatedAt, props.now)}
                  </span>
                </div>
                <div className="m-card-meta">
                  <span>{chat.engine}</span>
                  <span>·</span>
                  <span>{chat.turnState}</span>
                </div>
              </LongPressSurface>
            ))
          )
        ) : segment === 'terminal' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Button
              variant="primary"
              style={{ minHeight: 44 }}
              disabled={props.device?.status !== 'online'}
              onClick={props.onCreateShell}
            >
              {props.device?.status === 'online' ? '+ 在此项目新建终端' : '设备已离线，无法新建终端'}
            </Button>
            {props.sessions.map(s => (
              <button
                key={s.name}
                type="button"
                className="m-card"
                onClick={() => props.onOpenTerminal(s.name)}
              >
                <div className="m-card-row">
                  <StatusDot tone="ok" />
                  <span className="m-card-title">{s.name}</span>
                </div>
                <div className="m-card-meta">
                  <span>{s.kind}</span>
                  <span>·</span>
                  <span>{s.cwd}</span>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div style={{ textAlign: 'center', marginTop: 24 }}>
            <Button variant="primary" style={{ minHeight: 44 }} onClick={() => setDiffOpen(true)}>
              查看 Git 变更（Unified Diff）
            </Button>
          </div>
        )}
      </div>

      <MobileDiffSheet
        open={diffOpen}
        deviceId={props.project.deviceId}
        projectPath={props.project.path}
        connection={props.connection}
        onClose={() => setDiffOpen(false)}
      />
    </div>
  )
}
