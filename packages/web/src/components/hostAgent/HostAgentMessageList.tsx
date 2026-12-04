import type {
  DeviceSummary,
  HostAgentScope,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'
import type { ReactNode, RefObject } from 'react'

import { MarkdownView } from '../chat/MarkdownView'
import styles from './HostAgentView.module.css'

export interface HostAgentLiveTool {
  callId: string
  name: string
  done: boolean
  isError?: boolean
}

export interface HostAgentMessageListProps {
  online: boolean
  unsupported: boolean
  loading: boolean
  errorMsg: string | null
  deviceId: string
  device: DeviceSummary | undefined
  scope: HostAgentScope
  title: string
  baseDir?: string
  entries: readonly HostAgentTranscriptEntry[]
  streamingText: string
  liveTools: readonly HostAgentLiveTool[]
  bodyEndRef: RefObject<HTMLDivElement>
  onOpenUpdates?: () => void
  onOpenFile?: (path: string, line?: number) => void
}

export function HostAgentMessageList(props: HostAgentMessageListProps): ReactNode {
  return (
    <div className={styles.messages} data-testid="host-agent-messages">
      {!props.online ? (
        <div className={styles.empty}>
          <div className={styles.emptyTitle}>设备离线</div>
          <div className={styles.emptyHint}>
            {props.device?.hostname ?? props.deviceId} 当前离线，恢复连接后即可与 Host Agent 对话。
          </div>
        </div>
      ) : props.unsupported ? (
        <div className={styles.empty}>
          <div className={styles.emptyTitle}>需要升级设备版本</div>
          <div className={styles.emptyHint}>
            当前设备的 broker 尚未支持 Host Agent（hostAgent.v1），升级后即可直接对话编排任务。
          </div>
          {props.onOpenUpdates ? (
            <div className={styles.emptyActions}>
              <button type="button" className={styles.btn} onClick={props.onOpenUpdates}>
                查看版本与更新
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          {props.errorMsg ? <div className={styles.msgError}>{props.errorMsg}</div> : null}

          {props.loading && props.entries.length === 0 ? (
            <div className={styles.empty}>
              <div className={styles.emptyHint}>正在连接 Host Agent…</div>
            </div>
          ) : null}

          {!props.loading && props.entries.length === 0 && !props.streamingText ? (
            <div className={styles.empty}>
              <div className={styles.emptyTitle}>{props.title}</div>
              <div className={styles.emptyHint}>
                {props.scope.kind === 'device'
                  ? '当前设备的 Host Agent，可直接统筹本机及集群跨设备任务、查看进度或委派指令。'
                  : '当前项目的 Host Agent，可直接派发隔离任务、汇总阻塞决策与巡检提案。'}
              </div>
            </div>
          ) : null}

          {props.entries.map(entry => {
            if (entry.kind === 'user') {
              return (
                <div key={entry.seq} className={styles.msgUser}>
                  {entry.quotes && entry.quotes.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
                      {entry.quotes.map((q, idx) => (
                        <span key={idx} className={styles.quoteChip}>
                          @{q.deviceHostname ?? q.deviceId ?? '本机'} · {q.title ?? q.chatId}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {entry.text}
                </div>
              )
            }
            if (entry.kind === 'system_event') {
              return (
                <div key={entry.seq} className={styles.msgEvent}>
                  [{entry.source}] {entry.summary}
                </div>
              )
            }
            if (entry.kind === 'error') {
              return (
                <div key={entry.seq} className={styles.msgError}>
                  {entry.message}
                </div>
              )
            }
            return (
              <div key={entry.seq} className={styles.msgAssistant}>
                <MarkdownView
                  text={entry.text}
                  {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
                  {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
                />
                {entry.toolCalls && entry.toolCalls.length > 0 ? (
                  <details className={styles.toolDetails}>
                    <summary>已调用 {entry.toolCalls.length} 个控制面工具</summary>
                    <div className={styles.toolList} style={{ marginTop: 6 }}>
                      {entry.toolCalls.map(tc => (
                        <span key={tc.callId} className={styles.toolChip}>
                          {tc.isError ? '✕' : '✓'} {tc.name}
                        </span>
                      ))}
                    </div>
                  </details>
                ) : null}
              </div>
            )
          })}

          {props.streamingText || props.liveTools.length > 0 ? (
            <div className={styles.msgAssistant} data-testid="host-agent-streaming">
              {props.liveTools.length > 0 ? (
                <div className={styles.toolList}>
                  {props.liveTools.map(tc => (
                    <span key={tc.callId} className={styles.toolChip}>
                      {tc.done ? (tc.isError ? '✕' : '✓') : '…'} {tc.name}
                    </span>
                  ))}
                </div>
              ) : null}
              {props.streamingText ? (
                <MarkdownView
                  text={props.streamingText}
                  {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
                  {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
                />
              ) : (
                <span className={styles.muted}>正在处理…</span>
              )}
            </div>
          ) : null}

          <div ref={props.bodyEndRef} />
        </>
      )}
    </div>
  )
}
