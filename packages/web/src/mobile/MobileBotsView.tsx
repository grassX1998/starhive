import type {
  BotDefinition,
  DeviceSummary,
  HostAgentSummary,
  HostAgentTaskConfirmation,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import {
  buildConfirmationReplyContext,
  classifyConfirmationQuickAction,
} from '../components/hostAgent/HostAgentConfirmationActions'
import { Button, StatusDot } from '../ui'

export interface MobileBotsViewProps {
  bots: readonly BotDefinition[]
  botSummaries: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds: ReadonlySet<string>
  devices: readonly DeviceSummary[]
  onOpenBot: (botId: string) => void
  onOpenSettings?: () => void
}

/**
 * Tab 2：场景助手列表基础视图（Stage 1 壳层入口，Stage 2 完整展开双段工作区）：
 * - 展示各 Scenario Bot 在线/离线态、待确认红点、宿主节点与运行摘要；
 * - 点击进入全屏助手入口页。
 */
export function MobileBotsView(props: MobileBotsViewProps): ReactNode {
  const devMap = new Map(props.devices.map(d => [d.deviceId, d]))
  const visibleBots = props.bots.filter(b => b.archived !== true && b.kind !== 'host')
  const onlineCount = visibleBots.filter(b => !props.offlineBotIds.has(b.id)).length

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bots-view"
    >
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>场景助手</strong>
          <small>
            在线 {onlineCount} / 总计 {visibleBots.length}
          </small>
        </div>
        {props.onOpenSettings !== undefined ? (
          <button
            type="button"
            className="m-icon-btn"
            aria-label="设置"
            data-testid="mobile-open-settings-btn"
            onClick={props.onOpenSettings}
          >
            ⚙️
          </button>
        ) : null}
      </header>

      <div className="m-scroll">
        {visibleBots.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            当前工作区暂无可用场景助手。
          </div>
        ) : (
          visibleBots.map(bot => {
            const offline = props.offlineBotIds.has(bot.id)
            const summary = props.botSummaries[bot.id]
            const pendingCount =
              (summary?.pendingDecisionsCount ?? 0) + (summary?.unconfirmedTasksCount ?? 0)
            const hostName = devMap.get(bot.hostDeviceId)?.hostname ?? bot.hostDeviceId
            const preview =
              summary?.previewText?.trim() ||
              (offline ? '宿主节点当前离线' : summary?.turnState === 'running' ? '正在执行中…' : '空闲待命')

            return (
              <button
                key={bot.id}
                type="button"
                className={`m-card${pendingCount > 0 ? ' urgent' : ''}`}
                data-testid={`mobile-bot-card-${bot.id}`}
                onClick={() => props.onOpenBot(bot.id)}
              >
                <div className="m-card-row">
                  <StatusDot tone={offline ? 'off' : pendingCount > 0 ? 'warn' : 'ok'} />
                  <span className="m-card-title">{bot.name}</span>
                  {pendingCount > 0 ? <span className="m-badge">{pendingCount}</span> : null}
                </div>
                <div className="m-card-meta">
                  <span>{bot.kind === 'starhive' ? 'Starhive 主助手' : '场景助手'}</span>
                  <span>·</span>
                  <span>{hostName}</span>
                  <span>·</span>
                  <span>{offline ? '离线' : summary?.turnState === 'running' ? '运行中' : '在线'}</span>
                </div>
                <div
                  className="muted small"
                  style={{
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {preview}
                </div>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

export interface MobileBotEntryPageProps {
  bot: BotDefinition | undefined
  botId: string
  summary: HostAgentSummary | undefined
  offline: boolean
  hostHostname: string
  confirmations: readonly HostAgentTaskConfirmation[]
  prefillPrompt?: string
  canWrite: boolean
  onBack: () => void
  onSendConfirmation?: (
    botId: string,
    prompt: string,
    replyTo: ReturnType<typeof buildConfirmationReplyContext>,
  ) => Promise<void>
}

/** Stage 1 助手详情入口页（承接待办跳转与待确认项 Fail-Closed 展示，Stage 2 升级为完整对话+展示区工作区）。 */
export function MobileBotEntryPage(props: MobileBotEntryPageProps): ReactNode {
  const [sendingId, setSendingId] = useState<string | null>(null)
  const pendingItems = props.confirmations.filter(c => c.state === 'pending')

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bot-entry-page"
    >
      <header className="m-appbar">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="返回"
          data-testid="mobile-bot-entry-back"
          onClick={props.onBack}
        >
          ←
        </button>
        <div className="m-appbar-title">
          <strong>{props.bot?.name ?? props.botId}</strong>
          <small>
            {props.hostHostname} · {props.offline ? '离线' : '在线'}
          </small>
        </div>
        <StatusDot tone={props.offline ? 'off' : 'ok'} />
      </header>

      <div className="m-scroll">
        {props.prefillPrompt ? (
          <div className="m-card" style={{ cursor: 'default' }} data-testid="mobile-bot-prefill-box">
            <div className="m-card-row">
              <strong style={{ fontSize: 13 }}>待编辑确认草稿（未自动发送）</strong>
            </div>
            <div className="small">{props.prefillPrompt}</div>
          </div>
        ) : null}

        {pendingItems.length > 0 ? (
          <section style={{ marginBottom: 14 }}>
            <h4 style={{ margin: '0 0 8px' }}>待确认项 ({pendingItems.length})</h4>
            {pendingItems.map(item => {
              const action = classifyConfirmationQuickAction(item)
              return (
                <div
                  key={item.id}
                  className="m-card urgent"
                  style={{ cursor: 'default' }}
                  data-testid={`mobile-bot-confirm-${item.id}`}
                >
                  <div className="m-card-row">
                    <StatusDot tone="warn" />
                    <span className="m-card-title">{item.taskRef.title}</span>
                    <span className="muted small">{item.category}</span>
                  </div>
                  <div className="small muted">{item.summary}</div>
                  {action.kind === 'explicit' && props.canWrite && !props.offline && props.onSendConfirmation ? (
                    <div className="m-inline-actions">
                      <Button
                        variant="primary"
                        size="sm"
                        loading={sendingId === item.id}
                        disabled={sendingId !== null}
                        onClick={() => {
                          setSendingId(item.id)
                          void props
                            .onSendConfirmation!(
                              props.botId,
                              action.prompt,
                              buildConfirmationReplyContext(item),
                            )
                            .finally(() => setSendingId(prev => (prev === item.id ? null : prev)))
                        }}
                      >
                        ✓ {action.label}
                      </Button>
                    </div>
                  ) : (
                    <div className="muted small">
                      {item.tainted === true
                        ? '该项含污点标记，禁止一键直发，请谨慎人工审阅'
                        : '该项需人工确认后在对话内回复'}
                    </div>
                  )}
                </div>
              )
            })}
          </section>
        ) : (
          <div className="m-card" style={{ cursor: 'default' }}>
            <div className="m-card-row">
              <StatusDot tone={props.offline ? 'off' : 'ok'} />
              <span className="m-card-title">当前无待确认项</span>
            </div>
            <div className="m-card-meta">
              <span>{props.summary?.previewText ?? '完整对话与展示区工作区将在 Stage 2 接入'}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
