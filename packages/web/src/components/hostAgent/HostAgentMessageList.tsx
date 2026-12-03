import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { useMemo, type ReactNode, type RefObject } from 'react'

import { MarkdownView } from '../chat/MarkdownView'
import { ActivityStrip, type SystemEventEntry } from './ActivityStrip'
import styles from './HostAgentView.module.css'
import type { ActiveToolStatus } from './useHostAgentSession'

type GroupedTranscriptBlock =
  | { kind: 'entry'; entry: Exclude<HostAgentTranscriptEntry, SystemEventEntry> }
  | { kind: 'activities'; key: number; events: SystemEventEntry[] }

function groupTranscriptEntries(
  entries: readonly HostAgentTranscriptEntry[],
): GroupedTranscriptBlock[] {
  const blocks: GroupedTranscriptBlock[] = []
  for (const entry of entries) {
    if (entry.kind === 'system_event') {
      const prev = blocks[blocks.length - 1]
      if (prev !== undefined && prev.kind === 'activities') {
        prev.events.push(entry)
      } else {
        blocks.push({ kind: 'activities', key: entry.seq, events: [entry] })
      }
    } else {
      blocks.push({ kind: 'entry', entry })
    }
  }
  return blocks
}

export interface HostAgentMessageListProps {
  title: string
  scopeKind: 'device' | 'project'
  baseDir?: string
  online: boolean
  hostname?: string
  deviceId: string
  unsupported: boolean
  loading: boolean
  errorMsg: string | null
  hasMore: boolean
  loadingOlder: boolean
  entries: readonly HostAgentTranscriptEntry[]
  isRunning: boolean
  streamingText: string
  liveTools: readonly ActiveToolStatus[]
  olderSentinelRef: RefObject<HTMLDivElement>
  onTriggerLoadOlder: () => void
  onOpenUpdates?: () => void
  onOpenFile?: (path: string, line?: number) => void
  onOpenTask?: (chatId: string, projectPath: string) => void
}

export function HostAgentMessageList(props: HostAgentMessageListProps): ReactNode {
  const groupedBlocks = useMemo(() => groupTranscriptEntries(props.entries), [props.entries])

  if (!props.online) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyTitle}>设备离线</div>
        <div className={styles.emptyHint}>
          {props.hostname ?? props.deviceId} 当前离线，恢复连接后即可与 Host Agent 对话。
        </div>
      </div>
    )
  }

  if (props.unsupported) {
    return (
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
    )
  }

  return (
    <>
      {props.hasMore ? (
        <div ref={props.olderSentinelRef} className={styles.historyBar}>
          <button
            type="button"
            className={styles.historyBtn}
            disabled={props.loadingOlder}
            onClick={props.onTriggerLoadOlder}
          >
            {props.loadingOlder ? '正在加载更早历史…' : '向上滚动或点击加载更早历史'}
          </button>
        </div>
      ) : null}

      {props.errorMsg ? <div className={styles.msgError}>{props.errorMsg}</div> : null}

      {props.loading && props.entries.length === 0 ? (
        <div className={styles.empty}>
          <div className={styles.emptyHint}>正在连接 Host Agent…</div>
        </div>
      ) : null}

      {!props.loading && props.entries.length === 0 && !props.streamingText && !props.isRunning ? (
        <div className={styles.empty}>
          <div className={styles.emptyTitle}>{props.title}</div>
          <div className={styles.emptyHint}>
            {props.scopeKind === 'device'
              ? '当前设备的 Host Agent，可直接统筹跨项目任务、查看进度或委派指令。'
              : '当前项目的 Host Agent，可直接派发隔离任务、汇总阻塞决策与巡检提案。'}
          </div>
        </div>
      ) : null}

      {groupedBlocks.map(block => {
        if (block.kind === 'activities') {
          return (
            <ActivityStrip
              key={`act-${block.key}`}
              events={block.events}
              {...(props.onOpenTask !== undefined && props.baseDir !== undefined
                ? { onOpenTask: cid => props.onOpenTask?.(cid, props.baseDir!) }
                : {})}
            />
          )
        }
        const entry = block.entry
        if (entry.kind === 'user') {
          return (
            <div key={entry.seq} className={styles.msgUser}>
              {entry.text}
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

      {props.isRunning || props.streamingText || props.liveTools.length > 0 ? (
        <div className={styles.msgAssistant} data-testid="host-agent-streaming">
          {props.liveTools.length > 0 ? (
            <div className={styles.toolList}>
              {props.liveTools.map(tool => (
                <span key={tool.callId} className={styles.toolChip}>
                  {tool.done ? (tool.isError ? '✕' : '✓') : '…'} {tool.name}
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
            <div className={styles.thinkingRow}>
              <span className={styles.runningDot} aria-hidden="true" />
              <span className={styles.muted}>
                {props.liveTools.length > 0 ? '正在处理…' : '正在思考…'}
              </span>
            </div>
          )}
        </div>
      ) : null}
    </>
  )
}
