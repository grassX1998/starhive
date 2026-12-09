import type { ReactNode } from 'react'

import type { UnifiedChatController } from '../../chatCore'
import { Icon } from '../../icons'
import { Button, Spinner } from '../../ui'
import styles from './UnifiedChatSurface.module.css'

export interface UnifiedChatBannersProps {
  controller: UnifiedChatController
  /** 已有数据时在后台刷新/重连对账期间展示轻量非阻断同步提示。 */
  revalidatingLabel?: string
}

/**
 * 公共会话状态条：
 * - 命中 SWR 缓存或快速尾页后仍在后台同步时，仅展示一行非阻断轻提示；
 * - 同步出错但已有本地数据时，保留已渲染内容并给出「重试」按钮，不再白屏转圈。
 */
export function UnifiedChatBanners({
  controller,
  revalidatingLabel = '正在后台同步最新会话记录…',
}: UnifiedChatBannersProps): ReactNode {
  if (!controller.hasData) return null

  if (controller.error !== undefined) {
    return (
      <div
        className={`${styles.syncStrip} ${styles.syncStripErr}`}
        role="status"
        data-testid="unified-chat-error-strip"
      >
        <Icon name="alert" />
        <span className={styles.syncStripText}>{controller.error.message}</span>
        {controller.error.retryable !== false && controller.retrySync !== undefined ? (
          <Button size="sm" onClick={controller.retrySync}>
            重试
          </Button>
        ) : null}
      </div>
    )
  }

  if (controller.loadPhase === 'stale-revalidating') {
    return (
      <div
        className={styles.syncStrip}
        role="status"
        data-testid="unified-chat-revalidating-strip"
      >
        <Spinner size="sm" label={revalidatingLabel} />
      </div>
    )
  }

  return null
}
