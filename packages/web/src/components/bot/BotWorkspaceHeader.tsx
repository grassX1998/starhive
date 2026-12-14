import type { BotDefinition } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../icons'
import { Button } from '../../ui'

export interface BotWorkspaceHeaderProps {
  bot: BotDefinition
  hostLabel: string
  hostOffline: boolean
  totalDeviceCount: number
  scopedDeviceCount: number
  scopedProjectCount: number
  sidebarVisible: boolean
  canWrite: boolean
  onboardingDismissed: boolean
  narrow: boolean
  mobilePane: 'chat' | 'panel'
  onShowSidebar: () => void
  onReopenOnboarding: () => void
  onEditBot?: (bot: BotDefinition) => void
  onMobilePaneChange: (pane: 'chat' | 'panel') => void
}

/** Bot 工作区顶栏、宿主离线提示条与窄屏视图切换条。 */
export function BotWorkspaceHeader(props: BotWorkspaceHeaderProps): ReactNode {
  const {
    bot,
    hostLabel,
    hostOffline,
    totalDeviceCount,
    scopedDeviceCount,
    scopedProjectCount,
    sidebarVisible,
    canWrite,
    onboardingDismissed,
    narrow,
    mobilePane,
    onShowSidebar,
    onReopenOnboarding,
    onEditBot,
    onMobilePaneChange,
  } = props

  return (
    <>
      <header
        data-testid="bot-workspace-header"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '8px 14px',
          borderBottom: '1px solid var(--line)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          {!sidebarVisible ? (
            <button
              type="button"
              className="ibtn"
              aria-label="展开侧栏"
              onClick={onShowSidebar}
            >
              <Icon name="expand" />
            </button>
          ) : null}
          <span style={{ fontSize: 18, lineHeight: 1 }} aria-hidden="true">
            {bot.avatar || (bot.kind === 'starhive' ? '✦' : '🧭')}
          </span>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 14 }}>{bot.name}</strong>
              <span
                className={`hq-pill ${hostOffline ? 'err' : 'neutral'}`}
                data-testid="bot-host-badge"
              >
                宿主: {hostLabel} · {hostOffline ? '离线' : '在线'}
              </span>
              <span className="hq-pill neutral">
                {bot.scope.mode === 'cluster'
                  ? `全集群 · ${totalDeviceCount} 台设备`
                  : `${scopedDeviceCount} 台设备 / ${scopedProjectCount} 项目`}
              </span>
            </div>
            {bot.description ? (
              <div
                style={{
                  fontSize: 11,
                  opacity: 0.72,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {bot.description}
              </div>
            ) : null}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {bot.kind === 'starhive' && onboardingDismissed ? (
            <Button onClick={onReopenOnboarding} data-testid="onboarding-reopen-btn">
              新手引导
            </Button>
          ) : null}
          {bot.kind === 'scenario' && onEditBot !== undefined ? (
            <Button
              disabled={!canWrite}
              onClick={() => onEditBot(bot)}
              data-testid="bot-header-edit-btn"
            >
              编辑领地
            </Button>
          ) : null}
        </div>
      </header>

      {hostOffline ? (
        <div
          data-testid="bot-host-offline-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '8px 14px',
            background: 'rgba(245, 158, 11, 0.12)',
            borderBottom: '1px solid rgba(245, 158, 11, 0.25)',
            fontSize: 12,
          }}
        >
          <span>
            宿主设备 <strong>{hostLabel}</strong> 当前离线，无法发起新对话或任务。你可以等待设备恢复，或将该 Bot 迁移至其他在线宿主继续运行。
          </span>
          {bot.kind === 'scenario' && onEditBot !== undefined ? (
            <Button disabled={!canWrite} onClick={() => onEditBot(bot)} data-testid="bot-offline-migrate-btn">
              迁移宿主
            </Button>
          ) : null}
        </div>
      ) : null}

      {narrow ? (
        <div className="seg" role="tablist" aria-label="Scenario Bot 工作区视图">
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'chat'}
            className={mobilePane === 'chat' ? 'on' : ''}
            onClick={() => onMobilePaneChange('chat')}
          >
            对话与待确认
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'panel'}
            className={mobilePane === 'panel' ? 'on' : ''}
            onClick={() => onMobilePaneChange('panel')}
          >
            子任务与配置
          </button>
        </div>
      ) : null}
    </>
  )
}
