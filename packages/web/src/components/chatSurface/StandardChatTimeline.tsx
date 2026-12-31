import type { ChatCatalogFeature, ChatEngine } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { UnifiedChatController } from '../../chatCore'
import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { ScrollPane } from '../../layout'
import type { ChatItem } from '../../state/chatStore'
import { Button, EmptyState, Notice, Spinner } from '../../ui'
import { MessageList } from '../chat/MessageList'
import type { BlobLoader } from '../chat/ToolBlobOutput'
import type { InlinePromotionActions } from '../hostAgent/promotionDecisionActions'
import styles from './UnifiedChatSurface.module.css'

export interface StandardChatTimelineProps {
  controller: UnifiedChatController
  items: readonly ChatItem[]
  engine: ChatEngine
  cwd?: string
  deviceHome?: string
  v3?: boolean
  features?: ReadonlySet<ChatCatalogFeature>
  loadBlob?: BlobLoader
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenDiff?: (path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  onOpenChildSession?: (childRef: string, title: string) => void
  focusTarget?: { toolId: string; seq: number }
  promotionActions?: InlinePromotionActions
  /** ScrollPane 粘底键与初始粘底策略。 */
  scrollKey: string
  initialPinned?: boolean
  ariaLabel?: string
  loadingLabel?: string
  emptyTitle?: string
  emptyDescription?: string
  offlineTitle?: string
  offlineDescription?: string
  unsupportedTitle?: string
  unsupportedDescription?: string
  /** 空态且仍在运行时是否以思考 Spinner 替代空态文案（用于子会话刚启动阶段）。 */
  thinkingWhenEmptyAndRunning?: boolean
  /** 尾部是否附加运行中思考指示条（子会话未收尾时）。 */
  showLiveFoot?: boolean
}

function buildScrollSignature(
  scrollKey: string,
  items: readonly ChatItem[],
  showLiveFoot: boolean,
): string {
  const lastItem = items[items.length - 1]
  const lastDigest =
    lastItem === undefined
      ? ''
      : lastItem.kind === 'tool'
        ? `${lastItem.toolId}:${lastItem.status}:${lastItem.output?.length ?? 0}`
        : 'text' in lastItem
          ? `${lastItem.kind}:${lastItem.text.length}`
          : lastItem.kind
  return `${scrollKey}:${items.length}:${lastDigest}:${showLiveFoot ? 1 : 0}`
}

/**
 * 公共标准消息时间线视口：
 * 被设备总控任务预览、SubtaskViewer、ChildSessionViewer 与内联子会话共同复用，
 * 统一承载离线态、失败一键重试、首屏加载、向上分页加载更早历史、粘底跟随与工具定位。
 */
export function StandardChatTimeline({
  controller,
  items,
  engine,
  cwd,
  deviceHome,
  v3 = true,
  features,
  loadBlob,
  loadImage,
  onOpenDiff,
  onOpenFile,
  onOpenChildSession,
  focusTarget,
  promotionActions,
  scrollKey,
  initialPinned = true,
  ariaLabel = '会话记录',
  loadingLabel = '正在同步任务会话记录…',
  emptyTitle = '暂无会话消息',
  emptyDescription = '该会话尚未产出可见消息。',
  offlineTitle = '设备当前离线',
  offlineDescription = '恢复连接后将自动同步该会话的最新记录。',
  unsupportedTitle = '实时会话暂不可用',
  unsupportedDescription = '当前连接或设备版本暂不支持读取该会话记录。',
  thinkingWhenEmptyAndRunning = false,
  showLiveFoot = false,
}: StandardChatTimelineProps): ReactNode {
  if (items.length === 0) {
    if (controller.loadPhase === 'offline') {
      return (
        <div className={styles.stateWrap}>
          <EmptyState icon="alert" title={offlineTitle} description={offlineDescription} />
        </div>
      )
    }
    if (controller.loadPhase === 'unsupported') {
      return (
        <div className={styles.stateWrap}>
          <EmptyState icon="worktree" title={unsupportedTitle} description={unsupportedDescription} />
        </div>
      )
    }
    if (controller.loadPhase === 'error' && controller.error !== undefined) {
      return (
        <div className={styles.stateWrap}>
          <Notice
            variant="banner"
            tone="err"
            icon="alert"
            actions={
              controller.error.retryable !== false && controller.retrySync !== undefined ? (
                <Button size="sm" onClick={controller.retrySync}>
                  重试
                </Button>
              ) : undefined
            }
          >
            {controller.error.message}
          </Notice>
        </div>
      )
    }
    if (controller.loadPhase === 'loading') {
      return (
        <div className={styles.stateWrap}>
          <Spinner size="sm" label={loadingLabel} />
        </div>
      )
    }
    if (thinkingWhenEmptyAndRunning && controller.turnState === 'running') {
      return (
        <div className={styles.stateWrap}>
          <Spinner size="sm" label={CHAT_UI.thinking} />
        </div>
      )
    }
    return (
      <div className={styles.stateWrap}>
        <EmptyState icon="agent" title={emptyTitle} description={emptyDescription} />
      </div>
    )
  }

  const signature = buildScrollSignature(scrollKey, items, showLiveFoot)

  return (
    <ScrollPane
      focusable
      ariaLabel={ariaLabel}
      className="ed-child-view child-viewer-scroll"
      scrollerClassName="ed-child-scroll"
      contentClassName="ed-child-body"
      stickyBottom={{
        key: scrollKey,
        initialPinned,
        signature,
        jumpLabel: CHAT_UI.jumpToBottom,
        jumpIcon: <Icon name="chev" className="chev dn" />,
      }}
    >
      {controller.history.hasMore ? (
        <div className={`${styles.olderWrap} subtask-older-wrap`}>
          <Button
            size="sm"
            disabled={controller.history.loadingOlder}
            onClick={() => void controller.history.loadOlder()}
          >
            {controller.history.loadingOlder ? '正在加载更早记录…' : '加载更早历史'}
          </Button>
        </div>
      ) : null}
      <MessageList
        items={items}
        engine={engine}
        {...(cwd === undefined ? {} : { cwd })}
        {...(deviceHome === undefined ? {} : { deviceHome })}
        v3={v3}
        {...(features === undefined ? {} : { features })}
        {...(loadBlob === undefined ? {} : { loadBlob })}
        {...(loadImage === undefined ? {} : { loadImage })}
        {...(onOpenDiff === undefined ? {} : { onOpenDiff })}
        {...(onOpenFile === undefined ? {} : { onOpenFile })}
        {...(onOpenChildSession === undefined ? {} : { onOpenChildSession })}
        {...(focusTarget === undefined ? {} : { focusTarget })}
        {...(promotionActions === undefined ? {} : { promotionActions })}
      />
      {showLiveFoot ? (
        <div className="cthinking ed-child-live-foot" role="status">
          <Spinner size="sm" label={CHAT_UI.thinking} />
        </div>
      ) : null}
    </ScrollPane>
  )
}
