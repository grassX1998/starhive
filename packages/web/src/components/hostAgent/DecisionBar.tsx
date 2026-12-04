import type { DeviceSummary, HostAgentPendingDecision } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import styles from './HostAgentView.module.css'

export interface DecisionBarProps {
  currentDeviceId: string
  decisions: readonly HostAgentPendingDecision[]
  deviceById?: ReadonlyMap<string, DeviceSummary>
  canRemoteWrite?: boolean
  disabled: boolean
  onAnswerApproval: (
    targetDeviceId: string,
    chatId: string,
    requestId: string,
    decision: 'once' | 'session' | 'reject',
  ) => Promise<boolean>
  onAnswerQuestion: (
    targetDeviceId: string,
    chatId: string,
    requestId: string,
    questionKey: string,
    answerValue: string,
  ) => Promise<boolean>
  onPreviewDecision?: (decision: HostAgentPendingDecision) => void
  onQuoteDecision?: (decision: HostAgentPendingDecision) => void
}

function projectBasename(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, '')
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  return idx >= 0 ? cleaned.slice(idx + 1) || cleaned : cleaned
}

export function DecisionBar(props: DecisionBarProps): ReactNode {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [customReply, setCustomReply] = useState<Record<string, string>>({})

  if (props.decisions.length === 0) return null

  return (
    <div className={styles.card} data-testid="host-agent-decision-bar">
      <div className={styles.cardRow}>
        <strong>待拍板决策（{props.decisions.length}）</strong>
        <span className={styles.muted}>点击直接转发给对应设备与子任务</span>
      </div>
      {props.decisions.map(item => {
        const targetDeviceId = item.deviceId ?? props.currentDeviceId
        const isRemote = item.isRemote === true || targetDeviceId !== props.currentDeviceId
        const targetDevice = props.deviceById?.get(targetDeviceId)
        const remoteHostname =
          targetDevice?.hostname ?? item.deviceHostname ?? targetDeviceId.slice(0, 8)
        const remoteOnline = !isRemote || targetDevice?.status !== 'offline'
        const writeBlocked = isRemote && (props.canRemoteWrite === false || !remoteOnline)
        const busy = props.disabled || writeBlocked || busyId === item.requestId
        const options =
          item.questionOptions ?? (item.options ?? []).map(label => ({ label, value: label }))
        const questionKey = item.questionKey
        const canQuickAnswerQuestion = questionKey !== undefined && item.multiQuestion !== true
        const canCustomInput = canQuickAnswerQuestion && item.allowOther !== false

        return (
          <div key={`${targetDeviceId}:${item.chatId}:${item.requestId}`} className={styles.pre}>
            <div className={styles.cardRow}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <strong>[{item.kind === 'approval' ? '审批' : '提问'}]</strong>
                {isRemote ? (
                  <span
                    className={`${styles.deviceBadge} ${!remoteOnline ? styles.deviceBadgeOffline : ''}`}
                  >
                    [{remoteHostname}]
                  </span>
                ) : null}
                <span className={styles.projectChip}>{projectBasename(item.projectPath)}</span>
                <span>{item.taskTitle}</span>
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                {props.onPreviewDecision !== undefined ? (
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={!remoteOnline}
                    onClick={() => props.onPreviewDecision?.(item)}
                  >
                    预览
                  </button>
                ) : null}
                {props.onQuoteDecision !== undefined ? (
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => props.onQuoteDecision?.(item)}
                  >
                    引用讨论
                  </button>
                ) : null}
                <span className={styles.muted}>{item.chatId}</span>
              </span>
            </div>
            <div style={{ margin: '6px 0' }}>{item.summary}</div>
            {writeBlocked ? (
              <div className={styles.muted}>
                {!remoteOnline
                  ? `远端设备 [${remoteHostname}] 离线，暂不可提交决策`
                  : '当前节点为只读成员（untrusted），无权代答远端决策'}
              </div>
            ) : item.kind === 'approval' ? (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {(['once', 'session', 'reject'] as const).map(dec => (
                  <button
                    key={dec}
                    type="button"
                    className={`${styles.btn} ${
                      dec === 'once'
                        ? styles.btnPrimary
                        : dec === 'reject'
                          ? styles.btnDanger
                          : ''
                    }`}
                    disabled={busy}
                    onClick={async () => {
                      setBusyId(item.requestId)
                      try {
                        await props.onAnswerApproval(targetDeviceId, item.chatId, item.requestId, dec)
                      } finally {
                        setBusyId(null)
                      }
                    }}
                  >
                    {dec === 'once' ? '允许本次' : dec === 'session' ? '本会话信任' : '拒绝'}
                  </button>
                ))}
              </div>
            ) : !canQuickAnswerQuestion ? (
              <div className={styles.muted}>
                该子任务包含多题交互提问，可点击「引用讨论」告诉 Host Agent 你的决定，或打开对应任务会话作答。
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                {options.map(opt => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={busy}
                    onClick={async () => {
                      setBusyId(item.requestId)
                      try {
                        await props.onAnswerQuestion(
                          targetDeviceId,
                          item.chatId,
                          item.requestId,
                          questionKey,
                          opt.value,
                        )
                      } finally {
                        setBusyId(null)
                      }
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
                {canCustomInput ? (
                  <>
                    <input
                      aria-label={`自定义回复 ${item.taskTitle}`}
                      className={styles.select}
                      placeholder="或输入自定义决策..."
                      value={customReply[item.requestId] ?? ''}
                      onChange={e =>
                        setCustomReply(prev => ({ ...prev, [item.requestId]: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className={styles.btn}
                      disabled={busy || (customReply[item.requestId]?.trim().length ?? 0) === 0}
                      onClick={async () => {
                        const text = customReply[item.requestId]?.trim()
                        if (!text) return
                        setBusyId(item.requestId)
                        try {
                          const ok = await props.onAnswerQuestion(
                            targetDeviceId,
                            item.chatId,
                            item.requestId,
                            questionKey,
                            text,
                          )
                          if (ok) {
                            setCustomReply(prev => ({ ...prev, [item.requestId]: '' }))
                          }
                        } finally {
                          setBusyId(null)
                        }
                      }}
                    >
                      回复
                    </button>
                  </>
                ) : null}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
